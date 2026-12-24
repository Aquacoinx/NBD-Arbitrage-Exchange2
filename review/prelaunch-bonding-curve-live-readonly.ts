import { Connection, PublicKey, VersionedTransaction, Transaction } from "npm:@solana/web3.js@1.98.4";
import { DynamicBondingCurveClient, SwapMode } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";
import { calculateLeg1DbcPriceImpactBps, validateLeg1DbcEvidence, LEG1_DBC_POOL, LEG1_NBD_MINT, LEG1_USDC_MINT } from "../supabase/functions/_shared/leg1-dbc-evidence.ts";
import BN from "npm:bn.js@5.2.1";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "npm:viem@2.21.54";
import { validatePonsFamilyQuote, calculateNbdBonusByExactDbcQuote } from "../supabase/functions/_shared/six-leg-market-policy.ts";

const SOL_RPC = "https://api.mainnet-beta.solana.com";
const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DBC_POOL = "3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const CURVE = "0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const curveAbi = parseAbi([
  "function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns(uint256 tokensOut)",
  "function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)",
  "function pairToken() view returns(address)",
  "function token() view returns(address)",
  "function isNativeQuote() view returns(bool)",
  "function feeBps() view returns(uint256)",
  "function creatorTaxBps() view returns(uint256)"
]);
const erc20Abi = parseAbi([
  "function decimals() view returns(uint8)",
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)"
]);
const result: Record<string, unknown> = { verifier_version: "2", checked_at: new Date().toISOString(), read_only: true };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function evm(method: string, params: unknown[] = []) {
  const response = await fetch(RH_RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json();
  if (!response.ok || body.error) throw new Error(`${method}: ${body.error?.message ?? response.status}`);
  return body.result;
}
async function ethCall(to: string, data: string, from?: string, blockTag: string = "latest") {
  return await evm("eth_call", [from ? { to, data, from } : { to, data }, blockTag]);
}
async function readDecimals(address: string) {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: "decimals" });
  return Number(decodeFunctionResult({ abi: erc20Abi, functionName: "decimals", data: await ethCall(address, data) }));
}
async function readUint(address: string, functionName: "balanceOf" | "allowance", args: readonly string[]) {
  const data = encodeFunctionData({ abi: erc20Abi, functionName, args: args as never });
  return decodeFunctionResult({ abi: erc20Abi, functionName, data: await ethCall(address, data) }) as bigint;
}
async function solanaRpc(method: string, params: unknown[]) {
  const response = await fetch(SOL_RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(25000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error) throw new Error(JSON.stringify({ method, status: response.status, error: body.error ?? null }));
  return body.result;
}
async function solanaTokenBalance(mint: string): Promise<bigint> {
  const connection = new Connection(SOL_RPC, "confirmed");
  const accounts = await connection.getParsedTokenAccountsByOwner(new PublicKey(SOL_WALLET), { mint: new PublicKey(mint) });
  return accounts.value.reduce((total, item) => total + BigInt(item.account.data.parsed.info.tokenAmount.amount), 0n);
}
async function jupiterOrderLeg(inputMint: string, outputMint: string, amountRaw: string, nbdSide: "input" | "output", curveQuote: { output_raw: string; minimum_output_raw: string; price_impact_bps: number | null }) {
  try {
    const url = new URL("https://api.jup.ag/swap/v2/order");
    url.searchParams.set("inputMint", inputMint);
    url.searchParams.set("outputMint", outputMint);
    url.searchParams.set("amount", amountRaw);
    url.searchParams.set("taker", SOL_WALLET);
    url.searchParams.set("slippageBps", "50");
    const response = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(25000) });
    const quote = await response.json().catch(() => null);
    if (!response.ok || !quote) return { quote_ok: false, execution_ready: false, http_status: response.status, error: quote?.error ?? "JUPITER_ORDER_FAILED" };
    const inputAmount = String(quote.inAmount ?? "");
    const outputAmount = String(quote.outAmount ?? "0");
    const minimumOutput = String(quote.otherAmountThreshold ?? "0");
    const outputRaw = BigInt(outputAmount);
    const minimumRaw = BigInt(minimumOutput);
    const slippageBps = Number(quote.slippageBps);
    // DBC, not Jupiter metadata, is the NBD price/impact authority.
    const priceImpact = curveQuote.price_impact_bps === null ? Number.NaN : curveQuote.price_impact_bps / 100;
    const transaction = typeof quote.transaction === "string" ? quote.transaction : "";
    let feePayer: string | null = null;
    let simulation: any = { ok: false, error: "UNSIGNED_TRANSACTION_NOT_RETURNED", units_consumed: null };
    if (transaction) {
      const bytes = Uint8Array.from(atob(transaction), (character) => character.charCodeAt(0));
      const decoded = VersionedTransaction.deserialize(bytes);
      feePayer = decoded.message.staticAccountKeys[0]?.toBase58() ?? null;
      const simulated = await solanaRpc("simulateTransaction", [transaction, {
        encoding: "base64", commitment: "confirmed", sigVerify: false,
        replaceRecentBlockhash: true, maxSupportedTransactionVersion: 0, innerInstructions: false
      }]);
      simulation = { ok: simulated?.value?.err === null, error: simulated?.value?.err ?? null, units_consumed: simulated?.value?.unitsConsumed ?? null, logs: simulated?.value?.logs ?? [] };
    }
    const requestId = quote.requestId ?? quote.quoteId ?? null;
    const tokenMatch = quote.inputMint === inputMint && quote.outputMint === outputMint && inputAmount === amountRaw;
    const minimumOutputProtected = minimumRaw > 0n && minimumRaw < outputRaw && slippageBps > 0 && slippageBps <= 50;
    const impactValid = Number.isFinite(priceImpact) && priceImpact >= 0 && priceImpact <= 100;
    const outUsdValue = Number(quote.outUsdValue);
    const inUsdValue = Number(quote.inUsdValue);
    const providerTradeUsd = null;
    const nbdAmountRaw = nbdSide === "output" ? outputRaw : BigInt(amountRaw);
    const nbdAmount = Number(nbdAmountRaw) / 1e6;
    const nbdExecutionValueUsd = nbdSide === "output" ? inUsdValue : outUsdValue;
    const nbdImpliedPriceUsd = Number.isFinite(nbdExecutionValueUsd) && nbdExecutionValueUsd > 0 && nbdAmount > 0
      ? nbdExecutionValueUsd / nbdAmount : null;
    // The Meteora DBC curve is the sole NBD/USDC market. Jupiter is checked against
    // the same configured curve below; no separate NBD market reference is required.
    const curveOutput = BigInt(curveQuote.output_raw);
    const curveDifferenceBps = curveOutput > 0n
      ? Number((outputRaw >= curveOutput ? outputRaw - curveOutput : curveOutput - outputRaw) * 10000n / curveOutput)
      : null;
    const curveQuoteConsistent = curveDifferenceBps !== null && curveDifferenceBps <= 50 &&
      BigInt(curveQuote.minimum_output_raw) > 0n && BigInt(curveQuote.minimum_output_raw) < curveOutput;
    const valuationReady = impactValid && curveQuoteConsistent;
    const takerMatches = feePayer === SOL_WALLET && (quote.taker == null || quote.taker === SOL_WALLET);
    const quoteOk = tokenMatch && Boolean(requestId) && typeof quote.router === "string" && quote.router.length > 0 &&
      outputRaw > 0n && minimumOutputProtected && transaction.length > 0 && takerMatches;
    return {
      quote_ok: quoteOk,
      execution_ready: quoteOk && simulation.ok && valuationReady,
      http_status: response.status, request_id: requestId,
      input_mint: quote.inputMint ?? null, output_mint: quote.outputMint ?? null,
      input_amount_raw: inputAmount, output_amount_raw: outputAmount, minimum_output_raw: minimumOutput,
      slippage_bps: Number.isFinite(slippageBps) ? slippageBps : null,
      price_impact: Number.isFinite(priceImpact) ? priceImpact : null,
      price_impact_valid: impactValid,
      valuation_ready: valuationReady,
      valuation_source: "meteora_dbc_only",
      dbc_same_pool_output_raw: curveQuote.output_raw,
      dbc_same_pool_minimum_output_raw: curveQuote.minimum_output_raw,
      dbc_same_pool_price_impact_bps: curveQuote.price_impact_bps,
      jupiter_dbc_output_difference_bps: curveDifferenceBps,
      jupiter_dbc_consistency_verified: curveQuoteConsistent,
      nbd_amount: nbdAmount,
      nbd_execution_value_usd: Number.isFinite(nbdExecutionValueUsd) && nbdExecutionValueUsd > 0 ? nbdExecutionValueUsd : null,
      nbd_implied_price_usd: nbdImpliedPriceUsd,
      out_usd_value: Number.isFinite(outUsdValue) ? outUsdValue : null,
      in_usd_value: Number.isFinite(inUsdValue) ? inUsdValue : null,
      router: quote.router ?? null, response_taker: quote.taker ?? null, taker_matches_central_wallet: takerMatches,
      transaction_returned: transaction.length > 0, transaction_fee_payer: feePayer,
      unsigned_simulation: simulation,
      independent_nbd_reference_required: false,
      provider_trade_value_usd: null,
      external_nbd_market_price_used: false,
      signing_enabled: false, broadcasting_enabled: false
    };
  } catch (error) {
    return { quote_ok: false, execution_ready: false, error: error instanceof Error ? error.message : String(error), signing_enabled: false, broadcasting_enabled: false };
  }
}

