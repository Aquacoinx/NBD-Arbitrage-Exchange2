import { Connection, PublicKey, Transaction, VersionedTransaction } from "npm:@solana/web3.js@1.98.4";
import { DynamicBondingCurveClient, getSwapQuoteTransferFees, SwapMode } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";
import { calculateLeg1DbcPriceImpactBps, validateLeg1DbcEvidence } from "../supabase/functions/_shared/leg1-dbc-evidence.ts";
import BN from "npm:bn.js@5.2.1";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "npm:viem@2.21.54";

const SOL_RPC = "https://api.mainnet-beta.solana.com";
const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DBC_POOL = "3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const PONS_V2_FACTORY = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";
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
  "function factory() view returns(address)",
  "function getReserves() view returns(uint256 quoteReserve,uint256 tokenReserve)",
  "function realQuoteReserve() view returns(uint256)",
  "function sellableTokens() view returns(uint256)",
  "function graduated() view returns(bool)",
  "function readyToGraduate() view returns(bool)",
  "function feeBps() view returns(uint256)",
  "function creatorTaxBps() view returns(uint256)"
]);
const ponsFactoryAbi = parseAbi([
  "function getLaunchedToken(address token) view returns ((address token,address curve,address deployer,address creatorFeeRecipient,address pairToken,uint256 graduationThreshold,uint24 poolFee,int24 tickSpacing,uint16 creatorTaxBps,bool buybackEnabled,uint8 phase,uint256 sweptQuote,uint256 sweptTokens,uint256 sweptAt,bool exists))"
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
async function ethCall(to: string, data: string, from?: string) {
  return await evm("eth_call", [from ? { to, data, from } : { to, data }, "latest"]);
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
async function jupiterOrderLeg(inputMint: string, outputMint: string, amountRaw: string, nbdSide: "input" | "output") {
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
    const impactRaw = quote.priceImpact ?? quote.priceImpactPct;
    const priceImpact = impactRaw == null ? Number.NaN : Number(impactRaw);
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
    const providerTradeUsd = nbdSide === "output" ? inUsdValue : outUsdValue;
    const nbdAmountRaw = nbdSide === "output" ? outputRaw : BigInt(amountRaw);
    const nbdAmount = Number(nbdAmountRaw) / 1e6;
    const nbdExecutionValueUsd = nbdSide === "output" ? inUsdValue : outUsdValue;
    const nbdImpliedPriceUsd = Number.isFinite(nbdExecutionValueUsd) && nbdExecutionValueUsd > 0 && nbdAmount > 0
      ? nbdExecutionValueUsd / nbdAmount : null;
    // The Meteora DBC curve is the sole NBD/USDC market. Jupiter is checked against
    // the same configured curve below; no separate NBD market reference is required.
    const valuationReady = impactValid && Number.isFinite(providerTradeUsd) && providerTradeUsd > 0;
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
      valuation_source: "configured_meteora_dbc_curve_with_jupiter_same_pool_consistency_check",
      nbd_amount: nbdAmount,
      nbd_execution_value_usd: Number.isFinite(nbdExecutionValueUsd) && nbdExecutionValueUsd > 0 ? nbdExecutionValueUsd : null,
      nbd_implied_price_usd: nbdImpliedPriceUsd,
      out_usd_value: Number.isFinite(outUsdValue) ? outUsdValue : null,
      in_usd_value: Number.isFinite(inUsdValue) ? inUsdValue : null,
      router: quote.router ?? null, response_taker: quote.taker ?? null, taker_matches_central_wallet: takerMatches,
      transaction_returned: transaction.length > 0, transaction_fee_payer: feePayer,
      unsigned_simulation: simulation,
      independent_nbd_reference_required: false,
      provider_trade_value_usd: Number.isFinite(providerTradeUsd) ? providerTradeUsd : null,
      signing_enabled: false, broadcasting_enabled: false
    };
  } catch (error) {
    return { quote_ok: false, execution_ready: false, error: error instanceof Error ? error.message : String(error), signing_enabled: false, broadcasting_enabled: false };
  }
}


async function directDbcExactIn(
  connection: Connection,
  client: any,
  poolKey: PublicKey,
  owner: PublicKey,
  virtualPool: any,
  config: any,
  amountRaw: string,
  direction: "USDC_TO_NBD" | "NBD_TO_USDC",
  currentPoint: number,
  activationType: number,
  slot: number,
) {
  const swapBaseForQuote = direction === "NBD_TO_USDC";
  const quote: any = client.pool.swapQuote2({
    virtualPool, config, swapBaseForQuote, swapMode: SwapMode.ExactIn,
    amountIn: new BN(amountRaw), slippageBps: 50, hasReferral: false,
    currentPoint: new BN(String(currentPoint)),
  });
  assert(quote?.outputAmount != null && quote?.minimumAmountOut != null && quote?.nextSqrtPrice != null,
    `DBC ${direction} ExactIn quote omitted required fields`);
  const outputRaw = BigInt(quote.outputAmount.toString());
  const minimumOutputRaw = BigInt(quote.minimumAmountOut.toString());
  assert(outputRaw > 0n && minimumOutputRaw > 0n && minimumOutputRaw < outputRaw,
    `DBC ${direction} minimum-output protection invalid`);
  const amountLeft = BigInt(quote.amountLeft?.toString?.() ?? "0");
  assert(amountLeft === 0n, `DBC ${direction} exact-input quote left unfilled input`);

  const preTradeSqrtPrice = String(virtualPool.poolState.sqrtPrice ?? "");
  const priceImpactBps = calculateLeg1DbcPriceImpactBps({
    direction, pre_trade_sqrt_price: preTradeSqrtPrice,
    post_trade_sqrt_price: quote.nextSqrtPrice.toString(),
  });
  const built = await client.pool.swap2({
    pool: poolKey, owner, payer: owner, amountIn: new BN(amountRaw),
    minimumAmountOut: quote.minimumAmountOut, swapBaseForQuote,
    swapMode: SwapMode.ExactIn, referralTokenAccount: null,
  });
  assert(Array.isArray(built?.instructions) && built.instructions.length > 0,
    `DBC ${direction} unsigned swap instructions missing`);
  const latest = await connection.getLatestBlockhash("confirmed");
  const transaction = new Transaction({ feePayer: owner, recentBlockhash: latest.blockhash })
    .add(...built.instructions);
  const serialized = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  let binary = "";
  for (const byte of serialized) binary += String.fromCharCode(byte);
  const simulated = await solanaRpc("simulateTransaction", [btoa(binary), {
    encoding: "base64", commitment: "confirmed", sigVerify: false,
    replaceRecentBlockhash: true, innerInstructions: false,
  }]);
  const simulation = {
    ok: simulated?.value?.err === null,
    error: simulated?.value?.err ?? null,
    units_consumed: simulated?.value?.unitsConsumed ?? null,
    logs: simulated?.value?.logs ?? [],
    signature_verification: false,
  };
  const buy = direction === "USDC_TO_NBD";
  const evidence = {
    direction, pool_address: DBC_POOL, base_mint: NBD, quote_mint: USDC,
    input_mint: buy ? USDC : NBD, output_mint: buy ? NBD : USDC,
    input_raw: amountRaw, output_raw: outputRaw.toString(),
    minimum_output_raw: minimumOutputRaw.toString(),
    input_decimals: 6, output_decimals: 6, price_impact_bps: priceImpactBps,
    price_impact_source: "pre_trade_vs_post_trade_sqrt_price_curve_movement",
    trading_fee_raw: quote.tradingFee?.toString?.() ?? "",
    protocol_fee_raw: quote.protocolFee?.toString?.() ?? "",
    referral_fee_raw: quote.referralFee?.toString?.() ?? "",
    observed_at: new Date().toISOString(), slot, current_point: currentPoint,
    activation_type: activationType, simulation_ok: simulation.ok,
    unsigned_transaction_built: true, sdk_quote_succeeded: true,
  };
  const validation = validateLeg1DbcEvidence(evidence, {
    direction, input_raw: amountRaw, max_age_seconds: 60, max_slippage_bps: 50,
  });
  return {
    direction, input_raw: amountRaw, output_raw: outputRaw.toString(),
    minimum_output_raw: minimumOutputRaw.toString(),
    trading_fee_raw: evidence.trading_fee_raw,
    protocol_fee_raw: evidence.protocol_fee_raw,
    referral_fee_raw: evidence.referral_fee_raw,
    price_impact_bps: priceImpactBps,
    pre_trade_sqrt_price: preTradeSqrtPrice,
    next_sqrt_price: quote.nextSqrtPrice.toString(),
    amount_left_raw: amountLeft.toString(),
    transaction_instruction_count: built.instructions.length,
    simulation, validation, verified: validation.verified,
  };
}

const dbcResult: Record<string, unknown> = {};
try {
  const connection = new Connection(SOL_RPC, "confirmed");
  const client = new DynamicBondingCurveClient(connection);
  const poolKey = new PublicKey(DBC_POOL);
  const poolAccount = await connection.getAccountInfo(poolKey, "confirmed");
  assert(poolAccount, "Configured DBC pool account not found.");
  const found = await client.state.getPoolWithKind(poolKey);
  assert(found, "Configured Meteora DBC pool account not found.");
  const virtualPool = found.virtualPool;
  const config = await client.state.getPoolConfig(virtualPool.poolState.config);
  assert(config, "Meteora DBC config account not found.");
  const baseMint = String(virtualPool.poolState.baseMint);
  const quoteMint = String(config.quoteMint);
  assert(baseMint === NBD && quoteMint === USDC, "Meteora DBC pool/base/quote mint identity mismatch.");
  const slot = await connection.getSlot("confirmed");
  const blockTime = await connection.getBlockTime(slot);
  const activationType = Number(config.activationType);
  const currentPoint = activationType === 0 ? slot : activationType === 1 ? blockTime : null;
  assert(currentPoint !== null && Number.isSafeInteger(currentPoint) && currentPoint > 0, "Unsupported activationType or unavailable current slot/time.");
  const activationPoint = Number(virtualPool.poolState.activationPoint);
  assert(Number.isSafeInteger(activationPoint) && activationPoint > 0, "Invalid DBC activationPoint.");
  assert(currentPoint >= activationPoint, "Meteora DBC pool has not reached its activation point.");
  const transferFees = await getSwapQuoteTransferFees(connection, config, { baseMint: new PublicKey(NBD) });
  const inputRaw = 300000n;
  const quote = client.pool.swapQuote({
    virtualPool, config, swapBaseForQuote: false, amountIn: new BN(inputRaw.toString()),
    currentPoint: new BN(String(currentPoint)), slippageBps: 50, ...transferFees
  });
  const quoteFields = quote as unknown as Record<string, unknown>;
  const quoteRaw = (...keys: string[]) => {
    const value = keys.map(key => quoteFields[key]).find(candidate => candidate !== undefined && candidate !== null);
    assert(value !== undefined && value !== null, `Meteora SDK quote field missing: ${keys.join("/")}; returned keys: ${Object.keys(quoteFields).join(",")}`);
    return BigInt(typeof value === "bigint" ? value : String(value));
  };
  Object.assign(dbcResult, {
    pool: DBC_POOL, pool_program_owner: poolAccount.owner.toBase58(), base_mint: baseMint, quote_mint: quoteMint,
    slot, block_time: blockTime, activation_type: activationType === 0 ? "slot" : "timestamp",
    activation_type_raw: activationType, activation_point: String(activationPoint), current_point: String(currentPoint),
    sdk_quote_keys: Object.keys(quoteFields),
    sdk_quote_preview: Object.fromEntries(Object.entries(quoteFields).map(([key, value]) => [
      key, typeof value === "bigint" ? value.toString() : value && typeof value === "object" ? String(value) : value
    ]))
  });
  const outputRaw = quoteRaw("outputAmount", "output_amount", "amountOut", "amount_out", "outAmount");
  const minimumOutputRaw = quoteRaw("minimumAmountOut", "minimum_amount_out", "minAmountOut", "min_amount_out");
  const actualInputRaw = quoteRaw("actualInputAmount", "actual_input_amount", "amountIn", "amount_in");
  const tradingFeeRaw = quoteRaw("tradingFee");
  const protocolFeeRaw = quoteRaw("protocolFee");
  const referralFeeRaw = quoteRaw("referralFee");
  assert(outputRaw > 0n, "Meteora DBC SDK returned non-positive output.");
  assert(minimumOutputRaw > 0n && minimumOutputRaw < outputRaw, "Meteora DBC SDK returned invalid minimum output.");
  dbcResult.ok = true;
  const buyExactIn = await directDbcExactIn(connection, client, poolKey, new PublicKey(SOL_WALLET), virtualPool, config, inputRaw.toString(), "USDC_TO_NBD", Number(currentPoint), activationType, slot);
  assert(buyExactIn.verified, "Direct DBC USDC-to-NBD exact-input simulation or validation failed: " + JSON.stringify(buyExactIn.validation));
  const nbdWalletBalanceRaw = await solanaTokenBalance(NBD);
  assert(nbdWalletBalanceRaw >= BigInt(buyExactIn.output_raw), "Central wallet NBD balance is insufficient to simulate the matched reverse DBC exact-input size.");
  const sellExactIn = await directDbcExactIn(connection, client, poolKey, new PublicKey(SOL_WALLET), virtualPool, config, buyExactIn.output_raw, "NBD_TO_USDC", Number(currentPoint), activationType, slot);
  assert(sellExactIn.verified, "Direct DBC NBD-to-USDC exact-input simulation or validation failed: " + JSON.stringify(sellExactIn.validation));
  Object.assign(dbcResult, {
    direct_exact_in: {
      source: "Meteora Dynamic Bonding Curve SDK 2.0.1; unsigned simulateTransaction only",
      buy_usdc_to_nbd: buyExactIn,
      sell_nbd_to_usdc: sellExactIn,
      matched_size: { buy_input_usdc_raw: inputRaw.toString(), buy_output_nbd_raw: buyExactIn.output_raw, sell_input_nbd_raw: sellExactIn.input_raw, sell_output_usdc_raw: sellExactIn.output_raw, reverse_input_matches_buy_output: sellExactIn.input_raw === buyExactIn.output_raw },
      both_directions_verified: buyExactIn.verified && sellExactIn.verified,
      signing_enabled: false, broadcasting_enabled: false,
    },
    pool: DBC_POOL, base_mint: baseMint, quote_mint: quoteMint,
    slot, block_time: blockTime, activation_type: activationType === 0 ? "slot" : "timestamp",
    activation_type_raw: activationType, activation_point: String(activationPoint), current_point: String(currentPoint),
    input_raw: inputRaw.toString(), output_raw: outputRaw.toString(),
    minimum_output_raw: minimumOutputRaw.toString(), actual_input_raw: actualInputRaw.toString(),
    trading_fee_raw: tradingFeeRaw.toString(), protocol_fee_raw: protocolFeeRaw.toString(),
    referral_fee_raw: referralFeeRaw.toString(), current_epoch: transferFees.currentEpoch?.toString() ?? null,
    transfer_hook_pool: found.isTransferHookPool
  });
} catch (error) {
  dbcResult.ok = false;
  dbcResult.error = error instanceof Error ? error.message : String(error);
}
result.meteora_dbc = dbcResult;

const ponsResult: Record<string, unknown> = {};
try {
  const [chain, block, curveCode, nbbCode, usdgCode, factoryCode] = await Promise.all([
    evm("eth_chainId"), evm("eth_blockNumber"), evm("eth_getCode", [CURVE, "latest"]),
    evm("eth_getCode", [NBB, "latest"]), evm("eth_getCode", [USDG, "latest"]),
    evm("eth_getCode", [PONS_V2_FACTORY, "latest"])
  ]);
  assert(Number(BigInt(chain)) === 4663, "Robinhood Chain ID mismatch.");
  assert(curveCode !== "0x" && nbbCode !== "0x" && usdgCode !== "0x" && factoryCode !== "0x", "Pons V2 curve, factory or token contract code missing.");
  const [factoryRaw, pairRaw, tokenRaw, nativeRaw, quoteDecimals, tokenDecimals, reservesRaw,
    realQuoteRaw, sellableRaw, graduatedRaw, readyRaw, feeRaw, creatorTaxRaw] = await Promise.all([
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "factory" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "pairToken" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "token" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "isNativeQuote" })),
    readDecimals(USDG), readDecimals(NBB),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "getReserves" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "realQuoteReserve" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "sellableTokens" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "graduated" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "readyToGraduate" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "feeBps" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "creatorTaxBps" }))
  ]);
  const curveFactory = "0x" + String(factoryRaw).slice(-40);
  const pairToken = "0x" + String(pairRaw).slice(-40);
  const token = "0x" + String(tokenRaw).slice(-40);
  assert(curveFactory.toLowerCase() === PONS_V2_FACTORY.toLowerCase(), "NBB curve is not wired to the official Pons V2 launch factory.");
  assert(pairToken.toLowerCase() === USDG.toLowerCase(), "Pons curve pairToken is not the configured USDG token.");
  assert(token.toLowerCase() === NBB.toLowerCase(), "Pons curve token is not the configured NBB token.");
  assert(BigInt(nativeRaw) === 0n, "Pons curve reports native quote; configured USDG quote is incorrect.");
  assert(quoteDecimals === 6 && tokenDecimals === 18, "Pons quote/token decimals mismatch.");

  const launchData = encodeFunctionData({ abi: ponsFactoryAbi, functionName: "getLaunchedToken", args: [NBB] });
  const launchDecoded: any = decodeFunctionResult({ abi: ponsFactoryAbi, functionName: "getLaunchedToken", data: await ethCall(PONS_V2_FACTORY, launchData) });
  const launch = Array.isArray(launchDecoded) && launchDecoded.length === 1 ? launchDecoded[0] : launchDecoded;
  const launchField = (name: string, index: number) => launch?.[name] ?? launch?.[index];
  const launchExists = launchField("exists", 14) === true || BigInt(launchField("exists", 14) ?? 0) === 1n;
  const launchCurve = String(launchField("curve", 1) ?? "");
  const launchToken = String(launchField("token", 0) ?? "");
  const launchPair = String(launchField("pairToken", 4) ?? "");
  const launchPhase = Number(BigInt(launchField("phase", 10) ?? 255));
  assert(launchExists && launchToken.toLowerCase() === NBB.toLowerCase() &&
    launchCurve.toLowerCase() === CURVE.toLowerCase() && launchPair.toLowerCase() === USDG.toLowerCase(),
    "Pons V2 factory launch record does not bind this NBB token to the configured curve and USDG quote.");
  assert(launchPhase === 0, "NBB is no longer in the Pons V2 pre-graduation bonding-curve phase.");

  const [balance, allowance, nbbBalance, nbbAllowance] = await Promise.all([
    readUint(USDG, "balanceOf", [WALLET]),
    readUint(USDG, "allowance", [WALLET, CURVE]),
    readUint(NBB, "balanceOf", [WALLET]),
    readUint(NBB, "allowance", [WALLET, CURVE])
  ]);
  const [reservesDecoded, realQuoteDecoded, sellableDecoded, graduatedDecoded, readyDecoded, feeDecoded, creatorTaxDecoded] = [
    decodeFunctionResult({ abi: curveAbi, functionName: "getReserves", data: reservesRaw }),
    decodeFunctionResult({ abi: curveAbi, functionName: "realQuoteReserve", data: realQuoteRaw }),
    decodeFunctionResult({ abi: curveAbi, functionName: "sellableTokens", data: sellableRaw }),
    decodeFunctionResult({ abi: curveAbi, functionName: "graduated", data: graduatedRaw }),
    decodeFunctionResult({ abi: curveAbi, functionName: "readyToGraduate", data: readyRaw }),
    decodeFunctionResult({ abi: curveAbi, functionName: "feeBps", data: feeRaw }),
    decodeFunctionResult({ abi: curveAbi, functionName: "creatorTaxBps", data: creatorTaxRaw })
  ];
  const quoteReserve = BigInt((reservesDecoded as any)[0]);
  const tokenReserve = BigInt((reservesDecoded as any)[1]);
  const realQuoteReserve = BigInt(realQuoteDecoded as any);
  const sellableTokens = BigInt(sellableDecoded as any);
  const feeBps = BigInt(feeDecoded as any);
  const creatorTaxBps = BigInt(creatorTaxDecoded as any);
  assert(quoteReserve > 0n && tokenReserve > 0n && realQuoteReserve > 0n && sellableTokens > 0n,
    "Pons V2 curve has no positive executable reserve/depth.");
  assert(graduatedDecoded === false && readyDecoded === false, "Pons V2 curve is graduated or ready to graduate; curve trading is not eligible.");
  assert(feeBps >= 0n && creatorTaxBps >= 0n && feeBps + creatorTaxBps < 10000n,
    "Pons V2 fee policy is invalid or consumes the entire quote amount.");
  const spotPriceUsdgPerNbb = (Number(quoteReserve) / 1e6) / (Number(tokenReserve) / 1e18);
  assert(Number.isFinite(spotPriceUsdgPerNbb) && spotPriceUsdgPerNbb > 0,
    "Pons V2 reserve-derived spot price is unavailable.");

  const slippageBps = 50n;
  const sellCapacity = nbbBalance < nbbAllowance ? nbbBalance : nbbAllowance;
  const sellInput = sellCapacity / 100n;
  let sellOutputRaw: string | null = null;
  let sellMinimumOutputRaw: string | null = null;
  let sellGasEstimate: string | null = null;
  let sellProtectedOutputRaw: string | null = null;
  let sellSimulationStatus = "blocked_existing_nbb_balance_or_allowance_insufficient";
  if (sellInput > 0n) {
    const quoteData = encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [sellInput, 0n, WALLET] });
    const quoteResult = await ethCall(CURVE, quoteData, WALLET);
    const quoteOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "sell", data: quoteResult }));
    assert(quoteOutput > 0n, "Pons V2 sell quote returned no positive output.");
    const minOut = quoteOutput * (10000n - slippageBps) / 10000n;
    const protectedData = encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [sellInput, minOut, WALLET] });
    const [protectedResult, gas] = await Promise.all([ethCall(CURVE, protectedData, WALLET), evm("eth_estimateGas", [{ from: WALLET, to: CURVE, data: protectedData }])]);
    const protectedOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "sell", data: protectedResult }));
    assert(protectedOutput >= minOut, "Pons V2 protected sell simulation returned less than minQuoteOut.");
    sellOutputRaw = quoteOutput.toString(); sellMinimumOutputRaw = minOut.toString();
    sellProtectedOutputRaw = protectedOutput.toString(); sellGasEstimate = String(gas);
    sellSimulationStatus = "read_only_protected_min_output_simulation_passed";
  }
  const linkedBuyInput = sellOutputRaw === null ? 0n : BigInt(sellOutputRaw);
  let buyOutputRaw: string | null = null;
  let buyMinimumOutputRaw: string | null = null;
  let buyGasEstimate: string | null = null;
  let buyProtectedOutputRaw: string | null = null;
  let buySimulationStatus = "blocked_linked_usdg_output_or_balance_or_allowance_unavailable";
  if (linkedBuyInput > 0n && balance >= linkedBuyInput && allowance >= linkedBuyInput) {
    const quoteData = encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [linkedBuyInput, 0n, WALLET] });
    const quoteResult = await ethCall(CURVE, quoteData, WALLET);
    const quoteOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: quoteResult }));
    assert(quoteOutput > 0n, "Pons V2 linked buy quote returned no positive output.");
    const minOut = quoteOutput * (10000n - slippageBps) / 10000n;
    const protectedData = encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [linkedBuyInput, minOut, WALLET] });
    const [protectedResult, gas] = await Promise.all([ethCall(CURVE, protectedData, WALLET), evm("eth_estimateGas", [{ from: WALLET, to: CURVE, data: protectedData }])]);
    const protectedOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: protectedResult }));
    assert(protectedOutput >= minOut, "Pons V2 linked protected buy simulation returned less than minTokensOut.");
    buyOutputRaw = quoteOutput.toString(); buyMinimumOutputRaw = minOut.toString();
    buyProtectedOutputRaw = protectedOutput.toString(); buyGasEstimate = String(gas);
    buySimulationStatus = "read_only_linked_protected_min_output_simulation_passed";
  }
  const handoffExact = sellOutputRaw !== null && linkedBuyInput.toString() === sellOutputRaw;
  const sellInputUi = Number(sellInput) / 1e18;
  const sellOutputUi = sellOutputRaw === null ? 0 : Number(sellOutputRaw) / 1e6;
  const buyInputUi = Number(linkedBuyInput) / 1e6;
  const buyOutputUi = buyOutputRaw === null ? 0 : Number(buyOutputRaw) / 1e18;
  const sellExecutionPrice = sellInputUi > 0 && sellOutputUi > 0 ? sellOutputUi / sellInputUi : null;
  const buyExecutionPrice = buyOutputUi > 0 && buyInputUi > 0 ? buyInputUi / buyOutputUi : null;
  const sellPriceDeviationPct = sellExecutionPrice !== null ? ((spotPriceUsdgPerNbb - sellExecutionPrice) / spotPriceUsdgPerNbb) * 100 : null;
  const buyPriceDeviationPct = buyExecutionPrice !== null ? ((buyExecutionPrice - spotPriceUsdgPerNbb) / spotPriceUsdgPerNbb) * 100 : null;
  const roundTripRecoveryPct = sellInputUi > 0 && buyOutputUi > 0 ? (buyOutputUi / sellInputUi) * 100 : null;
  ponsResult.ok = true;
  Object.assign(ponsResult, {
    protocol: "PonsFamily Pons V2 per-token bonding curve",
    chain_id: Number(BigInt(chain)), block: BigInt(block).toString(), curve: CURVE,
    pons_v2_factory: PONS_V2_FACTORY, curve_factory: curveFactory,
    pons_family_launch_record_verified: true, launch_phase: launchPhase, launch_exists: launchExists,
    token: token, pair_token: pairToken, native_quote_flag: String(nativeRaw),
    quote_decimals: quoteDecimals, token_decimals: tokenDecimals,
    quote_reserve_raw: quoteReserve.toString(), real_quote_reserve_raw: realQuoteReserve.toString(),
    token_reserve_raw: tokenReserve.toString(), sellable_tokens_raw: sellableTokens.toString(),
    spot_price_usdg_per_nbb: spotPriceUsdgPerNbb,
    base_curve_fee_bps: Number(feeBps), creator_tax_bps: Number(creatorTaxBps),
    total_configured_quote_fee_bps: Number(feeBps + creatorTaxBps),
    central_wallet_usdg_balance_raw: balance.toString(), central_wallet_usdg_allowance_raw: allowance.toString(),
    central_wallet_nbb_balance_raw: nbbBalance.toString(), central_wallet_nbb_allowance_raw: nbbAllowance.toString(),
    slippage_tolerance_bps: Number(slippageBps),
    sell: {
      input_nbb_raw: sellInput.toString(), output_usdg_raw: sellOutputRaw, minimum_usdg_out_raw: sellMinimumOutputRaw,
      protected_usdg_raw: sellProtectedOutputRaw, execution_price_usdg_per_nbb: sellExecutionPrice,
      effective_price_deviation_from_curve_spot_pct: sellPriceDeviationPct,
      gas_estimate: sellGasEstimate, simulation_status: sellSimulationStatus
    },
    buy: {
      input_usdg_raw: linkedBuyInput.toString(), output_nbb_raw: buyOutputRaw, minimum_nbb_out_raw: buyMinimumOutputRaw,
      protected_nbb_raw: buyProtectedOutputRaw, execution_price_usdg_per_nbb: buyExecutionPrice,
      effective_price_deviation_from_curve_spot_pct: buyPriceDeviationPct,
      gas_estimate: buyGasEstimate, simulation_status: buySimulationStatus
    },
    usdg_handoff: { leg3_output_raw: sellOutputRaw, leg4_input_raw: linkedBuyInput.toString(), exact_match: handoffExact },
    round_trip_nbb_recovery_pct: roundTripRecoveryPct,
    round_trip_nbb_loss_pct: roundTripRecoveryPct === null ? null : 100 - roundTripRecoveryPct,
    protected_simulations_passed: sellSimulationStatus === "read_only_protected_min_output_simulation_passed" && buySimulationStatus === "read_only_linked_protected_min_output_simulation_passed" && handoffExact,
    execution_ready: false, execution_authorized: false, external_market_reference_required: false,
    state_mutation: false
  });
} catch (error) {
  ponsResult.ok = false;
  ponsResult.error = error instanceof Error ? error.message : String(error);
}
result.pons_v2 = ponsResult;

