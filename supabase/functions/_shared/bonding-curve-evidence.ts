export type BondingCurveProtocol = "meteora_dbc" | "pons_v2";

export interface BondingCurveSimulationEvidence {
  protocol: BondingCurveProtocol;
  pool_address: string;
  token_address: string;
  quote_token_address: string;
  input_raw: string;
  output_raw: string;
  input_decimals: number;
  output_decimals: number;
  reference_token_price_usd?: number;
  quote_token_price_usd?: number;
  observed_at: string;
  state_slot_or_block: string;
  simulation_method: "meteora_dbc_sdk" | "pons_v2_eth_call";
  simulation_succeeded: boolean;
  token_identity_verified: boolean;
  pool_identity_verified: boolean;
  quote_identity_verified: boolean;
  independent_reference_verified?: boolean;
  source_quote_id?: string;
  reference_source_count?: number;
}

export interface BondingCurveValidation {
  verified: boolean;
  protocol: BondingCurveProtocol;
  input_value_usd: number | null;
  output_value_usd: number | null;
  effective_output_price_usd: number | null;
  price_impact_pct: number | null;
  effective_price_quote_per_token: number | null;
  failed_checks: string[];
}

/**
 * Validates already-produced protocol-native simulation evidence.
 * It deliberately does not estimate reserves, infer liquidity from volume,
 * or substitute a constant-product formula for either bonding curve.
 */
export function validateBondingCurveEvidence(
  evidence: BondingCurveSimulationEvidence,
  expected: {
    protocol: BondingCurveProtocol;
    pool_address: string;
    token_address: string;
    quote_token_address: string;
    max_age_seconds?: number;
    now_ms?: number;
  },
): BondingCurveValidation {
  const failed_checks: string[] = [];
  const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
  const positiveRaw = (v: string) => /^\d+$/.test(v) && BigInt(v) > 0n;
  const finitePositive = (v: number) => Number.isFinite(v) && v > 0;

  if (evidence.protocol !== expected.protocol) failed_checks.push("CURVE_PROTOCOL_MISMATCH");
  if (!same(evidence.pool_address, expected.pool_address) || !evidence.pool_identity_verified) failed_checks.push("POOL_IDENTITY_UNVERIFIED");
  if (!same(evidence.token_address, expected.token_address) || !evidence.token_identity_verified) failed_checks.push("TOKEN_IDENTITY_UNVERIFIED");
  if (!same(evidence.quote_token_address, expected.quote_token_address) || !evidence.quote_identity_verified) failed_checks.push("QUOTE_TOKEN_IDENTITY_UNVERIFIED");
  if (!positiveRaw(evidence.input_raw) || !positiveRaw(evidence.output_raw)) failed_checks.push("POSITIVE_SIMULATED_AMOUNT_REQUIRED");
  if (!Number.isInteger(evidence.input_decimals) || evidence.input_decimals < 0 || evidence.input_decimals > 36 ||
      !Number.isInteger(evidence.output_decimals) || evidence.output_decimals < 0 || evidence.output_decimals > 36) {
    failed_checks.push("VALID_TOKEN_DECIMALS_REQUIRED");
  }
  const expectedMethod = expected.protocol === "meteora_dbc" ? "meteora_dbc_sdk" : "pons_v2_eth_call";
  if (evidence.simulation_method !== expectedMethod || evidence.simulation_succeeded !== true) failed_checks.push("PROTOCOL_NATIVE_SIMULATION_REQUIRED");
  // Pons V2's own per-token bonding curve is the sole NBB/quote valuation
  // source. Its exact-input eth_call output is already denominated in the
  // configured quote asset (USDG here); do not require an external NBB market.
  if (evidence.protocol === "meteora_dbc" && (
      evidence.independent_reference_verified !== true ||
      !finitePositive(evidence.reference_token_price_usd ?? Number.NaN) ||
      !finitePositive(evidence.quote_token_price_usd ?? Number.NaN) ||
      typeof evidence.source_quote_id !== "string" || !evidence.source_quote_id.trim() ||
      !Number.isInteger(evidence.reference_source_count) || (evidence.reference_source_count ?? 0) < 2
  )) failed_checks.push("FRESH_INDEPENDENT_REFERENCE_REQUIRED");

  const observed = Date.parse(evidence.observed_at);
  const now = expected.now_ms ?? Date.now();
  const ageSeconds = Number.isFinite(observed) ? (now - observed) / 1000 : Infinity;
  if (ageSeconds < 0 || ageSeconds > (expected.max_age_seconds ?? 600) ||
      (typeof evidence.state_slot_or_block !== "string" || !evidence.state_slot_or_block.trim())) failed_checks.push("FRESH_CHAIN_STATE_REQUIRED");

  let inputValue: number | null = null;
  let outputValue: number | null = null;
  let effectivePrice: number | null = null;
  let impact: number | null = null;
  let effectiveQuotePrice: number | null = null;
  const amountsValid = positiveRaw(evidence.input_raw) && positiveRaw(evidence.output_raw) &&
    Number.isInteger(evidence.input_decimals) && evidence.input_decimals >= 0 && evidence.input_decimals <= 36 &&
    Number.isInteger(evidence.output_decimals) && evidence.output_decimals >= 0 && evidence.output_decimals <= 36;
  if (evidence.protocol === "pons_v2" && amountsValid) {
    const input = Number(evidence.input_raw) / (10 ** evidence.input_decimals);
    const output = Number(evidence.output_raw) / (10 ** evidence.output_decimals);
    // Pons curve quote: either NBB -> USDG (output / input), or
    // USDG -> NBB (input / output). This is USDG per NBB, not USD.
    effectiveQuotePrice = evidence.input_decimals === 18 && evidence.output_decimals === 6
      ? output / input
      : evidence.input_decimals === 6 && evidence.output_decimals === 18
        ? input / output
        : null;
    if (effectiveQuotePrice === null || !finitePositive(effectiveQuotePrice)) {
      failed_checks.push("PONS_QUOTE_PER_TOKEN_PRICE_UNAVAILABLE");
      effectiveQuotePrice = null;
    }
  } else if (amountsValid &&
      finitePositive(evidence.reference_token_price_usd ?? Number.NaN) &&
      finitePositive(evidence.quote_token_price_usd ?? Number.NaN)) {
    const input = Number(evidence.input_raw) / (10 ** evidence.input_decimals);
    const output = Number(evidence.output_raw) / (10 ** evidence.output_decimals);
    inputValue = input * evidence.quote_token_price_usd!;
    outputValue = output * evidence.reference_token_price_usd!;
    effectivePrice = output > 0 ? inputValue / output : null;
    impact = inputValue > 0 ? ((inputValue - outputValue) / inputValue) * 100 : null;
    if (![inputValue, outputValue, effectivePrice, impact].every(Number.isFinite) ||
        inputValue <= 0 || outputValue <= 0) {
      failed_checks.push("FINITE_EXECUTION_METRICS_REQUIRED");
      inputValue = outputValue = effectivePrice = impact = null;
    }
  } else {
    failed_checks.push("EXECUTABLE_SIZE_METRICS_UNAVAILABLE");
  }

  return {
    verified: failed_checks.length === 0,
    protocol: evidence.protocol,
    input_value_usd: inputValue,
    output_value_usd: outputValue,
    effective_output_price_usd: effectivePrice,
    price_impact_pct: impact,
    effective_price_quote_per_token: effectiveQuotePrice,
    failed_checks,
  };
}
