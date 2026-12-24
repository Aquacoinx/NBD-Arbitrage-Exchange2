import { assertEquals } from "jsr:@std/assert@1";
import { calculateNbdBonusByExactDbcQuote, SIX_LEG_MARKETS, validatePonsFamilyQuote, type PonsCurveQuoteEvidence } from "./six-leg-market-policy.ts";

const now = Date.parse("2026-12-24T12:00:00Z");
function pons(direction: "NBB_TO_USDG" | "USDG_TO_NBB"): PonsCurveQuoteEvidence {
  const buy = direction === "USDG_TO_NBB";
  const m = SIX_LEG_MARKETS.pons_family;
  return {
    direction, chain_id: 4663, curve: m.curve, base_token: m.base_token, quote_token: m.quote_token,
    input_token: buy ? m.quote_token : m.base_token, output_token: buy ? m.base_token : m.quote_token,
    input_raw: buy ? "1000000" : "1000000000000000000",
    output_raw: buy ? "900000000000000000" : "950000",
    minimum_output_raw: buy ? "895500000000000000" : "945250",
    input_decimals: buy ? 6 : 18, output_decimals: buy ? 18 : 6,
    fee_base_bps: 100, fee_creator_bps: 300, fee_total_bps: 400,
    fee_schedule_verified: true, fees_included_in_output: true,
    fee_source: "PonsFamily on-chain feeBps()/creatorTaxBps() getters",
    price_impact_bps: 25, price_impact_source: "same_pons_curve_small_trade_reference",
    observed_at: "2026-12-24T11:59:30Z", block_number: "123456",
    quote_method: "pons_family_eth_call", protected_simulation_succeeded: true, quote_id: "mock-pons-quote",
  };
}
Deno.test("PonsFamily is the sole accepted NBB/USDG market for sell and buy directions", () => {
  for (const direction of ["NBB_TO_USDG", "USDG_TO_NBB"] as const) {
    const e = pons(direction);
    assertEquals(validatePonsFamilyQuote(e, { direction, input_raw: e.input_raw, now_ms: now }).verified, true);
  }
});
Deno.test("PonsFamily validator rejects another curve or external quote source", () => {
  const e = pons("NBB_TO_USDG");
  assertEquals(validatePonsFamilyQuote({ ...e, curve: "0x0000000000000000000000000000000000000001" }, { direction: e.direction, input_raw: e.input_raw, now_ms: now }).failed_checks.includes("PONS_CHAIN_OR_CURVE_IDENTITY_MISMATCH"), true);
});
Deno.test("PonsFamily validator rejects stale state, missing fees, impact and minimum protection", () => {
  const e = pons("USDG_TO_NBB");
  const invalid = validatePonsFamilyQuote({ ...e, observed_at: "2026-12-24T11:00:00Z", fee_schedule_verified: false, fees_included_in_output: false, price_impact_bps: null, minimum_output_raw: "0" }, { direction: e.direction, input_raw: e.input_raw, now_ms: now });
  assertEquals(invalid.verified, false);
  assertEquals(invalid.failed_checks.includes("PONS_CHAIN_STATE_STALE"), true);
  assertEquals(invalid.failed_checks.includes("PONS_ONCHAIN_FEE_BREAKDOWN_UNVERIFIED"), true);
  assertEquals(invalid.failed_checks.includes("PONS_CURVE_PRICE_IMPACT_UNVERIFIED"), true);
});
Deno.test("NBD bonus uses an exact-size DBC sell quote and includes verified costs", () => {
  const r = calculateNbdBonusByExactDbcQuote({
    capital_usdc_raw: "100000000", final_usdc_raw: "100000000", verified_cost_usdc_raw: "1000000",
    target_return_bps: 300, available_nbd_raw: "10000000",
    quoteNbdToUsdcRaw: nbd => nbd,
  });
  assertEquals(r.verified, true);
  assertEquals(r.required_bonus_nbd_raw, "4000000");
  assertEquals(r.bonus_usdc_raw, "4000000");
  assertEquals(r.net_return_bps, 300);
});
Deno.test("NBD bonus is zero when the net target is already met", () => {
  const r = calculateNbdBonusByExactDbcQuote({
    capital_usdc_raw: "100000000", final_usdc_raw: "104000000", verified_cost_usdc_raw: "1000000",
    target_return_bps: 300, available_nbd_raw: "10000000", quoteNbdToUsdcRaw: nbd => nbd,
  });
  assertEquals(r.verified, true);
  assertEquals(r.required_bonus_nbd_raw, "0");
});
Deno.test("NBD bonus fails closed when central wallet inventory cannot reach target", () => {
  const r = calculateNbdBonusByExactDbcQuote({
    capital_usdc_raw: "100000000", final_usdc_raw: "100000000", verified_cost_usdc_raw: "1000000",
    target_return_bps: 300, available_nbd_raw: "1000000", quoteNbdToUsdcRaw: nbd => nbd,
  });
  assertEquals(r.verified, false);
  assertEquals(r.status, "BLOCKED_INSUFFICIENT_CENTRAL_WALLET_NBD");
});
