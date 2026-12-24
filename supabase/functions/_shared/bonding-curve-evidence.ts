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
  reference_token_price_usd: number;
  quote_token_price_usd: number;
  observed_at: string;
  state_slot_or_block: string;
  simulation_method: "meteora_dbc_sdk" | "pons_v2_eth_call";
  simulation_succeeded: boolean;
  token_identity_verified: boolean;
  pool_identity_verified: boolean;
  quote_identity_verified: boolean;
  /** Both prices are derived from this protocol-native curve, never an external market. */
  native_curve_price_verified: boolean;
  /** Fee amounts are already reflected in output_raw and are separately evidenced. */
  fee_evidence_verified: boolean;
  minimum_output_raw: string;
  price_impact_bps: number;
  source_quote_id: string;
}

export interface BondingCurveValidation {
  verified: boolean;
  protocol: BondingCurveProtocol;
  input_value_usd: number | null;
  output_value_usd: number | null;
  effective_output_price_usd: number | null;
  price_impact_pct: number | null;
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
  if (evidence.native_curve_price_verified !== true ||
      !finitePositive(evidence.reference_token_price_usd) ||
      !finitePositive(evidence.quote_token_price_usd) ||
      typeof evidence.source_quote_id !== "string" || !evidence.source_quote_id.trim()) {
    failed_checks.push("NATIVE_CURVE_PRICE_REQUIRED");
  }
  if (!positiveRaw(evidence.minimum_output_raw) ||
      !positiveRaw(evidence.output_raw) ||
      BigInt(evidence.minimum_output_raw) >= BigInt(evidence.output_raw)) {
    failed_checks.push("PROTECTED_MINIMUM_OUTPUT_REQUIRED");
  }
  if (evidence.fee_evidence_verified !== true) failed_checks.push("PROTOCOL_FEE_EVIDENCE_REQUIRED");
  if (!Number.isFinite(evidence.price_impact_bps) || evidence.price_impact_bps < 0 ||
      evidence.price_impact_bps > 10000) failed_checks.push("CURVE_PRICE_IMPACT_REQUIRED");

  const observed = Date.parse(evidence.observed_at);
  const now = expected.now_ms ?? Date.now();
  const ageSeconds = Number.isFinite(observed) ? (now - observed) / 1000 : Infinity;
  if (ageSeconds < 0 || ageSeconds > (expected.max_age_seconds ?? 60) ||
      (typeof evidence.state_slot_or_block !== "string" || !evidence.state_slot_or_block.trim())) failed_checks.push("FRESH_CHAIN_STATE_REQUIRED");

  let inputValue: number | null = null;
  let outputValue: number | null = null;
  let effectivePrice: number | null = null;
  let impact: number | null = null;
  if (positiveRaw(evidence.input_raw) && positiveRaw(evidence.output_raw) &&
      Number.isInteger(evidence.input_decimals) && evidence.input_decimals >= 0 && evidence.input_decimals <= 36 &&
      Number.isInteger(evidence.output_decimals) && evidence.output_decimals >= 0 && evidence.output_decimals <= 36 &&
      finitePositive(evidence.reference_token_price_usd) && finitePositive(evidence.quote_token_price_usd)) {
    const input = Number(evidence.input_raw) / (10 ** evidence.input_decimals);
    const output = Number(evidence.output_raw) / (10 ** evidence.output_decimals);
    inputValue = input * evidence.quote_token_price_usd;
    outputValue = output * evidence.reference_token_price_usd;
    effectivePrice = output > 0 ? inputValue / output : null;
    impact = Number.isFinite(evidence.price_impact_bps) ? evidence.price_impact_bps / 100 : null;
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
    failed_checks,
  };
}
