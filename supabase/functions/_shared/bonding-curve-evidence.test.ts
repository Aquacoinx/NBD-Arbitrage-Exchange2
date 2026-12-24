import { assertEquals } from "jsr:@std/assert@1";
import { validateBondingCurveEvidence, type BondingCurveSimulationEvidence } from "./bonding-curve-evidence.ts";

const base: BondingCurveSimulationEvidence = {
  protocol: "meteora_dbc", pool_address: "PoolA", token_address: "NBD", quote_token_address: "USDC",
  input_raw: "300000", output_raw: "28000000", input_decimals: 6, output_decimals: 6,
  reference_token_price_usd: 0.0000105, quote_token_price_usd: 1,
  observed_at: "2026-12-24T10:00:00.000Z", state_slot_or_block: "123456",
  simulation_method: "meteora_dbc_sdk", simulation_succeeded: true,
  token_identity_verified: true, pool_identity_verified: true, quote_identity_verified: true,
  independent_reference_verified: true, source_quote_id: "independent-ref-1+2", reference_source_count: 2,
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
Deno.test("accepts Pons V2 sell quote as the sole NBB/ USDG valuation source", () => {
  const p:BondingCurveSimulationEvidence={...base,protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",input_raw:"1000000000000000000000",output_raw:"2860",input_decimals:18,output_decimals:6,simulation_method:"pons_v2_eth_call",independent_reference_verified:false,reference_source_count:0,source_quote_id:"",reference_token_price_usd:undefined,quote_token_price_usd:undefined};
  const r=validateBondingCurveEvidence(p,{protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",now_ms:expected.now_ms});
  assertEquals(r.verified,true);
  assertEquals(r.failed_checks,[]);
  assertEquals(r.effective_price_quote_per_token,0.00000286);
  assertEquals(r.input_value_usd,null);
  assertEquals(r.output_value_usd,null);
});

Deno.test("accepts Pons V2 buy quote and normalizes USDG per NBB with opposite raw-amount orientation", () => {
  const p:BondingCurveSimulationEvidence={...base,protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",input_raw:"2860",output_raw:"922171669890067909338",input_decimals:6,output_decimals:18,simulation_method:"pons_v2_eth_call",independent_reference_verified:false,reference_source_count:0,source_quote_id:"",reference_token_price_usd:undefined,quote_token_price_usd:undefined};
  const r=validateBondingCurveEvidence(p,{protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",now_ms:expected.now_ms});
  assertEquals(r.verified,true);
  assertEquals(r.effective_price_quote_per_token !== null,true);
  assertEquals(r.failed_checks,[]);
});

Deno.test("rejects Pons V2 evidence when the configured curve or quote token is wrong", () => {
  const p:BondingCurveSimulationEvidence={...base,protocol:"pons_v2",pool_address:"WrongCurve",token_address:"NBB",quote_token_address:"USDG",input_raw:"1000000000000000000000",output_raw:"2860",input_decimals:18,output_decimals:6,simulation_method:"pons_v2_eth_call",independent_reference_verified:false,reference_source_count:0,source_quote_id:""};
  const r=validateBondingCurveEvidence(p,{protocol:"pons_v2",pool_address:"PonsPool",token_address:"NBB",quote_token_address:"USDG",now_ms:expected.now_ms});
  assertEquals(r.verified,false);
  assertEquals(r.failed_checks.includes("POOL_IDENTITY_UNVERIFIED"),true);
});
Deno.test("rejects failed protocol-native simulation", () => {
  const r=validateBondingCurveEvidence({...base,simulation_succeeded:false},expected);
  assertEquals(r.failed_checks.includes("PROTOCOL_NATIVE_SIMULATION_REQUIRED"),true);
});
Deno.test("rejects missing independent reference", () => {
  const r=validateBondingCurveEvidence({...base,independent_reference_verified:false},expected);
  assertEquals(r.failed_checks.includes("FRESH_INDEPENDENT_REFERENCE_REQUIRED"),true);
});

Deno.test("rejects a single independent reference source", () => {
  const r=validateBondingCurveEvidence({...base,reference_source_count:1},expected);
  assertEquals(r.failed_checks.includes("FRESH_INDEPENDENT_REFERENCE_REQUIRED"),true);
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