const nbdWalletBalance = await solanaTokenBalance(NBD);
const dbcResult: Record<string, unknown> = {};
let dbcBuyQuote: { input_raw: string; output_raw: string; minimum_output_raw: string; price_impact_bps: number | null } | null = null;
let dbcSellQuote: { input_raw: string; output_raw: string; minimum_output_raw: string; price_impact_bps: number | null } | null = null;
try {
  const connection = new Connection(SOL_RPC, "confirmed");
  const client = new DynamicBondingCurveClient(connection, "confirmed");
  const poolKey = new PublicKey(DBC_POOL);
  const owner = new PublicKey(SOL_WALLET);
  const found = await client.state.getPoolWithKind(poolKey);
  assert(found?.virtualPool, "Configured Meteora DBC pool account not found.");
  const virtualPool = found.virtualPool;
  const configState = await client.state.getPoolConfigWithKind(virtualPool.poolState.config);
  assert(configState?.poolConfig, "Meteora DBC pool config account not found.");
  const config = configState.poolConfig;
  const baseMint = new PublicKey(virtualPool.poolState.baseMint).toBase58();
  const quoteMint = new PublicKey(config.quoteMint).toBase58();
  assert(baseMint === LEG1_NBD_MINT && quoteMint === LEG1_USDC_MINT && DBC_POOL === LEG1_DBC_POOL,
    "Meteora DBC pool/base/quote mint identity mismatch.");
  const [baseMintInfo, quoteMintInfo] = await Promise.all([
    connection.getParsedAccountInfo(new PublicKey(baseMint), "confirmed"),
    connection.getParsedAccountInfo(new PublicKey(quoteMint), "confirmed")
  ]);
  const baseDecimals = Number((baseMintInfo.value?.data as any)?.parsed?.info?.decimals);
  const quoteDecimals = Number((quoteMintInfo.value?.data as any)?.parsed?.info?.decimals);
  assert(baseDecimals === 6 && quoteDecimals === 6, "On-chain NBD/USDC mint decimals mismatch.");
  const slot = await connection.getSlot("confirmed");
  const blockTime = await connection.getBlockTime(slot);
  assert(blockTime !== null && Date.now() / 1000 - blockTime >= 0 && Date.now() / 1000 - blockTime <= 60,
    "Meteora DBC state is older than the 60-second freshness limit.");
  const activationType = Number(config.activationType);
  const currentPoint = activationType === 0 ? slot : activationType === 1 ? blockTime : null;
  assert(currentPoint !== null && Number.isSafeInteger(currentPoint) && currentPoint > 0,
    "Unsupported activationType or unavailable current slot/time.");
  const activationPoint = Number(virtualPool.poolState.activationPoint);
  assert(Number.isSafeInteger(activationPoint) && activationPoint > 0 && currentPoint >= activationPoint,
    "Meteora DBC activation point is invalid or not reached.");
  const preTradeSqrtPrice = String((virtualPool.poolState as any).sqrtPrice ?? "");
  assert(/^[1-9][0-9]*$/.test(preTradeSqrtPrice), "Meteora DBC state omitted a valid pre-trade sqrtPrice.");
  const quoteAndSimulate = async (inputRaw: bigint, swapBaseForQuote: boolean) => {
    const direction = swapBaseForQuote ? "NBD_TO_USDC" as const : "USDC_TO_NBD" as const;
    const inputMint = swapBaseForQuote ? NBD : USDC;
    const outputMint = swapBaseForQuote ? USDC : NBD;
    const quote: any = client.pool.swapQuote2({
      virtualPool, config, swapBaseForQuote, swapMode: SwapMode.ExactIn,
      amountIn: new BN(inputRaw.toString()), slippageBps: 50, hasReferral: false,
      currentPoint: new BN(String(currentPoint))
    });
    const outputRaw = String(quote?.outputAmount ?? "");
    const minimumRaw = String(quote?.minimumAmountOut ?? "");
    const nextSqrtPrice = String(quote?.nextSqrtPrice ?? "");
    assert(/^[1-9][0-9]*$/.test(outputRaw) && /^[1-9][0-9]*$/.test(minimumRaw) &&
      BigInt(minimumRaw) < BigInt(outputRaw) && /^[1-9][0-9]*$/.test(nextSqrtPrice),
      "Meteora DBC ExactIn quote omitted output, minimum output, or post-trade sqrt price.");
    assert(BigInt(String(quote.amountLeft ?? "0")) === 0n, "Meteora DBC ExactIn quote left unfilled input.");
    const priceImpactBps = calculateLeg1DbcPriceImpactBps({
      direction, pre_trade_sqrt_price: preTradeSqrtPrice, post_trade_sqrt_price: nextSqrtPrice
    });
    const built = await client.pool.swap2({
      pool: poolKey, owner, payer: owner, amountIn: new BN(inputRaw.toString()),
      minimumAmountOut: quote.minimumAmountOut, swapBaseForQuote, swapMode: SwapMode.ExactIn,
      referralTokenAccount: null
    });
    assert(Array.isArray(built?.instructions) && built.instructions.length > 0,
      "Meteora DBC swap2 returned no unsigned transaction instructions.");
    const latest = await connection.getLatestBlockhash("confirmed");
    const transaction = new Transaction({ feePayer: owner, recentBlockhash: latest.blockhash }).add(...built.instructions);
    const serialized = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
    let binary = ""; for (const byte of serialized) binary += String.fromCharCode(byte);
    const simulated = await solanaRpc("simulateTransaction", [btoa(binary), {
      encoding: "base64", commitment: "confirmed", sigVerify: false,
      replaceRecentBlockhash: true, maxSupportedTransactionVersion: 0, innerInstructions: false
    }]);
    const simulationOk = simulated?.value?.err === null;
    const evidence = {
      direction, pool_address: DBC_POOL, base_mint: baseMint, quote_mint: quoteMint,
      input_mint: inputMint, output_mint: outputMint, input_raw: inputRaw.toString(),
      output_raw: outputRaw, minimum_output_raw: minimumRaw,
      input_decimals: swapBaseForQuote ? baseDecimals : quoteDecimals,
      output_decimals: swapBaseForQuote ? quoteDecimals : baseDecimals,
      price_impact_bps: priceImpactBps,
      price_impact_source: "pre_trade_vs_post_trade_sqrt_price_curve_movement",
      trading_fee_raw: String(quote.tradingFee ?? ""),
      protocol_fee_raw: String(quote.protocolFee ?? ""),
      referral_fee_raw: String(quote.referralFee ?? ""),
      observed_at: new Date(blockTime * 1000).toISOString(), slot,
      current_point: Number(currentPoint), activation_type: activationType,
      simulation_ok: simulationOk, unsigned_transaction_built: true, sdk_quote_succeeded: true
    };
    const validation = validateLeg1DbcEvidence(evidence, {
      direction, input_raw: inputRaw.toString(), max_age_seconds: 60, max_slippage_bps: 50
    });
    return {
      ok: validation.verified, ...evidence, validation,
      actual_input_raw: String(quote.actualInputAmount ?? inputRaw),
      amount_left_raw: String(quote.amountLeft ?? "0"),
      unsigned_simulation: {
        ok: simulationOk, error: simulated?.value?.err ?? null,
        units_consumed: simulated?.value?.unitsConsumed ?? null, logs: simulated?.value?.logs ?? []
      },
      signing_enabled: false, broadcasting_enabled: false
    };
  };
  const buy = await quoteAndSimulate(300000n, false);
  const sellInput = nbdWalletBalance / 100n;
  assert(sellInput > 0n, "Leg 6 DBC sell probe blocked: central NBD inventory is unavailable.");
  const sell = await quoteAndSimulate(sellInput, true);
  dbcBuyQuote = { input_raw: buy.input_raw, output_raw: buy.output_raw, minimum_output_raw: buy.minimum_output_raw, price_impact_bps: buy.price_impact_bps };
  dbcSellQuote = { input_raw: sell.input_raw, output_raw: sell.output_raw, minimum_output_raw: sell.minimum_output_raw, price_impact_bps: sell.price_impact_bps };
  Object.assign(dbcResult, {
    ok: buy.ok === true && sell.ok === true,
    pool: DBC_POOL, base_mint: baseMint, quote_mint: quoteMint,
    slot, block_time: blockTime, state_age_seconds: Math.max(0, Math.floor(Date.now() / 1000 - blockTime)),
    activation_type: activationType === 0 ? "slot" : "timestamp",
    activation_type_raw: activationType, activation_point: String(activationPoint), current_point: String(currentPoint),
    usdc_to_nbd: buy, nbd_to_usdc: sell,
    sole_market_source: "Meteora DBC",
    external_nbd_market_reference_required: false,
    reverse_leg_6_amount_is_linked_to_leg_5: false,
    reverse_leg_6_amount_note: "Uses a bounded central-wallet NBD probe amount; it is not represented as the actual Leg 5 output."
  });
} catch (error) {
  dbcResult.ok = false;
  dbcResult.error = error instanceof Error ? error.message : String(error);
}
result.meteora_dbc = dbcResult;
result.meteora_dbc_usdc_to_nbd = dbcBuyQuote;
result.meteora_dbc_nbd_to_usdc = dbcSellQuote;

