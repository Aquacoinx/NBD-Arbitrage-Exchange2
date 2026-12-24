import { assertEquals } from "jsr:@std/assert@1";
import { validateBondingCurveEvidence, type BondingCurveSimulationEvidence } from "./bonding-curve-evidence.ts";

const base: BondingCurveSimulationEvidence = {
  protocol: "meteora_dbc",
  pool_address: "PoolA",
  token_address: "NBD",
  quote_token_address: "USDC",
  input_raw: "300000",
  output_raw: "28000000",
  input_decimals: 6,
  output_decimals: 6,
  reference_token_price_usd: 0.0000105,
  quote_token_price_usd: 1,
  observed_at: "2026-12-24T10:00:00.000Z",
  state_slot_or_block: "123456",
  simulation_method: "meteora_dbc_sdk",
  simulation_succeeded: true,
  token_identity_verified: true,
  pool_identity_verified: true,
  quote_identity_verified: true,
  independent_reference_verified: true,
  source_quote_id: "independent-ref-1",
};

const expected = {
  protocol: "meteora_dbc" as const,
  pool_address: "PoolA",
  token_address: "NBD",
  quote_token_address: "USDC",
  now_ms: Date.parse("2026-12-24T10:01:00.000Z"),
};

Deno.test("accepts fresh Meteora DBC SDK simulation without volume or CPMM liquidity fields", () => {
  const result = validateBondingCurveEvidence(base, expected);
  assertEquals(result.verified, true);
  assertEquals(result.failed_checks, []);
  assertEquals(result.input_value_usd, 0.3);
});

Deno.test("rejects wrong pool or token identity", () => {
  const result = validateBondingCurveEvidence({...base, pool_address: "other", token_identity_verified: false}, expected);
  assertEquals(result.failed_checks.includes("POOL_IDENTITY_UNVERIFIED"), true);
  assertEquals(result.failed_checks.includes("TOKEN_IDENTITY_UNVERIFIED"), true);
});

Deno.test("rejects stale chain state", () => {
  const result = validateBondingCurveEvidence({...base, observed_at: "2026-12-24T09:00:00.000Z"}, expected);
  assertEquals(result.failed_checks.includes("FRESH_CHAIN_STATE_REQUIRED"), true);
});

Deno.test("requires protocol-native Pons V2 eth_call simulation", () => {
  const pons: BondingCurveSimulationEvidence = {
    ...base,
    protocol: "pons_v2",
    pool_address: "PonsPool",
    token_address: "NBB",
    quote_token_address: "USDG",
    input_decimals: 6,
    output_decimals: 18,
    simulation_method: "pons_v2_eth_call",
  };
  const result = validateBondingCurveEvidence(pons, {
    protocol: "pons_v2",
    pool_address: "PonsPool",
    token_address: "NBB",
    quote_token_address: "USDG",
    now_ms: Date.parse("2026-12-24T10:01:00.000Z"),
  });
  assertEquals(result.verified, true);
});

Deno.test("rejects failed or wrong simulation adapter", () => {
  const result = validateBondingCurveEvidence({...base, simulation_succeeded: false}, expected);
  assertEquals(result.failed_checks.includes("PROTOCOL_NATIVE_SIMULATION_REQUIRED"), true);
});

Deno.test("rejects missing independent price evidence", () => {
  const result = validateBondingCurveEvidence({...base, independent_reference_verified: false}, expected);
  assertEquals(result.failed_checks.includes("FRESH_INDEPENDENT_REFERENCE_REQUIRED"), true);
});
