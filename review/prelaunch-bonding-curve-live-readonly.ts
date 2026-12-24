import { Connection, PublicKey, VersionedTransaction } from "npm:@solana/web3.js@1.98.4";
import { DynamicBondingCurveClient, getSwapQuoteTransferFees } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";
import BN from "npm:bn.js@5.2.1";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "npm:viem@2.21.54";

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
  "function isNativeQuote() view returns(bool)"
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
async function safeJson(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${new URL(url).hostname}`);
  return await response.json();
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
function hasIndependentNbdReferences(items: any[]): boolean {
  const sources = new Set(items.map((item) => String(item.source ?? "")));
  const pools = new Set(items.map((item) => String(item.pool ?? "").toLowerCase()));
  return items.length >= 2 && sources.size >= 2 && pools.size >= 2;
}
function median(values: number[]): number | null {
  const sorted = values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
async function jupiterOrderLeg(inputMint: string, outputMint: string, amountRaw: string, nbdSide: "input" | "output", nbdReferences: any[]) {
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
    const referencePrice = hasIndependentNbdReferences(nbdReferences) ? median(nbdReferences.map((item) => Number(item.price_usd))) : null;
    const referenceValueUsd = referencePrice === null ? null : Number(nbdAmountRaw) / 1e6 * referencePrice;
    const differenceBps = referenceValueUsd !== null && referenceValueUsd > 0 && Number.isFinite(providerTradeUsd) && providerTradeUsd > 0
      ? Math.round(Math.abs(providerTradeUsd - referenceValueUsd) / referenceValueUsd * 10000) : null;
    const independentReferenceVerified = referencePrice !== null && referenceValueUsd !== null && differenceBps !== null && differenceBps <= 100;
    const nbdAmount = Number(nbdAmountRaw) / 1e6;
    const nbdExecutionValueUsd = nbdSide === "output" ? inUsdValue : outUsdValue;
    const nbdImpliedPriceUsd = Number.isFinite(nbdExecutionValueUsd) && nbdExecutionValueUsd > 0 && nbdAmount > 0
      ? nbdExecutionValueUsd / nbdAmount : null;
    const valuationReady = impactValid && Number.isFinite(providerTradeUsd) && providerTradeUsd > 0 && independentReferenceVerified;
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
      valuation_source: "quote_implied_usdc_side_value_not_independent_market_reference",
      nbd_amount: nbdAmount,
      nbd_execution_value_usd: Number.isFinite(nbdExecutionValueUsd) && nbdExecutionValueUsd > 0 ? nbdExecutionValueUsd : null,
      nbd_implied_price_usd: nbdImpliedPriceUsd,
      out_usd_value: Number.isFinite(outUsdValue) ? outUsdValue : null,
      in_usd_value: Number.isFinite(inUsdValue) ? inUsdValue : null,
      router: quote.router ?? null, response_taker: quote.taker ?? null, taker_matches_central_wallet: takerMatches,
      transaction_returned: transaction.length > 0, transaction_fee_payer: feePayer,
      unsigned_simulation: simulation,
      independent_nbd_reference: {
        verified: independentReferenceVerified, reference_price_usd: referencePrice,
        reference_value_usd: referenceValueUsd,
        provider_trade_value_usd: Number.isFinite(providerTradeUsd) ? providerTradeUsd : null,
        difference_bps: differenceBps
      },
      signing_enabled: false, broadcasting_enabled: false
    };
  } catch (error) {
    return { quote_ok: false, execution_ready: false, error: error instanceof Error ? error.message : String(error), signing_enabled: false, broadcasting_enabled: false };
  }
}

const dbcResult: Record<string, unknown> = {};
try {
  const connection = new Connection(SOL_RPC, "confirmed");
  const client = new DynamicBondingCurveClient(connection);
  const poolKey = new PublicKey(DBC_POOL);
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
    pool: DBC_POOL, base_mint: baseMint, quote_mint: quoteMint,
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
  Object.assign(dbcResult, {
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
  const [chain, block, curveCode, nbbCode, usdgCode] = await Promise.all([
    evm("eth_chainId"), evm("eth_blockNumber"), evm("eth_getCode", [CURVE, "latest"]),
    evm("eth_getCode", [NBB, "latest"]), evm("eth_getCode", [USDG, "latest"])
  ]);
  assert(Number(BigInt(chain)) === 4663, "Robinhood Chain ID mismatch.");
  assert(curveCode !== "0x" && nbbCode !== "0x" && usdgCode !== "0x", "Curve/token contract code missing.");
  const sourceResponse = await fetch(`https://repo.sourcify.dev/4663/${CURVE}/metadata.json`, { signal: AbortSignal.timeout(10000) });
  let verifiedContractName: string | null = null;
  if (sourceResponse.ok) {
    const metadata = await sourceResponse.json();
    verifiedContractName = metadata?.settings?.compilationTarget ? Object.values(metadata.settings.compilationTarget)[0] as string : null;
  }
  const [pairRaw, tokenRaw, nativeRaw, quoteDecimals, tokenDecimals] = await Promise.all([
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "pairToken" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "token" })),
    ethCall(CURVE, encodeFunctionData({ abi: curveAbi, functionName: "isNativeQuote" })),
    readDecimals(USDG), readDecimals(NBB)
  ]);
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
    const quoteResult = await ethCall(CURVE, quoteData, WALLET);
    const quoteOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "sell", data: quoteResult }));
    assert(quoteOutput > 0n, "Pons V2 sell quote returned no positive output.");
    const minOut = quoteOutput * (10000n - slippageBps) / 10000n;
    const protectedData = encodeFunctionData({ abi: curveAbi, functionName: "sell", args: [sellInput, minOut, WALLET] });
    const [protectedResult, gas] = await Promise.all([ethCall(CURVE, protectedData, WALLET), evm("eth_estimateGas", [{ from: WALLET, to: CURVE, data: protectedData }])]);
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
    const quoteResult = await ethCall(CURVE, quoteData, WALLET);
    const quoteOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: quoteResult }));
    assert(quoteOutput > 0n, "Pons V2 linked buy quote returned no positive output.");
    const minOut = quoteOutput * (10000n - slippageBps) / 10000n;
    const protectedData = encodeFunctionData({ abi: curveAbi, functionName: "buy", args: [linkedBuyInput, minOut, WALLET] });
    const [protectedResult, gas] = await Promise.all([ethCall(CURVE, protectedData, WALLET), evm("eth_estimateGas", [{ from: WALLET, to: CURVE, data: protectedData }])]);
    const protectedOutput = BigInt(decodeFunctionResult({ abi: curveAbi, functionName: "buy", data: protectedResult }));
    assert(protectedOutput >= minOut, "Pons V2 linked protected buy simulation returned less than minTokensOut.");
    buyOutputRaw = quoteOutput.toString(); buyMinimumOutputRaw = minOut.toString(); buyGasEstimate = String(gas);
    buySimulationStatus = "read_only_linked_protected_min_output_simulation_passed";
  }
  const handoffExact = sellOutputRaw !== null && linkedBuyInput.toString() === sellOutputRaw;
  ponsResult.ok = true;
  Object.assign(ponsResult, {
    chain_id: Number(BigInt(chain)), block: BigInt(block).toString(), curve: CURVE,
    verified_contract_name: verifiedContractName, token: token, pair_token: pairToken,
    native_quote_flag: String(nativeRaw), quote_decimals: quoteDecimals, token_decimals: tokenDecimals,
    central_wallet_usdg_balance_raw: balance.toString(), central_wallet_usdg_allowance_raw: allowance.toString(),
    central_wallet_nbb_balance_raw: nbbBalance.toString(), central_wallet_nbb_allowance_raw: nbbAllowance.toString(),
    slippage_tolerance_bps: Number(slippageBps),
    sell: { input_nbb_raw: sellInput.toString(), output_usdg_raw: sellOutputRaw, minimum_usdg_out_raw: sellMinimumOutputRaw, gas_estimate: sellGasEstimate, simulation_status: sellSimulationStatus },
    buy: { input_usdg_raw: linkedBuyInput.toString(), output_nbb_raw: buyOutputRaw, minimum_nbb_out_raw: buyMinimumOutputRaw, gas_estimate: buyGasEstimate, simulation_status: buySimulationStatus },
    usdg_handoff: { leg3_output_raw: sellOutputRaw, leg4_input_raw: linkedBuyInput.toString(), exact_match: handoffExact },
    execution_ready: sellSimulationStatus === "read_only_protected_min_output_simulation_passed" && buySimulationStatus === "read_only_linked_protected_min_output_simulation_passed" && handoffExact,
    state_mutation: false
  });
} catch (error) {
  ponsResult.ok = false;
  ponsResult.error = error instanceof Error ? error.message : String(error);
}
result.pons_v2 = ponsResult;