const ponsResult: Record<string, unknown> = {};
try {
  const [chain, block, curveCode, nbbCode, usdgCode] = await Promise.all([
    evm("eth_chainId"), evm("eth_blockNumber"), evm("eth_getCode", [CURVE, "latest"]),
    evm("eth_getCode", [NBB, "latest"]), evm("eth_getCode", [USDG, "latest"])
  ]);
  const blockData = await evm("eth_getBlockByNumber", [block, false]);
  const ponsBlockTime = Number(BigInt(blockData.timestamp));
  const ponsStateAgeSeconds = Math.floor(Date.now() / 1000 - ponsBlockTime);
  assert(ponsStateAgeSeconds >= 0 && ponsStateAgeSeconds <= 60, "PonsFamily curve state is older than the 60-second freshness limit.");
  assert(Number(BigInt(chain)) === 4663, "Robinhood Chain ID mismatch.");
  assert(curveCode !== "0x" && nbbCode !== "0x" && usdgCode !== "0x", "Curve/token contract code missing.");
  const sourceResponse = await fetch(`https://repo.sourcify.dev/4663/${CURVE}/metadata.json`, { signal: AbortSignal.timeout(10000) });
  let verifiedContractName: string | null = null;
  if (sourceResponse.ok) {
    const metadata = await sourceResponse.json();
    verifiedContractName = metadata?.settings?.compilationTarget ? Object.values(metadata.settings.compilationTarget)[0] as string : null;
  }
  const [pairRaw, tokenRaw, nativeRaw, quoteDecimals, tokenDecimals, feeBaseRaw, feeCreatorRaw] = await Promise.all([
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "pairToken" }), undefined, block),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "token" }), undefined, block),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "isNativeQuote" }), undefined, block),
    readDecimals(USDG), readDecimals(NBB),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "feeBps" }), undefined, block),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "creatorTaxBps" }), undefined, block)
  ]);
  const feeBaseBps = Number(BigInt(feeBaseRaw));
  const feeCreatorBps = Number(BigInt(feeCreatorRaw));
  const feeTotalBps = feeBaseBps + feeCreatorBps;
  assert(Number.isInteger(feeBaseBps) && Number.isInteger(feeCreatorBps) &&
    feeBaseBps >= 0 && feeCreatorBps >= 0 && feeTotalBps <= 10000,
    "PonsFamily on-chain fee getters returned an invalid fee schedule.");
  const pairToken = `0x${String(pairRaw).slice(-40)}`;
  const token = `0x${String(tokenRaw).slice(-40)}`;
  assert(pairToken.toLowerCase() === USDG.toLowerCase(), "Pons curve pairToken is not the configured USDG token.");
  assert(token.toLowerCase() === NBB.toLowerCase(), "Pons curve token is not the configured NBB token.");
  assert(BigInt(nativeRaw) === 0n, "Pons curve reports native quote; configured USDG quote is incorrect.");
  assert(quoteDecimals === 6 && tokenDecimals === 18, "Pons quote/token decimals mismatch.");
  assert(!verifiedContractName || verifiedContractName === "PonsV2BondingCurve", "Sourcify contract name is not PonsV2BondingCurve.");
  const [balance, allowance, nbbBalance, nbbAllowance] = await Promise.all([
    readUint(USDG, "balanceOf", [WALLET]),
    readUint(USDG, "allowance", [WALLET, CURVE]),
    readUint(NBB, "balanceOf", [WALLET]),
    readUint(NBB, "allowance", [WALLET, CURVE])
  ]);
  const slippageBps = 50n;
  const sellCapacity = nbbBalance < nbbAllowance ? nbbBalance : nbbAllowance;
  const sellInput = sellCapacity / 100n;
  let sellOutputRaw: string | null = null;
  let sellMinimumOutputRaw: string | null = null;
  let sellGasEstimate: string | null = null;
  let sellSimulationStatus = "blocked_existing_nbb_balance_or_allowance_insufficient";
  if (sellInput > 0n) {
    const quoteData = encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [sellInput, 0n, WALLET] });
    const quoteResult = await ethCall(CURVE, quoteData, WALLET, block);
    const quoteOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "sell", data: quoteResult }));
    assert(quoteOutput > 0n, "Pons V2 sell quote returned no positive output.");
    const minOut = (quoteOutput * (10000n - slippageBps) + 9999n) / 10000n;
    const protectedData = encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [sellInput, minOut, WALLET] });
    const [protectedResult, gas] = await Promise.all([ethCall(CURVE, protectedData, WALLET, block), evm("eth_estimateGas", [{ from: WALLET, to: CURVE, data: protectedData }])]);
    const protectedOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "sell", data: protectedResult }));
    assert(protectedOutput >= minOut, "Pons V2 protected sell simulation returned less than minQuoteOut.");
    sellOutputRaw = quoteOutput.toString(); sellMinimumOutputRaw = minOut.toString(); sellGasEstimate = String(gas);
    sellSimulationStatus = "read_only_protected_min_output_simulation_passed";
  }
  const linkedBuyInput = sellOutputRaw === null ? 0n : BigInt(sellOutputRaw);
  let buyOutputRaw: string | null = null;
  let buyMinimumOutputRaw: string | null = null;
  let buyGasEstimate: string | null = null;
  let buySimulationStatus = "blocked_linked_usdg_output_or_balance_or_allowance_unavailable";
  if (linkedBuyInput > 0n && balance >= linkedBuyInput && allowance >= linkedBuyInput) {
    const quoteData = encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [linkedBuyInput, 0n, WALLET] });
    const quoteResult = await ethCall(CURVE, quoteData, WALLET, block);
    const quoteOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: quoteResult }));
    assert(quoteOutput > 0n, "Pons V2 linked buy quote returned no positive output.");
    const minOut = (quoteOutput * (10000n - slippageBps) + 9999n) / 10000n;
    const protectedData = encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [linkedBuyInput, minOut, WALLET] });
    const [protectedResult, gas] = await Promise.all([ethCall(CURVE, protectedData, WALLET, block), evm("eth_estimateGas", [{ from: WALLET, to: CURVE, data: protectedData }])]);
    const protectedOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: protectedResult }));
    assert(protectedOutput >= minOut, "Pons V2 linked protected buy simulation returned less than minTokensOut.");
    buyOutputRaw = quoteOutput.toString(); buyMinimumOutputRaw = minOut.toString(); buyGasEstimate = String(gas);
    buySimulationStatus = "read_only_linked_protected_min_output_simulation_passed";
  }
  const handoffExact = sellOutputRaw !== null && linkedBuyInput.toString() === sellOutputRaw;
  let sellImpactBps: number | null = null;
  if (sellOutputRaw !== null && sellInput > 0n) {
    const sellSmallInput = sellInput > 1000n ? sellInput / 1000n : 1n;
    const sellSmallRaw = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "sell", data: await ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [sellSmallInput, 0n, WALLET] }), WALLET, block) }));
    const sellRate = Number(BigInt(sellOutputRaw)) / Number(sellInput);
    const sellSmallRate = Number(sellSmallRaw) / Number(sellSmallInput);
    sellImpactBps = Number.isFinite(sellRate) && Number.isFinite(sellSmallRate) && sellSmallRate > 0 && sellRate <= sellSmallRate
      ? Math.round((sellSmallRate - sellRate) / sellSmallRate * 10000) : null;
  }
  let buyImpactBps: number | null = null;
  if (buyOutputRaw !== null && linkedBuyInput > 0n) {
    const buySmallInput = linkedBuyInput > 1000n ? linkedBuyInput / 1000n : 1n;
    const buySmallRaw = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: await ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [buySmallInput, 0n, WALLET] }), WALLET, block) }));
    const buyRate = Number(BigInt(buyOutputRaw)) / Number(linkedBuyInput);
    const buySmallRate = Number(buySmallRaw) / Number(buySmallInput);
    buyImpactBps = Number.isFinite(buyRate) && Number.isFinite(buySmallRate) && buySmallRate > 0 && buyRate <= buySmallRate
      ? Math.round((buySmallRate - buyRate) / buySmallRate * 10000) : null;
  }
  ponsResult.ok = true;
  Object.assign(ponsResult, {
    chain_id: Number(BigInt(chain)), block: BigInt(block).toString(), curve: CURVE,
    block_time: ponsBlockTime, state_age_seconds: ponsStateAgeSeconds,
    observed_at: new Date(ponsBlockTime * 1000).toISOString(),
    verified_contract_name: verifiedContractName, token: token, pair_token: pairToken,
    sole_market_source: "PonsFamily launchpad",
    external_nbb_or_usdg_market_reference_required: false,
    fee_breakdown: {
      verified: true, base_fee_bps: feeBaseBps, creator_fee_bps: feeCreatorBps, total_fee_bps: feeTotalBps,
      source: "PonsFamily on-chain feeBps()/creatorTaxBps() getters",
      fees_already_included_in_curve_quote_output: true,
      additional_fee_deduction_required: false
    },
    native_quote_flag: String(nativeRaw), quote_decimals: quoteDecimals, token_decimals: tokenDecimals,
    central_wallet_usdg_balance_raw: balance.toString(), central_wallet_usdg_allowance_raw: allowance.toString(),
    central_wallet_nbb_balance_raw: nbbBalance.toString(), central_wallet_nbb_allowance_raw: nbbAllowance.toString(),
    slippage_tolerance_bps: Number(slippageBps),
    sell: { input_nbb_raw: sellInput.toString(), output_usdg_raw: sellOutputRaw, minimum_usdg_out_raw: sellMinimumOutputRaw, gas_estimate: sellGasEstimate, simulation_status: sellSimulationStatus, price_impact_bps: sellImpactBps, price_impact_source: "same_pons_curve_small_trade_reference" },
    buy: { input_usdg_raw: linkedBuyInput.toString(), output_nbb_raw: buyOutputRaw, minimum_nbb_out_raw: buyMinimumOutputRaw, gas_estimate: buyGasEstimate, simulation_status: buySimulationStatus, price_impact_bps: buyImpactBps, price_impact_source: "same_pons_curve_small_trade_reference" },
    usdg_handoff: { leg3_output_raw: sellOutputRaw, leg4_input_raw: linkedBuyInput.toString(), exact_match: handoffExact },
    pons_quotes_ready: sellSimulationStatus === "read_only_protected_min_output_simulation_passed" && buySimulationStatus === "read_only_linked_protected_min_output_simulation_passed" && handoffExact,
    execution_ready: false,
    execution_authorized: false,
    state_mutation: false
  });
} catch (error) {
  ponsResult.ok = false;
  ponsResult.error = error instanceof Error ? error.message : String(error);
}
result.pons_v2 = ponsResult;

