import { assertEquals } from "jsr:@std/assert@1";
import {
  LEG1_DBC_POOL, LEG1_NBD_MINT, LEG1_USDC_MINT,
  calculateLeg1DbcPriceImpactBps, validateLeg1DbcEvidence,
  type Leg1DbcEvidence, type Leg1DbcDirection,
} from "./leg1-dbc-evidence.ts";

const now = Date.parse("2026-12-24T10:01:00Z");
function fixture(direction: Leg1DbcDirection): Leg1DbcEvidence {
  const buy = direction === "USDC_TO_NBD";
  return {
    direction, pool_address: LEG1_DBC_POOL, base_mint: LEG1_NBD_MINT, quote_mint: LEG1_USDC_MINT,
    input_mint: buy ? LEG1_USDC_MINT : LEG1_NBD_MINT,
    output_mint: buy ? LEG1_NBD_MINT : LEG1_USDC_MINT,
    input_raw: buy ? "300000" : "28000000000",
    output_raw: buy ? "28000000000" : "300000",
    minimum_output_raw: buy ? "27860000000" : "298500",
    input_decimals: 6, output_decimals: 6,
    price_impact_bps: 35,
    price_impact_source: "pre_trade_sqrt_price_vs_exact_in_average_execution_price",
    trading_fee_raw: "100", protocol_fee_raw: "20", referral_fee_raw: "0",
    observed_at: "2026-12-24T10:00:30Z", slot: 123456,
    current_point: 1798110000, activation_type: 1,
    simulation_ok: true, unsigned_transaction_built: true, sdk_quote_succeeded: true,
  };
}
const expected = (direction: Leg1DbcDirection) => ({
  direction, input_raw: direction === "USDC_TO_NBD" ? "300000" : "28000000000", now_ms: now,
});

Deno.test("accepts exact-size fresh USDC to NBD DBC simulation", () =>
  assertEquals(validateLeg1DbcEvidence(fixture("USDC_TO_NBD"), expected("USDC_TO_NBD")).verified, true));
Deno.test("accepts exact-size fresh NBD to USDC DBC simulation", () =>
  assertEquals(validateLeg1DbcEvidence(fixture("NBD_TO_USDC"), expected("NBD_TO_USDC")).verified, true));
Deno.test("rejects wrong pool identity in both directions", () => {
  for (const direction of ["USDC_TO_NBD", "NBD_TO_USDC"] as const) {
    assertEquals(validateLeg1DbcEvidence({...fixture(direction), pool_address:"wrong"}, expected(direction)).failed_checks.includes("DBC_POOL_IDENTITY_MISMATCH"), true);
  }
});
Deno.test("rejects direction-specific mint mismatch", () => {
  assertEquals(validateLeg1DbcEvidence({...fixture("NBD_TO_USDC"), input_mint:LEG1_USDC_MINT}, expected("NBD_TO_USDC")).failed_checks.includes("INPUT_MINT_IDENTITY_MISMATCH"), true);
});
Deno.test("rejects an output/minimum pair with no protection buffer", () =>
  assertEquals(validateLeg1DbcEvidence({...fixture("NBD_TO_USDC"), minimum_output_raw:"300000"}, expected("NBD_TO_USDC")).failed_checks.includes("EXACT_SIZE_OUTPUT_INVALID"), true));
Deno.test("rejects a minimum-output buffer above the 50 bps policy", () =>
  assertEquals(validateLeg1DbcEvidence({...fixture("USDC_TO_NBD"), minimum_output_raw:"27800000000"}, expected("USDC_TO_NBD")).failed_checks.includes("DIRECTIONAL_MINIMUM_OUTPUT_BUFFER_INVALID"), true));
Deno.test("rejects missing SDK fee breakdown", () =>
  assertEquals(validateLeg1DbcEvidence({...fixture("USDC_TO_NBD"), trading_fee_raw:""}, expected("USDC_TO_NBD")).failed_checks.includes("SDK_FEE_BREAKDOWN_REQUIRED"), true));
Deno.test("rejects missing or fabricated price impact", () =>
  assertEquals(validateLeg1DbcEvidence({...fixture("NBD_TO_USDC"), price_impact_bps:null}, expected("NBD_TO_USDC")).failed_checks.includes("VALID_CURVE_PRICE_IMPACT_REQUIRED"), true));
Deno.test("rejects stale DBC state", () =>
  assertEquals(validateLeg1DbcEvidence({...fixture("USDC_TO_NBD"), observed_at:"2026-12-24T09:00:00Z"}, expected("USDC_TO_NBD")).failed_checks.includes("FRESH_DBC_STATE_REQUIRED"), true));
Deno.test("rejects failed unsigned transaction simulation", () =>
  assertEquals(validateLeg1DbcEvidence({...fixture("NBD_TO_USDC"), simulation_ok:false}, expected("NBD_TO_USDC")).failed_checks.includes("DBC_UNSIGNED_SIMULATION_FAILED"), true));
Deno.test("calculates zero impact when exact-in execution equals the pre-trade curve price", () =>
  assertEquals(calculateLeg1DbcPriceImpactBps({
    direction:"USDC_TO_NBD", input_raw:"1000000", output_raw:"1000000",
    input_decimals:6, output_decimals:6, pre_trade_sqrt_price:(1n << 64n).toString(),
  }), 0));
Deno.test("calculates the same absolute impact for buy and sell execution prices", () => {
  const sqrt=(1n << 64n).toString();
  const buy=calculateLeg1DbcPriceImpactBps({direction:"USDC_TO_NBD",input_raw:"1010000",output_raw:"1000000",input_decimals:6,output_decimals:6,pre_trade_sqrt_price:sqrt});
  const sell=calculateLeg1DbcPriceImpactBps({direction:"NBD_TO_USDC",input_raw:"1000000",output_raw:"1010000",input_decimals:6,output_decimals:6,pre_trade_sqrt_price:sqrt});
  assertEquals(buy,100); assertEquals(sell,100);
});