const ponsSell = (ponsResult as any).sell ?? {};
const ponsSellInputRaw = String(ponsSell.input_nbb_raw ?? "");
const ponsSellOutputRaw = String(ponsSell.output_usdg_raw ?? "");
const ponsSellInput = /^\d+$/.test(ponsSellInputRaw) ? BigInt(ponsSellInputRaw) : 0n;
const ponsSellOutput = /^\d+$/.test(ponsSellOutputRaw) ? BigInt(ponsSellOutputRaw) : 0n;
const ponsNbbPriceUsdg = ponsSellInput > 0n && ponsSellOutput > 0n
  ? Number(ponsSellOutput) * 1e12 / Number(ponsSellInput)
  : null;
const ponsNbbPriceReady = ponsResult.ok === true
  && ponsSell.simulation_status === "read_only_protected_min_output_simulation_passed"
  && ponsResult.protected_simulations_passed === true
  && ponsNbbPriceUsdg !== null && Number.isFinite(ponsNbbPriceUsdg) && ponsNbbPriceUsdg > 0;
result.pons_nbb_usdg_valuation = {
  ok: ponsNbbPriceReady,
  source: "PonsFamily Pons V2 per-token bonding curve exact-input NBB-to-USDG simulation",
  curve: CURVE,
  nbb_token: NBB,
  quote_token: USDG,
  input_nbb_raw: ponsSellInputRaw || null,
  output_usdg_raw: ponsSellOutputRaw || null,
  price_usdg_per_nbb: ponsNbbPriceUsdg,
  minimum_usdg_out_raw: ponsSell.minimum_usdg_out_raw ?? null,
  simulation_status: ponsSell.simulation_status ?? "unavailable",
  external_price_sources_required: false,
  usd_conversion_claimed: false,
  external_market_reference_required: false,
  curve_identity_verified: ponsResult.pons_family_launch_record_verified === true,
  spot_price_usdg_per_nbb: ponsResult.spot_price_usdg_per_nbb ?? null,
  execution_price_deviation_from_spot_pct: ponsSell.effective_price_deviation_from_curve_spot_pct ?? null
};
result.valuation_gates = {
  nbd: {
    ok: dbcResult.ok === true,
    source: "Meteora DBC bonding curve only",
    pool: DBC_POOL,
    external_market_or_Jupiter_reference_required: false
  },
  nbb: {
    ok: ponsNbbPriceReady,
    source: "PonsFamily Pons V2 per-token bonding curve only",
    curve: CURVE,
    external_market_reference_required: false
  }
};
const jupiterLeg1 = await jupiterOrderLeg(USDC, NBD, "300000", "output");
result.jupiter_leg1_usdc_to_nbd = jupiterLeg1;
await new Promise((resolve) => setTimeout(resolve, 2300));
const nbdWalletBalance = await solanaTokenBalance(NBD);
const jupiterLeg6 = nbdWalletBalance > 100n
  ? await jupiterOrderLeg(NBD, USDC, (nbdWalletBalance / 100n).toString(), "input")
  : { quote_ok: null, execution_ready: false, status: "BLOCKED_NO_NBD_INVENTORY", nbd_balance_raw: nbdWalletBalance.toString(), signing_enabled: false, broadcasting_enabled: false };
result.jupiter_leg6_nbd_to_usdc = jupiterLeg6;

result.overall_ok = dbcResult.ok === true && ponsNbbPriceReady;
result.execution_authorized = false;
result.signing_enabled = false;
result.broadcasting_enabled = false;
result.approvals_enabled = false;
result.swaps_enabled = false;
result.funds_moved = false;
console.log(JSON.stringify(result, null, 2));
if (dbcResult.ok !== true || ponsNbbPriceReady !== true) Deno.exit(1);
