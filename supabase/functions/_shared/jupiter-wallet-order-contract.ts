export interface JupiterWalletOrderInput {
  quote: Record<string, unknown>;
  expectedInputMint: string;
  expectedOutputMint: string;
  expectedInputAmount: string;
  takerWallet: string;
  expectedTakerWallet: string;
  simulationOk: boolean;
  independentMarketReferenceVerified: boolean;
}

export function validateJupiterWalletOrder(input: JupiterWalletOrderInput): {
  verified: boolean;
  failedChecks: string[];
} {
  const failedChecks: string[] = [];
  const q = input.quote;
  const raw = (value: unknown) => typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
  const out = raw(q.outAmount);
  const minimum = raw(q.otherAmountThreshold);

  if (String(q.inputMint ?? "") !== input.expectedInputMint) failedChecks.push("INPUT_MINT_MISMATCH");
  if (String(q.outputMint ?? "") !== input.expectedOutputMint) failedChecks.push("OUTPUT_MINT_MISMATCH");
  if (String(q.inAmount ?? "") !== input.expectedInputAmount) failedChecks.push("INPUT_AMOUNT_MISMATCH");
  if (out === null || out <= 0n) failedChecks.push("POSITIVE_OUTPUT_AMOUNT_REQUIRED");
  if (minimum === null || minimum <= 0n || out === null || minimum >= out) {
    failedChecks.push("POSITIVE_MINIMUM_OUTPUT_BUFFER_REQUIRED");
  }
  if (!([q.requestId, q.quoteId].some((value) => typeof value === "string" && value.trim()))) failedChecks.push("JUPITER_REQUEST_ID_REQUIRED");
  if (typeof q.router !== "string" || !q.router.trim()) failedChecks.push("JUPITER_ROUTER_REQUIRED");
  if (typeof q.transaction !== "string" || !q.transaction.trim()) failedChecks.push("UNSIGNED_TRANSACTION_REQUIRED");

  const slippageBps = Number(q.slippageBps);
  if (!Number.isFinite(slippageBps) || slippageBps <= 0) {
    failedChecks.push("POSITIVE_SLIPPAGE_BPS_REQUIRED");
  } else if (slippageBps > 50) {
    failedChecks.push("SLIPPAGE_EXCEEDS_50_BPS_POLICY");
  }
  if (input.independentMarketReferenceVerified !== true) failedChecks.push("INDEPENDENT_MARKET_REFERENCE_REQUIRED");
  const outUsdValue = Number(q.outUsdValue);
  if (!Number.isFinite(outUsdValue) || outUsdValue <= 0) failedChecks.push("POSITIVE_OUTPUT_USD_VALUE_REQUIRED");

  const impact = q.priceImpact;
  const impactPct = q.priceImpactPct;
  const hasImpact = typeof impact === "number" && Number.isFinite(impact) && impact > -100 && impact <= 100;
  const legacyImpact = typeof impactPct === "string" && impactPct.trim() !== "" &&
    Number.isFinite(Number(impactPct)) && Number(impactPct) > -1 && Number(impactPct) <= 1;
  if (!hasImpact && !legacyImpact) failedChecks.push("USABLE_PRICE_IMPACT_REQUIRED");

  if ((q.taker !== undefined && q.taker !== null && String(q.taker) !== input.expectedTakerWallet) || !input.takerWallet || input.takerWallet !== input.expectedTakerWallet) {
    failedChecks.push("CENTRAL_WALLET_TAKER_MISMATCH");
  }
  if (input.simulationOk !== true) failedChecks.push("UNSIGNED_ORDER_SIMULATION_FAILED");

  return { verified: failedChecks.length === 0, failedChecks };
}