const ponsSell = (ponsResult as any).sell ?? {};
const ponsBuy = (ponsResult as any).buy ?? {};
const ponsSellInputRaw = String(ponsSell.input_nbb_raw ?? "");
const ponsSellOutputRaw = String(ponsSell.output_usdg_raw ?? "");
// Correct decimal-only parsing: ordinary raw integers must match /^\\d+$/.
const ponsSellInput = /^\d+$/.test(ponsSellInputRaw) ? BigInt(ponsSellInputRaw) : 0n;
const ponsSellOutput = /^\d+$/.test(ponsSellOutputRaw) ? BigInt(ponsSellOutputRaw) : 0n;
const ponsNbbPriceUsdg = ponsSellInput > 0n && ponsSellOutput > 0n
  ? Number(ponsSellOutput) * 1e12 / Number(ponsSellInput)
  : null;
const ponsSellEvidence = {
  direction: "NBB_TO_USDG" as const, chain_id: Number((ponsResult as any).chain_id ?? 0),
  curve: String((ponsResult as any).curve ?? ""), base_token: NBB, quote_token: USDG,
  input_token: NBB, output_token: USDG, input_raw: ponsSellInputRaw, output_raw: ponsSellOutputRaw,
  minimum_output_raw: String(ponsSell.minimum_usdg_out_raw ?? ""), input_decimals: 18, output_decimals: 6,
  fee_base_bps: Number((ponsResult as any).fee_breakdown?.base_fee_bps ?? NaN),
  fee_creator_bps: Number((ponsResult as any).fee_breakdown?.creator_fee_bps ?? NaN),
  fee_total_bps: Number((ponsResult as any).fee_breakdown?.total_fee_bps ?? NaN),
  fee_schedule_verified: (ponsResult as any).fee_breakdown?.verified === true,
  fees_included_in_output: (ponsResult as any).fee_breakdown?.fees_already_included_in_curve_quote_output === true,
  fee_source: String((ponsResult as any).fee_breakdown?.source ?? ""),
  price_impact_bps: ponsSell.price_impact_bps ?? null, price_impact_source: ponsSell.price_impact_source ?? null,
  observed_at: String((ponsResult as any).observed_at ?? ""), block_number: String((ponsResult as any).block ?? ""),
  quote_method: "pons_family_eth_call" as const,
  protected_simulation_succeeded: ponsSell.simulation_status === "read_only_protected_min_output_simulation_passed",
  quote_id: "pons-family-live-eth-call-sell"
};
const ponsBuyEvidence = {
  direction: "USDG_TO_NBB" as const, chain_id: Number((ponsResult as any).chain_id ?? 0),
  curve: String((ponsResult as any).curve ?? ""), base_token: NBB, quote_token: USDG,
  input_token: USDG, output_token: NBB, input_raw: String(ponsBuy.input_usdg_raw ?? ""), output_raw: String(ponsBuy.output_nbb_raw ?? ""),
  minimum_output_raw: String(ponsBuy.minimum_nbb_out_raw ?? ""), input_decimals: 6, output_decimals: 18,
  fee_base_bps: Number((ponsResult as any).fee_breakdown?.base_fee_bps ?? NaN),
  fee_creator_bps: Number((ponsResult as any).fee_breakdown?.creator_fee_bps ?? NaN),
  fee_total_bps: Number((ponsResult as any).fee_breakdown?.total_fee_bps ?? NaN),
  fee_schedule_verified: (ponsResult as any).fee_breakdown?.verified === true,
  fees_included_in_output: (ponsResult as any).fee_breakdown?.fees_already_included_in_curve_quote_output === true,
  fee_source: String((ponsResult as any).fee_breakdown?.source ?? ""),
  price_impact_bps: ponsBuy.price_impact_bps ?? null, price_impact_source: ponsBuy.price_impact_source ?? null,
  observed_at: String((ponsResult as any).observed_at ?? ""), block_number: String((ponsResult as any).block ?? ""),
  quote_method: "pons_family_eth_call" as const,
  protected_simulation_succeeded: ponsBuy.simulation_status === "read_only_linked_protected_min_output_simulation_passed",
  quote_id: "pons-family-live-eth-call-buy"
};
const ponsSellValidation = validatePonsFamilyQuote(ponsSellEvidence, { direction: "NBB_TO_USDG", input_raw: ponsSellInputRaw });
const ponsBuyValidation = validatePonsFamilyQuote(ponsBuyEvidence, { direction: "USDG_TO_NBB", input_raw: String(ponsBuy.input_usdg_raw ?? "") });
const ponsNbbPriceReady = (ponsResult as any).ok === true &&
  ponsSellValidation.verified && ponsBuyValidation.verified && ponsNbbPriceUsdg !== null &&
  Number.isFinite(ponsNbbPriceUsdg) && ponsNbbPriceUsdg > 0;
