export const LEG1_NBD_MINT = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
export const LEG1_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const LEG1_DBC_POOL = "3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
export type Leg1DbcDirection = "USDC_TO_NBD" | "NBD_TO_USDC";

export interface Leg1DbcEvidence {
  direction: Leg1DbcDirection;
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
  price_impact_source: string;
  trading_fee_raw: string;
  protocol_fee_raw: string;
  referral_fee_raw: string;
  observed_at: string;
  slot: number;
  current_point: number;
  activation_type: number;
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
const unsignedInteger = (v: string) => /^\d+$/.test(v);
const positive = (v: string) => unsignedInteger(v) && BigInt(v) > 0n;
const pubkeyEq = (a: string, b: string) => a.trim() === b;

export function calculateLeg1DbcPriceImpactBps(args: {
  direction: Leg1DbcDirection;
  input_raw: string;
  output_raw: string;
  input_decimals: number;
  output_decimals: number;
  pre_trade_sqrt_price: string;
}): number | null {
  try {
    if (!positive(args.input_raw) || !positive(args.output_raw) ||
        !positive(args.pre_trade_sqrt_price)) return null;
    const q128 = 1n << 128n;
    const sqrt = BigInt(args.pre_trade_sqrt_price);
    const baseRaw = args.direction === "USDC_TO_NBD" ? BigInt(args.output_raw) : BigInt(args.input_raw);
    const quoteRaw = args.direction === "USDC_TO_NBD" ? BigInt(args.input_raw) : BigInt(args.output_raw);
    const baseDecimals = args.direction === "USDC_TO_NBD" ? args.output_decimals : args.input_decimals;
    const quoteDecimals = args.direction === "USDC_TO_NBD" ? args.input_decimals : args.output_decimals;
    // DBC sqrtPrice is Q64.64 sqrt(quote-token price per base token).
    // Compare exact-in average execution price (fees included) with the
    // pre-trade marginal curve price; fees are also reported separately.
    const executionNumerator = quoteRaw * (10n ** BigInt(baseDecimals)) * q128;
    const spotDenominator = baseRaw * (10n ** BigInt(quoteDecimals)) * sqrt * sqrt;
    if (spotDenominator <= 0n) return null;
    const delta = executionNumerator >= spotDenominator
      ? executionNumerator - spotDenominator
      : spotDenominator - executionNumerator;
    const bps = Number(delta * 10000n / spotDenominator);
    return Number.isSafeInteger(bps) && bps >= 0 ? bps : null;
  } catch {
    return null;
  }
}

export function validateLeg1DbcEvidence(
  e: Leg1DbcEvidence,
  expected: { direction: Leg1DbcDirection; input_raw: string; now_ms?: number; max_age_seconds?: number; max_slippage_bps?: number },
): Leg1DbcValidation {
  const failed_checks: string[] = [];
  const buy = expected.direction === "USDC_TO_NBD";
  if (e.direction !== expected.direction) failed_checks.push("SWAP_DIRECTION_MISMATCH");
  if (!pubkeyEq(e.pool_address, LEG1_DBC_POOL)) failed_checks.push("DBC_POOL_IDENTITY_MISMATCH");
  if (!pubkeyEq(e.base_mint, LEG1_NBD_MINT) || !pubkeyEq(e.output_mint, buy ? LEG1_NBD_MINT : LEG1_USDC_MINT)) failed_checks.push("OUTPUT_MINT_IDENTITY_MISMATCH");
  if (!pubkeyEq(e.quote_mint, LEG1_USDC_MINT) || !pubkeyEq(e.input_mint, buy ? LEG1_USDC_MINT : LEG1_NBD_MINT)) failed_checks.push("INPUT_MINT_IDENTITY_MISMATCH");
  if (e.input_raw !== expected.input_raw || !positive(e.input_raw) || !positive(e.output_raw) ||
      !positive(e.minimum_output_raw) || BigInt(e.minimum_output_raw) >= BigInt(e.output_raw)) {
    failed_checks.push("EXACT_SIZE_OUTPUT_INVALID");
  }
  if (e.input_decimals !== (buy ? 6 : 6) || e.output_decimals !== (buy ? 6 : 6)) failed_checks.push("TOKEN_DECIMALS_MISMATCH");
  if (![e.trading_fee_raw, e.protocol_fee_raw, e.referral_fee_raw].every(unsignedInteger)) failed_checks.push("SDK_FEE_BREAKDOWN_REQUIRED");
  if (!e.sdk_quote_succeeded || !e.unsigned_transaction_built || !e.simulation_ok) failed_checks.push("DBC_UNSIGNED_SIMULATION_FAILED");
  if (!Number.isFinite(e.price_impact_bps) || e.price_impact_bps === null || e.price_impact_bps < 0 || e.price_impact_bps > 10000 ||
      e.price_impact_source !== "pre_trade_sqrt_price_vs_exact_in_average_execution_price") failed_checks.push("VALID_CURVE_PRICE_IMPACT_REQUIRED");
  const minimumSlippageBps = positive(e.output_raw) && positive(e.minimum_output_raw)
    ? Number((BigInt(e.output_raw) - BigInt(e.minimum_output_raw)) * 10000n / BigInt(e.output_raw)) : null;
  if (minimumSlippageBps === null || minimumSlippageBps <= 0 || minimumSlippageBps > (expected.max_slippage_bps ?? 50)) {
    failed_checks.push("DIRECTIONAL_MINIMUM_OUTPUT_BUFFER_INVALID");
  }
  if (![0, 1].includes(e.activation_type) || !Number.isSafeInteger(e.current_point) || e.current_point <= 0 ||
      !Number.isSafeInteger(e.slot) || e.slot <= 0) failed_checks.push("DBC_CURRENT_POINT_INVALID");
  const observed = Date.parse(e.observed_at);
  const age = (expected.now_ms ?? Date.now()) - observed;
  if (!Number.isFinite(observed) || age < 0 || age > (expected.max_age_seconds ?? 60) * 1000) failed_checks.push("FRESH_DBC_STATE_REQUIRED");
  return {
    verified: failed_checks.length === 0,
    expected_output_raw: positive(e.output_raw) ? e.output_raw : null,
    minimum_output_raw: positive(e.minimum_output_raw) ? e.minimum_output_raw : null,
    price_impact_bps: Number.isFinite(e.price_impact_bps) ? e.price_impact_bps : null,
    failed_checks,
  };
}