const market: Record<string, unknown> = {};
async function criusNbbMarket() {
  const url = `https://api.crius.sh/v1/robinhood/token/${NBB}/pools?limit=200`;
  try {
    const body: any = await safeJson(url);
    const rows = Array.isArray(body?.data) ? body.data : [];
    const exact = rows.filter((p: any) =>
      String(p?.base?.address ?? "").toLowerCase() === NBB.toLowerCase()
      && String(p?.quote?.address ?? "").toLowerCase() === USDG.toLowerCase()
      && p?.is_price_pool === true
    );
    const pool = exact.sort((a: any, b: any) => Number(b?.liquidity_usd ?? 0) - Number(a?.liquidity_usd ?? 0))[0] ?? null;
    const meta = body?.meta ?? {};
    const price = Number(pool?.price_usd);
    const liquidity = Number(pool?.liquidity_usd);
    const quoteLiquidity = Number(pool?.quote_liquidity_usd);
    const fee = Number(pool?.fee);
    const lag = Number(meta?.lag_ms);
    const block = meta?.block ?? meta?.block_number ?? null;
    const identity = !!pool
      && String(pool.base.address).toLowerCase() === NBB.toLowerCase()
      && String(pool.quote.address).toLowerCase() === USDG.toLowerCase();
    const fresh = Number.isFinite(lag) && lag >= 0 && lag <= 15000 && block !== null;
    const valid = identity && Number.isFinite(price) && price > 0
      && Number.isFinite(liquidity) && liquidity >= 1000
      && Number.isFinite(quoteLiquidity) && quoteLiquidity >= 500
      && Number.isFinite(fee) && fee >= 0 && fee < 250000
      && pool?.price_confidence === "high" && fresh;
    let detail: any = null;
    if (pool?.pool) {
      try { detail = await safeJson(`https://api.crius.sh/v1/robinhood/pool/${encodeURIComponent(String(pool.pool))}`); }
      catch (error) { detail = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    return {
      ok: valid, provider: "Crius Robinhood Chain token-pools API",
      token_address: NBB, required_quote_address: USDG,
      pools_returned: rows.length, exact_price_pools: exact.length,
      pool: pool ? {
        id: pool.pool ?? null, dex: pool.dex ?? null, base: pool.base?.address ?? null,
        quote: pool.quote?.address ?? null, price_usd: Number.isFinite(price) ? price : null,
        price_confidence: pool.price_confidence ?? null,
        liquidity_usd: Number.isFinite(liquidity) ? liquidity : null,
        quote_liquidity_usd: Number.isFinite(quoteLiquidity) ? quoteLiquidity : null,
        fee: Number.isFinite(fee) ? fee : null, hook: pool.hook ?? null,
        is_price_pool: pool.is_price_pool === true
      } : null,
      meta: { block, lag_ms: Number.isFinite(lag) ? lag : null, finality: meta?.finality ?? null },
      pool_detail: detail,
      gates: { exact_nbb_usdg_identity: identity, high_price_confidence: pool?.price_confidence === "high",
        minimum_liquidity_usd: 1000, minimum_quote_liquidity_usd: 500,
        fee_below_250000: Number.isFinite(fee) && fee >= 0 && fee < 250000,
        freshness_max_lag_ms: 15000, fresh, passed: valid },
      failure: valid ? null : "NO_FRESH_HIGH_CONFIDENCE_NBB_USDG_PRICE_POOL_MEETING_LIQUIDITY_AND_FEE_GATES"
    };
  } catch (error) {
    return { ok: false, provider: "Crius Robinhood Chain token-pools API", error: error instanceof Error ? error.message : String(error) };
  }
}
async function dexPrice(chain: string, token: string, excludedPool: string) {
  const pairs = await safeJson(`https://api.dexscreener.com/token-pairs/v1/${chain}/${token}`);
  const rows = Array.isArray(pairs) ? pairs : [];
  return rows.filter((p: any) => String(p?.baseToken?.address ?? "").toLowerCase() === token.toLowerCase()
    && String(p?.pairAddress ?? "").toLowerCase() !== excludedPool.toLowerCase()
    && Number(p?.priceUsd) > 0 && Number(p?.liquidity?.usd) > 0)
    .map((p: any) => ({ source: "dexscreener", pool: p.pairAddress, price_usd: Number(p.priceUsd), liquidity_usd: Number(p.liquidity.usd) }));
}
async function geckoPrice(network: string, token: string, excludedPool: string) {
  const body = await safeJson(`https://api.geckoterminal.com/api/v2/networks/${network}/tokens/${token}/pools`);
  const rows = Array.isArray(body?.data) ? body.data : [];
  return rows.filter((p: any) => {
    const base = String(p?.relationships?.base_token?.data?.id ?? "").split("_").slice(1).join("_");
    return base.toLowerCase() === token.toLowerCase()
      && String(p?.attributes?.address ?? "").toLowerCase() !== excludedPool.toLowerCase()
      && Number(p?.attributes?.base_token_price_usd) > 0 && Number(p?.attributes?.reserve_in_usd) > 0;
  }).map((p: any) => ({ source: "geckoterminal", pool: p.attributes.address, price_usd: Number(p.attributes.base_token_price_usd), liquidity_usd: Number(p.attributes.reserve_in_usd) }));
}
try {
  const networks = await safeJson("https://api.geckoterminal.com/api/v2/networks");
  const networkRows = Array.isArray(networks?.data) ? networks.data : [];
  const rhNetwork = networkRows.find((n: any) => /robinhood/i.test(String(n?.attributes?.name ?? "") + " " + String(n?.id ?? "")))?.id ?? null;
  const [nbdDex, nbdGecko, nbbDex, nbbGecko, nbbCrius] = await Promise.all([
    dexPrice("solana", NBD, DBC_POOL).catch(() => []),
    geckoPrice("solana", NBD, DBC_POOL).catch(() => []),
    dexPrice("robinhood", NBB, CURVE).catch(() => []),
    rhNetwork ? geckoPrice(rhNetwork, NBB, CURVE).catch(() => []) : Promise.resolve([]),
    criusNbbMarket()
  ]);
  const refs = { NBD: [...nbdDex, ...nbdGecko], NBB: [...nbbDex, ...nbbGecko] };
  const independent = (items: any[]) => items.length >= 2
    && new Set(items.map(x => x.source)).size >= 2
    && new Set(items.map(x => String(x.pool).toLowerCase())).size >= 2;
  market.ok = independent(refs.NBD) && nbbCrius.ok === true;
  Object.assign(market, { gecko_robinhood_network: rhNetwork, references: refs, crius_nbb_usdg: nbbCrius,
    independent_reference_status: market.ok ? "NBD_cross_source_and_Crius_exact_NBB_USDG_price_pool_verified" : "BLOCKED_NBD_CROSS_SOURCE_OR_CRIUS_NBB_USDG_PRICE_POOL_GATE" });
} catch (error) {
  market.ok = false;
  market.error = error instanceof Error ? error.message : String(error);
}
result.independent_market_references = market;
const marketReferences = (market as Record<string, any>).references as Record<string, any> | undefined;
const nbdReferences = Array.isArray(marketReferences?.NBD) ? marketReferences.NBD : [];
const jupiterLeg1 = await jupiterOrderLeg(USDC, NBD, "300000", "output", nbdReferences);
result.jupiter_leg1_usdc_to_nbd = jupiterLeg1;
await new Promise((resolve) => setTimeout(resolve, 2300));
const nbdWalletBalance = await solanaTokenBalance(NBD);
const jupiterLeg6 = nbdWalletBalance > 100n
  ? await jupiterOrderLeg(NBD, USDC, (nbdWalletBalance / 100n).toString(), "input", nbdReferences)
  : { quote_ok: null, execution_ready: false, status: "BLOCKED_NO_NBD_INVENTORY", nbd_balance_raw: nbdWalletBalance.toString(), signing_enabled: false, broadcasting_enabled: false };
result.jupiter_leg6_nbd_to_usdc = jupiterLeg6;
const leg1ImpliedPrice = Number((jupiterLeg1 as any).nbd_implied_price_usd);
const leg6ImpliedPrice = Number((jupiterLeg6 as any).nbd_implied_price_usd);
const impliedPriceDifferenceBps = Number.isFinite(leg1ImpliedPrice) && leg1ImpliedPrice > 0 && Number.isFinite(leg6ImpliedPrice) && leg6ImpliedPrice > 0
  ? Math.round(Math.abs(leg1ImpliedPrice - leg6ImpliedPrice) / leg1ImpliedPrice * 10000) : null;
const dbcSdkOutputRaw = String((dbcResult as any).output_raw ?? "");
const jupiterLeg1OutputRaw = String((jupiterLeg1 as any).output_amount_raw ?? "");
const dbcSdkOutput = /^\\d+$/.test(dbcSdkOutputRaw) ? BigInt(dbcSdkOutputRaw) : 0n;
const jupiterLeg1Output = /^\\d+$/.test(jupiterLeg1OutputRaw) ? BigInt(jupiterLeg1OutputRaw) : 0n;
const samePoolOutputDifferenceBps = dbcSdkOutput > 0n && jupiterLeg1Output > 0n
  ? Number((jupiterLeg1Output > dbcSdkOutput ? jupiterLeg1Output - dbcSdkOutput : dbcSdkOutput - jupiterLeg1Output) * 10000n / dbcSdkOutput)
  : null;
result.jupiter_dbc_same_pool_cross_check = {
  input_usdc_raw: "300000",
  meteora_dbc_sdk_output_nbd_raw: dbcSdkOutput > 0n ? dbcSdkOutputRaw : null,
  jupiter_order_output_nbd_raw: jupiterLeg1Output > 0n ? jupiterLeg1OutputRaw : null,
  output_difference_bps: samePoolOutputDifferenceBps,
  maximum_difference_bps: 100,
  passed: samePoolOutputDifferenceBps !== null && samePoolOutputDifferenceBps <= 100,
  classification: "same_pool_sdk_quote_cross_check_not_an_independent_market_reference",
  note: "This checks Jupiter's route output against the direct Meteora DBC SDK quote for the configured NBD/USDC pool. It does not replace cross-source market valuation or waive liquidity and safety gates."
};
result.jupiter_quote_implied_valuation = {
  leg1_nbd_execution_value_usd: (jupiterLeg1 as any).nbd_execution_value_usd ?? null,
  leg1_nbd_implied_price_usd: (jupiterLeg1 as any).nbd_implied_price_usd ?? null,
  leg6_nbd_execution_value_usd: (jupiterLeg6 as any).nbd_execution_value_usd ?? null,
  leg6_nbd_implied_price_usd: (jupiterLeg6 as any).nbd_implied_price_usd ?? null,
  cross_leg_implied_price_difference_bps: impliedPriceDifferenceBps,
  maximum_difference_bps: 100,
  passed: impliedPriceDifferenceBps !== null && impliedPriceDifferenceBps <= 100,
  note: "Stablecoin-side quote values provide execution-implied NBD values only; they are not independent spot-price attestations."
};
result.overall_ok = dbcResult.ok === true && ponsResult.ok === true && ponsResult.execution_ready === true && market.ok === true && jupiterLeg1.execution_ready === true && jupiterLeg6.execution_ready === true;
result.execution_authorized = false;
result.signing_enabled = false;
result.broadcasting_enabled = false;
result.approvals_enabled = false;
result.swaps_enabled = false;
result.funds_moved = false;
console.log(JSON.stringify(result, null, 2));
if (dbcResult.ok !== true || ponsResult.ok !== true || jupiterLeg1.quote_ok !== true) Deno.exit(1);
