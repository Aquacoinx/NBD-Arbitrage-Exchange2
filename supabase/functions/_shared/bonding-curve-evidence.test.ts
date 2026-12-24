import { assertEquals } from "jsr:@std/assert@1";
import { validateBondingCurveEvidence, type BondingCurveSimulationEvidence } from "./bonding-curve-evidence.ts";

const base: BondingCurveSimulationEvidence = {
  protocol: "meteora_dbc", pool_address: "PoolA", token_address: "NBD", quote_token_address: "USDC",
  input_raw: "300000", output_raw: "28000000", minimum_output_raw: "27860000", input_decimals: 6, output_decimals: 6,
  reference_token_price_usd: 0.0000105, quote_token_price_usd: 1,
  observed_at: "2026-12-24T10:00:00.000Z", state_slot_or_block: "123456",
  simulation_method: "meteora_dbc_sdk", simulation_succeeded: true,
  token_identity_verified: true, pool_identity_verified: true, quote_identity_verified: true,
  native_curve_price_verified: true, fee_evidence_verified: true, price_impact_bps: 35, source_quote_id: "native-curve-quote-1",
};
const expected = { protocol:"meteora_dbc" as const, pool_address:"PoolA", token_address:"NBD", quote_token_address:"USDC", now_ms:Date.parse("2026-12-24T10:01:00.000Z") };

Deno.test("accepts fresh Meteora DBC SDK simulation without volume or CPMM liquidity fields", () => {
  const r=validateBondingCurveEvidence(base,expected);
  assertEquals(r.verified,true); assertEquals(r.failed_checks,[]); assertEquals(r.input_value_usd,0.3);
});
Deno.test("rejects mismatched pool and token identity", () => {
  const r=validateBondingCurveEvidence({...base,pool_address:"other",token_identity_verified:false},expected);
  assertEquals(r.failed_checks.includes("POOL_IDENTITY_UNVERIFIED"),true);
  assertEquals(r.failed_checks.includes("TOKEN_IDENTITY_UNVERIFIED"),true);
});
Deno.test("rejects stale chain state", () => {
  const r=validateBondingCurveEvidence({...base,observed_at:"2026-12-24T09:00:00.000Z"},expected);
  assertEquals(r.failed_checks.includes("FRESH_CHAIN_STATE_REQUIRED"),true);
});
Deno.test("accepts Pons V2 only with protocol-native eth_call evidence", () => {
  const p:BondingCurveSimulationEvidence={...base,protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",input_decimals:6,output_decimals:18,simulation_method:"pons_v2_eth_call"};
  const r=validateBondingCurveEvidence(p,{protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",now_ms:expected.now_ms});
  assertEquals(r.verified,true);
});
Deno.test("rejects failed protocol-native simulation", () => {
  const r=validateBondingCurveEvidence({...base,simulation_succeeded:false},expected);
  assertEquals(r.failed_checks.includes("PROTOCOL_NATIVE_SIMULATION_REQUIRED"),true);
});
Deno.test("accepts native curve valuation without any independent market reference", () => {
  const r=validateBondingCurveEvidence(base,expected);
  assertEquals(r.verified,true);
});
Deno.test("rejects missing native curve valuation, fees or price impact", () => {
  const r=validateBondingCurveEvidence({...base,native_curve_price_verified:false,fee_evidence_verified:false,price_impact_bps:NaN},expected);
  assertEquals(r.failed_checks.includes("NATIVE_CURVE_PRICE_REQUIRED"),true);
  assertEquals(r.failed_checks.includes("PROTOCOL_FEE_EVIDENCE_REQUIRED"),true);
  assertEquals(r.failed_checks.includes("CURVE_PRICE_IMPACT_REQUIRED"),true);
});
Deno.test("rejects protocol adapter mismatch", () => {
  const r=validateBondingCurveEvidence({...base,simulation_method:"pons_v2_eth_call"},expected);
  assertEquals(r.failed_checks.includes("PROTOCOL_NATIVE_SIMULATION_REQUIRED"),true);
});

Deno.test("rejects mismatched quote-token identity", () => {
  const r=validateBondingCurveEvidence({...base,quote_token_address:"wrong"},expected);
  assertEquals(r.failed_checks.includes("QUOTE_TOKEN_IDENTITY_UNVERIFIED"),true);
});
Deno.test("rejects zero output from a curve simulation", () => {
  const r=validateBondingCurveEvidence({...base,output_raw:"0"},expected);
  assertEquals(r.failed_checks.includes("POSITIVE_SIMULATED_AMOUNT_REQUIRED"),true);
});