result.pons_nbb_usdg_valuation = {
  ok: ponsNbbPriceReady,
  source: "PonsFamily launchpad curve only",
  curve: CURVE, nbb_token: NBB, quote_token: USDG,
  input_nbb_raw: ponsSellInputRaw || null, output_usdg_raw: ponsSellOutputRaw || null,
  price_usdg_per_nbb: ponsNbbPriceUsdg,
  sell_price_impact_bps: ponsSell.price_impact_bps ?? null,
  buy_price_impact_bps: ponsBuy.price_impact_bps ?? null,
  sell_validation: ponsSellValidation,
  buy_validation: ponsBuyValidation,
  external_price_sources_required: false,
  usd_conversion_claimed: false,
  fee_breakdown_verified: (ponsResult as any).fee_breakdown?.verified === true,
  readiness_note: "PonsFamily exact-size prices and impacts are calculated; valuation remains blocked until on-chain fee getter evidence is verified."
};
result.valuation_gates = {
  nbd: {
    ok: dbcResult.ok === true && dbcBuyQuote !== null && dbcSellQuote !== null,
    source: "Meteora DBC bonding curve only",
    pool: DBC_POOL,
    usdc_to_nbd_exact_size_verified: dbcBuyQuote !== null && dbcBuyQuote.price_impact_bps !== null,
    nbd_to_usdc_exact_size_verified: dbcSellQuote !== null && dbcSellQuote.price_impact_bps !== null,
    external_market_reference_required: false
  },
  nbb_usdg: {
    ok: ponsNbbPriceReady,
    source: "PonsFamily launchpad only",
    curve: CURVE,
    nbb_to_usdg_verified: ponsSellValidation.verified,
    usdg_to_nbb_verified: ponsBuyValidation.verified,
    external_market_reference_required: false
  }
};
const jupiterLeg1 = dbcBuyQuote
  ? await jupiterOrderLeg(USDC, NBD, dbcBuyQuote.input_raw, "output", dbcBuyQuote)
  : { quote_ok: false, execution_ready: false, error: "MISSING_METEORA_DBC_ENTRY_QUOTE" };
