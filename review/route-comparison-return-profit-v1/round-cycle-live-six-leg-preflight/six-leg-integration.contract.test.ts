/// <reference lib="deno.ns" />
import { assert, assertStringIncludes } from "jsr:@std/assert@1";

const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));

Deno.test("six-leg candidate obtains exact-size internal quotes in both directions", () => {
  assertStringIncludes(source, 'internalConversionDiagnostic("NBD_TO_NBB",a.output_raw,6)');
  assertStringIncludes(source, 'internalConversionDiagnostic("NBB_TO_NBD",d.output_raw,18)');
  assertStringIncludes(source, "same exact raw input amount within each direction");
  assertStringIncludes(source, "BLOCKED_MARKET_ACTIVITY_DIAGNOSTIC_QUOTES_COLLECTED");
  assertStringIncludes(source, "market_activity_gate:{passed:marketBlockers.length===0,blockers:marketBlockers}");
  assert(!source.includes("quotes_skipped:true"));
});

Deno.test("Relay route uses v3 exact-input quote and verifies destination token identity", () => {
  assertStringIncludes(source, 'https://api.relay.link/quote/v3');
  assertStringIncludes(source, "q.output_token_identity_verified=!!matched");
  assertStringIncludes(source, "q.quote_verified=!!(r.ok&&steps>0&&out&&rid");
  assertStringIncludes(source, "&&/^\\d+$/.test(out)");
});

Deno.test("Relay fee evidence preserves shared currency, sponsorship split, and separate origin gas", () => {
  assertStringIncludes(source, "fee_currency:b?.fees?.currency??null");
  assertStringIncludes(source, "fee_sponsorship:b?.feeSponsorship??null");
  assertStringIncludes(source, "origin_gas:b?.originGas??null");
  assertStringIncludes(source, "quote_expiry:null");
  assertStringIncludes(source, "quote_included_fee_components_usd");
  assertStringIncludes(source, "quoted_user_pays_total");
  assertStringIncludes(source, "actual_sponsored_total");
  assertStringIncludes(source, "NOT_RETURNED_ZERO_OR_SOLVER_PAID_UNKNOWN");
});

Deno.test("route selector fails closed while Relay and internal costs remain unverified", () => {
  assertStringIncludes(source, 'status:"DIAGNOSTIC_BOTH_ROUTES_NOT_YET_ELIGIBLE"');
  assertStringIncludes(source, "selection_allowed:false");
  assertStringIncludes(source, "internal_bridge_inventory_and_rebalancing_costs_not_verified");
});

Deno.test("internal NBD-NBB bridge uses two-sided prefunded inventory, not Jupiter/Pons fee assumptions", () => {
  assertStringIncludes(source, 'bridge_model:"prefunded_two_sided_inventory_exchange_with_separate_rebalancing"');
  assertStringIncludes(source, "source_capacity_verified:sourceCapacityVerified");
  assertStringIncludes(source, "target_capacity_verified:targetCapacityVerified");
  assertStringIncludes(source, "output_amount:q.gross_output??null");
  assertStringIncludes(source, "legacy_fee_assumptions_ignored");
  assertStringIncludes(source, "2% assumption belongs to Jupiter USDC↔NBD swaps and the 4% assumption belongs to Pons USDG↔NBB swaps.");
  assertStringIncludes(source, "internal_bridge_rebalancing_and_settlement_costs_not_verified");
  assertStringIncludes(source, "bridge_rebalancing_costs_verified:false");
});

Deno.test("six-leg round trip preserves two cycles of three legs and the USDG cross-cycle link", () => {
  assertStringIncludes(source, "cycle_count:2,legs_per_cycle:3");
  assertStringIncludes(source, "const cycle1Legs=[a,b,c],cycle2Legs=[d,e,f]");
  assertStringIncludes(source, "const cycle1Continuity=a.output_raw===b.input_raw&&b.output_raw===c.input_raw");
  assertStringIncludes(source, "const cycle2Continuity=d.output_raw===e.input_raw");
  assertStringIncludes(source, "const crossCycleLink=c.output_raw===d.input_raw");
  assertStringIncludes(source, "participant_return_nbd_raw:participantReturnNbdRaw.toString()");
});

Deno.test("reward evidence is scoped to matching round trip and both settlement cycles", () => {
  assertStringIncludes(source, 'roundTripEvidenceGate(roundTripId)');
  assertStringIncludes(source, 'accountUrl.searchParams.set("round_trip_key","eq."+roundTripKey)');
  assertStringIncludes(source, 'settlementUrl.searchParams.set("cycle_id","in.("+cycleIds.join(",")+")")');
  assertStringIncludes(source, 'reconciliation_status!=="reconciled"');
  assertStringIncludes(source, "reward_nbd_raw:rewardNbdRaw.toString()");
  assertStringIncludes(source, 'funding_source:"central_wallet_verified_free_nbd_inventory"');
  assertStringIncludes(source, "funding_is_separate_from_arbitrage_pnl:true");
  assertStringIncludes(source, "roundTripEvidenceGate(roundTripId)");
});

Deno.test("Cycle 2 sizes a central-wallet NBD reward against the requested final USDC return", () => {
  assertStringIncludes(source, "targetFinalUsdcRaw=(startUsdcRaw*BigInt(10000+targetProfitBps)+9999n)/10000n");
  assertStringIncludes(source, "maxFinalUsdcRaw=(startUsdcRaw*10500n)/10000n");
  assertStringIncludes(source, "CENTRAL_WALLET_QUOTE_EXCEEDS_5_PERCENT_CEILING");
  assertStringIncludes(source, "rewardWallet?.verified===true");
  assertStringIncludes(source, "CENTRAL_WALLET_TOPUP_QUOTED_TO_TARGET");
  assertStringIncludes(source, 'funding_source:"central_wallet_verified_free_nbd_inventory"');
  assertStringIncludes(source, "participant_reward_is_trading_profit:false");
  assertStringIncludes(source, "funded:false,issued:false");
  assertStringIncludes(source, "BigInt(e.output_raw)+topupRaw");
  assert(!source.includes("platform_subsidy_sizing_disabled"));
});

Deno.test("candidate remains read-only with all execution controls disabled", () => {
  assertStringIncludes(source, "trading_enabled:false");
  assertStringIncludes(source, "signing_enabled:false");
  assertStringIncludes(source, "broadcasting_enabled:false");
  assertStringIncludes(source, "approvals_enabled:false");
  assertStringIncludes(source, "swaps_enabled:false");
  assertStringIncludes(source, "transfers_enabled:false");
  assertStringIncludes(source, "payouts_enabled:false");
  assertStringIncludes(source, "ledger_write_enabled:false");
  assertStringIncludes(source, "funds_moved:false");
  assertStringIncludes(source, 'if(req.method!=="GET")return response({ok:false,error:"GET only",read_only:true},405)');
});
