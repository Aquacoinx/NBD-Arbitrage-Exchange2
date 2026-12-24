export const LEG1_NBD_MINT = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
export const LEG1_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const LEG1_DBC_POOL = "3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";

export interface Leg1DbcEvidence {
  pool_address: string;
  base_mint: string;
  quote_mint: string;
  input_mint: string;
  output_mint: string;
  input_raw: string;
  output_raw: string;
  minimum_output_raw: string;
  input_decimals: number;
  output_decimals: number;
  price_impact_bps: number | null;
  observed_at: string;
  slot: number;
  simulation_ok: boolean;
  unsigned_transaction_built: boolean;
  sdk_quote_succeeded: boolean;
}
export interface Leg1DbcValidation {
  verified: boolean;
  expected_output_raw: string | null;
  minimum_output_raw: string | null;
  price_impact_bps: number | null;
  failed_checks: string[];
}
export function validateLeg1DbcEvidence(
  e: Leg1DbcEvidence,
  expected: { input_raw: string; now_ms?: number; max_age_seconds?: number },
): Leg1DbcValidation {
  const failed_checks: string[] = [];
  const eq = (a: string, b: string) => a.trim().toLowerCase() === b.toLowerCase();
  const positive = (s: string) => /^\d+$/.test(s) && BigInt(s) > 0n;
  if (!eq(e.pool_address, LEG1_DBC_POOL)) failed_checks.push("DBC_POOL_IDENTITY_MISMATCH");
  if (!eq(e.base_mint, LEG1_NBD_MINT) || !eq(e.output_mint, LEG1_NBD_MINT)) failed_checks.push("NBD_MINT_IDENTITY_MISMATCH");
  if (!eq(e.quote_mint, LEG1_USDC_MINT) || !eq(e.input_mint, LEG1_USDC_MINT)) failed_checks.push("USDC_MINT_IDENTITY_MISMATCH");
  if (e.input_raw !== expected.input_raw || !positive(e.input_raw) || !positive(e.output_raw) || !positive(e.minimum_output_raw) || BigInt(e.minimum_output_raw) > BigInt(e.output_raw)) failed_checks.push("EXACT_SIZE_OUTPUT_INVALID");
  if (e.input_decimals !== 6 || e.output_decimals !== 6) failed_checks.push("TOKEN_DECIMALS_MISMATCH");
  if (!e.sdk_quote_succeeded || !e.unsigned_transaction_built || !e.simulation_ok) failed_checks.push("DBC_UNSIGNED_SIMULATION_FAILED");
  if (!Number.isFinite(e.price_impact_bps) || e.price_impact_bps === null || e.price_impact_bps < 0 || e.price_impact_bps > 10000) failed_checks.push("VALID_PRICE_IMPACT_REQUIRED");
  const observed = Date.parse(e.observed_at);
  const age = (expected.now_ms ?? Date.now()) - observed;
  if (!Number.isFinite(observed) || age < 0 || age > (expected.max_age_seconds ?? 60) * 1000 || !Number.isSafeInteger(e.slot) || e.slot <= 0) failed_checks.push("FRESH_DBC_STATE_REQUIRED");
  return { verified: failed_checks.length === 0, expected_output_raw: positive(e.output_raw) ? e.output_raw : null, minimum_output_raw: positive(e.minimum_output_raw) ? e.minimum_output_raw : null, price_impact_bps: Number.isFinite(e.price_impact_bps) ? e.price_impact_bps : null, failed_checks };
}