result.jupiter_leg1_usdc_to_nbd = jupiterLeg1;
await new Promise((resolve) => setTimeout(resolve, 2300));
const jupiterLeg6 = dbcSellQuote
  ? await jupiterOrderLeg(NBD, USDC, dbcSellQuote.input_raw, "input", dbcSellQuote)
  : { quote_ok: false, execution_ready: false, status: "BLOCKED_NO_DBC_EXIT_QUOTE", nbd_balance_raw: nbdWalletBalance.toString(), signing_enabled: false, broadcasting_enabled: false };
result.jupiter_leg6_nbd_to_usdc = jupiterLeg6;

// Legs 2 and 5 still require live source/destination settlement routes and receipt linkage.
// Do not infer either leg from wallet inventory or a stored route description.
result.cross_chain_legs = {
  leg2_nbd_to_nbb: { quote_verified: false, settlement_receipts_verified: false, status: "BLOCKED_NO_LIVE_ROUTE_AND_RECEIPT_EVIDENCE" },
  leg5_nbb_to_nbd: { quote_verified: false, settlement_receipts_verified: false, status: "BLOCKED_NO_LIVE_ROUTE_AND_RECEIPT_EVIDENCE" }
};
result.six_leg_linkage_ready = false;
const sizeCentralWalletBonus = (input: Parameters<typeof calculateNbdBonusByExactDbcQuote>[0]) =>
  calculateNbdBonusByExactDbcQuote(input);
