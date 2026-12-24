export const SIX_LEG_MARKETS = {
  meteora_dbc: {
    pool: "3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3",
    base_token: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",
    quote_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    base_decimals: 6,
    quote_decimals: 6,
  },
  pons_family: {
    curve: "0x5a2e89e8b759468c5e87cfb043fe42668fcd277b",
    base_token: "0xfc786a3d29753aea901020c628e57354a1361690",
    quote_token: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
    base_decimals: 18,
    quote_decimals: 6,
    chain_id: 4663,
  },
} as const;

export type PonsDirection = "NBB_TO_USDG" | "USDG_TO_NBB";
export interface PonsCurveQuoteEvidence {
  direction: PonsDirection;
  chain_id: number;
  curve: string;
  base_token: string;
  quote_token: string;
  input_token: string;
  output_token: string;
  input_raw: string;
  output_raw: string;
  minimum_output_raw: string;
  input_decimals: number;
  output_decimals: number;
  fee_base_bps: number | null;
  fee_creator_bps: number | null;
  fee_total_bps: number | null;
  fee_schedule_verified: boolean;
  fees_included_in_output: boolean;
  fee_source: string | null;
  price_impact_bps: number | null;
  price_impact_source: string | null;
  observed_at: string;
  block_number: string;
  quote_method: "pons_family_eth_call";
  protected_simulation_succeeded: boolean;
  quote_id: string;
}
export interface PonsCurveValidation {
  verified: boolean;
  failed_checks: string[];
  effective_quote_per_base: number | null;
  price_impact_bps: number | null;
}
const isRaw = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);
const positiveRaw = (v: unknown): v is string => isRaw(v) && BigInt(v) > 0n;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.toLowerCase();

export function validatePonsFamilyQuote(
  e: PonsCurveQuoteEvidence,
  expected: { direction: PonsDirection; input_raw: string; now_ms?: number; max_age_seconds?: number; max_slippage_bps?: number },
): PonsCurveValidation {
  const failed_checks: string[] = [];
  const buy = expected.direction === "USDG_TO_NBB";
  const m = SIX_LEG_MARKETS.pons_family;
  if (e.direction !== expected.direction) failed_checks.push("PONS_DIRECTION_MISMATCH");
  if (e.chain_id !== m.chain_id || !same(e.curve, m.curve)) failed_checks.push("PONS_CHAIN_OR_CURVE_IDENTITY_MISMATCH");
  if (!same(e.base_token, m.base_token) || !same(e.quote_token, m.quote_token)) failed_checks.push("PONS_BASE_OR_QUOTE_TOKEN_MISMATCH");
  if (!same(e.input_token, buy ? m.quote_token : m.base_token) ||
      !same(e.output_token, buy ? m.base_token : m.quote_token)) failed_checks.push("PONS_DIRECTION_TOKEN_MISMATCH");
  if (e.input_raw !== expected.input_raw || !positiveRaw(e.input_raw) || !positiveRaw(e.output_raw) ||
      !positiveRaw(e.minimum_output_raw) || BigInt(e.minimum_output_raw) >= BigInt(e.output_raw)) {
    failed_checks.push("PONS_EXACT_SIZE_OR_MINIMUM_OUTPUT_INVALID");
  }
  if (e.input_decimals !== (buy ? m.quote_decimals : m.base_decimals) ||
      e.output_decimals !== (buy ? m.base_decimals : m.quote_decimals)) failed_checks.push("PONS_TOKEN_DECIMALS_MISMATCH");
  const minBufferBps = positiveRaw(e.output_raw) && positiveRaw(e.minimum_output_raw)
    ? Number((BigInt(e.output_raw) - BigInt(e.minimum_output_raw)) * 10000n / BigInt(e.output_raw)) : null;
  if (minBufferBps === null || minBufferBps <= 0 || minBufferBps > (expected.max_slippage_bps ?? 50)) {
    failed_checks.push("PONS_MINIMUM_OUTPUT_BUFFER_INVALID");
  }
  if (e.quote_method !== "pons_family_eth_call" || e.protected_simulation_succeeded !== true ||
      !/^[1-9][0-9]*$/.test(e.block_number) || !e.quote_id.trim()) {
    failed_checks.push("PONS_NATIVE_PROTECTED_SIMULATION_REQUIRED");
  }
  const feeRatesValid = Number.isInteger(e.fee_base_bps) && e.fee_base_bps !== null && e.fee_base_bps >= 0 &&
    Number.isInteger(e.fee_creator_bps) && e.fee_creator_bps !== null && e.fee_creator_bps >= 0 &&
    Number.isInteger(e.fee_total_bps) && e.fee_total_bps !== null &&
    e.fee_total_bps === e.fee_base_bps + e.fee_creator_bps && e.fee_total_bps <= 10000;
  if (!e.fee_schedule_verified || !feeRatesValid || e.fees_included_in_output !== true ||
      e.fee_source !== "PonsFamily on-chain feeBps()/creatorTaxBps() getters") {
    failed_checks.push("PONS_ONCHAIN_FEE_BREAKDOWN_UNVERIFIED");
  }
  if (!Number.isFinite(e.price_impact_bps) || e.price_impact_bps === null ||
      e.price_impact_bps < 0 || e.price_impact_bps > 10000 ||
      e.price_impact_source !== "same_pons_curve_small_trade_reference") {
    failed_checks.push("PONS_CURVE_PRICE_IMPACT_UNVERIFIED");
  }
  const observed = Date.parse(e.observed_at);
  const age = (expected.now_ms ?? Date.now()) - observed;
  if (!Number.isFinite(observed) || age < 0 || age > (expected.max_age_seconds ?? 60) * 1000) {
    failed_checks.push("PONS_CHAIN_STATE_STALE");
  }
  const input = positiveRaw(e.input_raw) ? Number(e.input_raw) / 10 ** e.input_decimals : NaN;
  const output = positiveRaw(e.output_raw) ? Number(e.output_raw) / 10 ** e.output_decimals : NaN;
  const effective = input > 0 && output > 0 ? output / input : null;
  if (effective === null || !Number.isFinite(effective) || effective <= 0) failed_checks.push("PONS_EFFECTIVE_CURVE_PRICE_UNAVAILABLE");
  return {
    verified: failed_checks.length === 0,
    failed_checks: [...new Set(failed_checks)],
    effective_quote_per_base: effective,
    price_impact_bps: Number.isFinite(e.price_impact_bps) ? e.price_impact_bps : null,
  };
}

