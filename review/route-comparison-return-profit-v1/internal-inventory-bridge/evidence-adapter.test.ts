import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { adaptPersistedEvidence, assessBothDirectionsFromPersistedEvidence, type PersistedEvidenceInput } from "./evidence-adapter.ts";

const NOW = Date.parse("2026-12-21T18:00:00.000Z");
const actualPersistedEvidence: PersistedEvidenceInput = {
  inventoryRows: [
    {chain:"robinhood",token_symbol:"NBB",token_address:"0xfc786a3d29753aea901020c628e57354a1361690",available_amount:"14653938.677721725644136793",reserved_amount:"0.000000000000000000",wallet_address:"0x7d2fdbd9d99287c866f97fa161469ce828f52dfa",verification_status:"verified",observed_at:"2026-12-21T15:26:17.024Z",block_number:"143423114",token_decimals:18,balance_source:"robinhood_chain_confirmed_rpc"},
    {chain:"solana",token_symbol:"NBD",token_address:"Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",available_amount:"11649668.209510000000000000",reserved_amount:"0.000000000000000000",wallet_address:"6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",verification_status:"verified",observed_at:"2026-12-21T15:26:16.912Z",block_number:"484250107",token_decimals:6,balance_source:"solana_mainnet_confirmed_rpc"},
  ],
  priceRows: [
    {chain_id:792703809,token_address:"Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",token_symbol:"NBD",token_decimals:6,price_usd:"0.000010507822117450",source:"GeckoTerminal NBD Solana pool reference",source_quote_id:"geckoterminal-nbd-2026-12-17",liquidity_usd:"10509.8545",observed_at:"2026-12-17T13:51:03.735Z",expires_at:"2026-12-17T13:56:04.008Z",verification_method:"provider_reference_quote_collector",status:"received",verification_evidence:{source_independent:false,quality_classification:"LOW_VOLUME",eligible_for_cross_check:false}},
    {chain_id:4663,token_address:"0xfc786a3d29753aea901020c628e57354a1361690",token_symbol:"NBB",token_decimals:18,price_usd:"0.000003078165246333",source:"GeckoTerminal NBB/USDG pool reference",source_quote_id:"geckoterminal-nbb-2026-12-17",liquidity_usd:"3212.0257",observed_at:"2026-12-17T13:51:03.735Z",expires_at:"2026-12-17T13:56:04.049Z",verification_method:"provider_reference_quote_collector",status:"received",verification_evidence:{source_independent:false,quality_classification:"NO_RECENT_TRADES",eligible_for_cross_check:false}},
  ],
  reservationEvidence: null,
  replenishmentCosts: [],
};

Deno.test("persisted wallet decimals convert to exact raw units without floating-point loss", () => {
  const s=adaptPersistedEvidence(actualPersistedEvidence,NOW);
  assertEquals(s.nbdInventory.balanceRaw,"11649668209510");
  assertEquals(s.nbbInventory.balanceRaw,"14653938677721725644136793");
  assertEquals(s.nbbInventory.reservedRaw,"0");
  assertFalse(s.nbdInventory.independentlyVerified);
  assertFalse(s.nbbInventory.independentlyVerified);
});

Deno.test("actual persisted snapshot blocks NBD to NBB on stale balances, expired non-independent prices and missing costs", () => {
  const result=assessBothDirectionsFromPersistedEvidence(actualPersistedEvidence,{nbd:"1000000",nbb:"1000000000000000000"},NOW);
  assertFalse(result.nbd_to_nbb.eligible);
  assert(result.nbd_to_nbb.blockers.includes("source_inventory_evidence_unverified_or_stale"));
  assert(result.nbd_to_nbb.blockers.includes("nbd_independent_fresh_usd_price_missing"));
  assert(result.nbd_to_nbb.blockers.includes("nbb_independent_fresh_usd_price_missing"));
  assert(result.nbd_to_nbb.blockers.includes("bridge_network_gas_cost_unverified"));
  assertEquals(result.nbd_to_nbb.output.amountRaw,null);
});

Deno.test("actual persisted snapshot blocks NBB to NBD using the same strict evidence rules", () => {
  const result=assessBothDirectionsFromPersistedEvidence(actualPersistedEvidence,{nbd:"1000000",nbb:"1000000000000000000"},NOW);
  assertFalse(result.nbb_to_nbd.eligible);
  assert(result.nbb_to_nbd.blockers.includes("source_inventory_evidence_unverified_or_stale"));
  assert(result.nbb_to_nbd.blockers.includes("nbb_independent_fresh_usd_price_missing"));
  assert(result.nbb_to_nbd.blockers.includes("nbd_independent_fresh_usd_price_missing"));
  assertEquals(result.nbb_to_nbd.output.amountRaw,null);
});

Deno.test("price records marked received or source_independent false never become verified", () => {
  const s=adaptPersistedEvidence(actualPersistedEvidence,NOW);
  assertFalse(s.nbdPrice.independentlyVerified);
  assertFalse(s.nbbPrice.independentlyVerified);
});

Deno.test("adapter reports no side effects and does not invoke production sources", () => {
  const result=assessBothDirectionsFromPersistedEvidence(actualPersistedEvidence,{nbd:"1000000",nbb:"1000000000000000000"},NOW);
  assertEquals(result.side_effects,{database_read:false,database_write:false,network_call:false,reservation:false,transaction:false,funds_moved:false});
});

Deno.test("fresh reservation evidence is required before persisted balances count as free inventory", () => {
  const fresh:PersistedEvidenceInput=structuredClone(actualPersistedEvidence);
  fresh.inventoryRows=fresh.inventoryRows.map(row=>({...row,observed_at:new Date(NOW).toISOString()}));
  fresh.reservationEvidence={
    nbdReservedRaw:"0",
    nbbReservedRaw:"0",
    observedAt:new Date(NOW).toISOString(),
    evidenceId:"verified-reservation-snapshot",
    independentlyVerified:true,
  };
  const s=adaptPersistedEvidence(fresh,NOW);
  assert(s.nbdInventory.independentlyVerified);
  assert(s.nbbInventory.independentlyVerified);
  assertFalse(s.nbdPrice.independentlyVerified);
  assertFalse(s.nbbPrice.independentlyVerified);
});

Deno.test("reservation snapshot must match persisted reserved amounts exactly", () => {
  const mismatch:PersistedEvidenceInput=structuredClone(actualPersistedEvidence);
  mismatch.reservationEvidence={
    nbdReservedRaw:"1",
    nbbReservedRaw:"0",
    observedAt:new Date(NOW).toISOString(),
    evidenceId:"mismatched-reservation-snapshot",
    independentlyVerified:true,
  };
  const s=adaptPersistedEvidence(mismatch,NOW);
  assertFalse(s.nbdInventory.independentlyVerified);
  assertFalse(s.nbbInventory.independentlyVerified);
});