const bonusInputs = (result as any).central_wallet_bonus_inputs ?? null;
const calculatedBonus = bonusInputs ? sizeCentralWalletBonus(bonusInputs) : null;
result.central_wallet_nbd_bonus = calculatedBonus ?? {
  verified: false,
  status: "BLOCKED_MISSING_LINKED_LEG_5_OUTPUT_AND_VERIFIED_ALL_IN_COSTS",
  sizing_method: "minimum NBD amount found by binary search using exact-size Meteora DBC NBD_TO_USDC SDK quotes",
  target_return_bps_range: [200, 500],
  required_bonus_nbd_raw: null,
  verified_cost_usdc_raw: null,
  final_usdc_after_bonus_raw: null,
  failed_checks: [
    "Leg 5 finalized NBD output is not yet available.",
    "Final participant NBD-to-USDC amount must be linked to the actual Leg 5 output.",
    "Gas and provider costs must be verified and valued in USDC before sizing the subsidy.",
    "Central-wallet NBD inventory must be checked against the exact DBC bonus quote."
  ],
  execution_enabled: false,
  funds_moved: false
};
result.market_valuation_ok = dbcResult.ok === true && ponsNbbPriceReady &&
  (jupiterLeg1 as any).execution_ready === true && (jupiterLeg6 as any).execution_ready === true;
result.overall_ok = result.market_valuation_ok === true;
result.full_six_leg_ready = result.overall_ok && result.six_leg_linkage_ready === true &&
  (result.central_wallet_nbd_bonus as any).verified === true;
result.execution_ready = false;
result.execution_authorized = false;
result.signing_enabled = false;
result.broadcasting_enabled = false;
result.approvals_enabled = false;
result.swaps_enabled = false;
result.funds_moved = false;
result.execution_authorized = false;
result.signing_enabled = false;
result.broadcasting_enabled = false;
result.approvals_enabled = false;
result.swaps_enabled = false;
result.funds_moved = false;
console.log(JSON.stringify(result, null, 2));
if (result.market_valuation_ok !== true) Deno.exit(1);
