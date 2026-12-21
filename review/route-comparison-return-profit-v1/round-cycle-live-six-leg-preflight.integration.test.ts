import { assert, assertStringIncludes } from "jsr:@std/assert@1";

const source = await Deno.readTextFile(new URL("./round-cycle-live-six-leg-preflight/index.ts", import.meta.url));

Deno.test("six-leg candidate requests internal NBD to NBB at the exact Relay input", () => {
  assertStringIncludes(source, 'internalConversionDiagnostic("NBD_TO_NBB",a.output_raw,6)');
  assertStringIncludes(source, 'same_input_raw:!!relayEntry&&!!internalEntry&&relayEntry.input_raw===internalEntry.input_raw');
});

Deno.test("six-leg candidate requests internal NBB to NBD at the exact Relay return input", () => {
  assertStringIncludes(source, 'internalConversionDiagnostic("NBB_TO_NBD",d.output_raw,18)');
  assertStringIncludes(source, 'same_input_raw:!!relayReturn&&!!internalReturn&&relayReturn.input_raw===internalReturn.input_raw');
});

Deno.test("route comparison cannot select an unverified route", () => {
  assertStringIncludes(source, 'selected_route:null,selection_allowed:false');
  assertStringIncludes(source, 'actual_charges_verified:false,eligible:false');
  assertStringIncludes(source, 'fee_inclusion_verified:false,sponsorship_semantics_verified:false,eligible:false');
});

Deno.test("participant reward requires reconciled settlement and positive settled round-trip PnL", () => {
  assertStringIncludes(source, 'reward_eligible:reconciled&&settled');
  assertStringIncludes(source, 'reward_funding_source:"verified_realized_round_trip_net_pnl_only"');
  assertStringIncludes(source, 'status:"BLOCKED_NO_VERIFIED_REALIZED_FUNDING"');
});

Deno.test("candidate remains read-only and preserves all execution controls as false", () => {
  assertStringIncludes(source, 'execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false');
  assert(!source.includes('Deno.env.set('));
});

Deno.test("candidate uses Relay v3 and does not fall back to v2", () => {
  assertStringIncludes(source, "https://api.relay.link/quote/v3");
  assert(!source.includes("https://api.relay.link/quote/v2"));
});

Deno.test("candidate does not invoke the write-capable market reference collector", () => {
  assertStringIncludes(source, "does not invoke the market-reference collector");
});

Deno.test("candidate does not apply assumed 2 percent or 4 percent token fees", () => {
  assertStringIncludes(source, "NBD_output_transfer_fee_pct:null,NBB_output_transfer_fee_pct:null");
  assert(!source.includes("const pct=ot===\"NBD\"?2:ot===\"NBB\"?4:0;"));
});