export interface NbdBonusResult {
  verified: boolean;
  status: string;
  required_bonus_nbd_raw: string | null;
  bonus_usdc_raw: string | null;
  final_usdc_after_bonus_raw: string | null;
  net_return_bps: number | null;
  target_return_bps: number;
  failed_checks: string[];
}

/**
 * Finds the smallest NBD bonus whose exact-size Meteora DBC sell quote reaches
 * the participant's net USDC target after verified costs. The quote callback
 * must use the same current DBC pool state and include pool/transfer fees.
 */
export function calculateNbdBonusByExactDbcQuote(input: {
  capital_usdc_raw: string;
  final_usdc_raw: string;
  verified_cost_usdc_raw: string;
  target_return_bps: number;
  available_nbd_raw: string;
  quoteNbdToUsdcRaw: (nbdRaw: bigint) => bigint;
}): NbdBonusResult {
  const failed_checks: string[] = [];
  const rawFields = [input.capital_usdc_raw, input.final_usdc_raw, input.verified_cost_usdc_raw, input.available_nbd_raw];
  if (!rawFields.every(isRaw)) failed_checks.push("BONUS_RAW_AMOUNT_INVALID");
  if (!Number.isInteger(input.target_return_bps) || input.target_return_bps < 200 || input.target_return_bps > 500) {
    failed_checks.push("BONUS_TARGET_MUST_BE_2_TO_5_PERCENT");
  }
  if (failed_checks.length) return {
    verified: false, status: "BLOCKED_INVALID_BONUS_INPUT", required_bonus_nbd_raw: null,
    bonus_usdc_raw: null, final_usdc_after_bonus_raw: null, net_return_bps: null,
    target_return_bps: input.target_return_bps, failed_checks,
  };
  const capital = BigInt(input.capital_usdc_raw);
  const final = BigInt(input.final_usdc_raw);
  const costs = BigInt(input.verified_cost_usdc_raw);
  const inventory = BigInt(input.available_nbd_raw);
  if (capital <= 0n || final < 0n || costs < 0n || inventory < 0n) failed_checks.push("BONUS_AMOUNTS_OUT_OF_RANGE");
  if (failed_checks.length) return {
    verified: false, status: "BLOCKED_INVALID_BONUS_INPUT", required_bonus_nbd_raw: null,
    bonus_usdc_raw: null, final_usdc_after_bonus_raw: null, net_return_bps: null,
    target_return_bps: input.target_return_bps, failed_checks,
  };
  const target = capital + (capital * BigInt(input.target_return_bps) + 9999n) / 10000n;
  const needed = target + costs > final ? target + costs - final : 0n;
  if (needed === 0n) {
    const net = final - costs;
    return {
      verified: true, status: "TARGET_ALREADY_MET_NO_BONUS_REQUIRED", required_bonus_nbd_raw: "0",
      bonus_usdc_raw: "0", final_usdc_after_bonus_raw: final.toString(),
      net_return_bps: Number((net - capital) * 10000n / capital),
      target_return_bps: input.target_return_bps, failed_checks: [],
    };
  }
  if (inventory === 0n) return {
    verified: false, status: "BLOCKED_NO_CENTRAL_WALLET_NBD_INVENTORY",
    required_bonus_nbd_raw: null, bonus_usdc_raw: null, final_usdc_after_bonus_raw: null,
    net_return_bps: null, target_return_bps: input.target_return_bps,
    failed_checks: ["CENTRAL_WALLET_NBD_INVENTORY_INSUFFICIENT"],
  };
  let low = 1n, high = inventory;
  let highQuote: bigint;
  try { highQuote = input.quoteNbdToUsdcRaw(high); } catch {
    return {
      verified: false, status: "BLOCKED_DBC_BONUS_QUOTE_FAILED", required_bonus_nbd_raw: null,
      bonus_usdc_raw: null, final_usdc_after_bonus_raw: null, net_return_bps: null,
      target_return_bps: input.target_return_bps, failed_checks: ["DBC_EXACT_SIZE_BONUS_QUOTE_FAILED"],
    };
  }
  if (highQuote < needed) return {
    verified: false, status: "BLOCKED_INSUFFICIENT_CENTRAL_WALLET_NBD",
    required_bonus_nbd_raw: null, bonus_usdc_raw: highQuote.toString(),
    final_usdc_after_bonus_raw: (final + highQuote).toString(), net_return_bps: null,
    target_return_bps: input.target_return_bps, failed_checks: ["CENTRAL_WALLET_NBD_CANNOT_REACH_TARGET"],
  };
  try {
    while (low < high) {
      const mid = (low + high) / 2n;
      if (input.quoteNbdToUsdcRaw(mid) >= needed) high = mid;
      else low = mid + 1n;
    }
    const bonusUsdc = input.quoteNbdToUsdcRaw(low);
    const finalAfter = final + bonusUsdc;
    const netAfterCosts = finalAfter - costs;
    const returnBps = Number((netAfterCosts - capital) * 10000n / capital);
    if (netAfterCosts < target) throw new Error("NET_TARGET_NOT_REACHED_AFTER_COSTS");
    return {
      verified: true, status: "BONUS_SIZED_FROM_EXACT_METEORA_DBC_SELL_QUOTE",
      required_bonus_nbd_raw: low.toString(), bonus_usdc_raw: bonusUsdc.toString(),
      final_usdc_after_bonus_raw: finalAfter.toString(), net_return_bps: returnBps,
      target_return_bps: input.target_return_bps, failed_checks: [],
    };
  } catch {
    return {
      verified: false, status: "BLOCKED_DBC_BONUS_QUOTE_FAILED", required_bonus_nbd_raw: null,
      bonus_usdc_raw: null, final_usdc_after_bonus_raw: null, net_return_bps: null,
      target_return_bps: input.target_return_bps, failed_checks: ["DBC_EXACT_SIZE_BONUS_QUOTE_FAILED_OR_TARGET_NOT_REACHED"],
    };
  }
}
