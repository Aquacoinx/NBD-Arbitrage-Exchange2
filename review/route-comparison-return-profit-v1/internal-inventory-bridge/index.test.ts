import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { assessInventoryBridge, compareInternalWithRelay, ASSETS, type BridgeSnapshot } from "./index.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const fresh = new Date(NOW - 10_000).toISOString();
const snapshot = (): BridgeSnapshot => ({
  nbdInventory: {asset:"NBD",chainId:ASSETS.NBD.chainId,tokenAddress:ASSETS.NBD.address,decimals:6,balanceRaw:"100000000000",reservedRaw:"1000000",observedAt:fresh,evidenceId:"solana-balance-proof",independentlyVerified:true},
  nbbInventory: {asset:"NBB",chainId:ASSETS.NBB.chainId,tokenAddress:ASSETS.NBB.address,decimals:18,balanceRaw:"100000000000000000000000",reservedRaw:"1000000000000000000",observedAt:fresh,evidenceId:"robinhood-balance-proof",independentlyVerified:true},
  nbdPrice: {asset:"NBD",priceUsd:0.00001,source:"independent-market-a",observationId:"nbd-price-1",observedAt:fresh,independentlyVerified:true},
  nbbPrice: {asset:"NBB",priceUsd:0.000004,source:"independent-market-b",observationId:"nbb-price-1",observedAt:fresh,independentlyVerified:true},
  replenishmentCosts: [
    {kind:"network_gas",amountUsd:0.01,evidenceId:"gas-proof",independentlyVerified:true},
    {kind:"replenishment_route",amountUsd:0.02,evidenceId:"route-proof",independentlyVerified:true},
    {kind:"slippage",amountUsd:0.005,evidenceId:"slippage-proof",independentlyVerified:true},
    {kind:"settlement",amountUsd:0.003,evidenceId:"settlement-proof",independentlyVerified:true},
  ],
});

Deno.test("both directions value tokens independently and use free inventory after reservations", () => {
  const s = snapshot();
  const forward = assessInventoryBridge("NBD_TO_NBB","1000000",s,NOW);
  const reverse = assessInventoryBridge("NBB_TO_NBD","1000000000000000000",s,NOW);
  assert(forward.eligible);
  assert(reverse.eligible);
  assertEquals(forward.output.amountRaw,"2500000000000000000");
  assertEquals(reverse.output.amountRaw,"400000");
  assertEquals(forward.inventory.sourceFreeRaw,"99999000000");
  assertEquals(forward.replenishment.totalUsd,0.038);
  assertEquals(forward.execution.funds_moved,false);
});

Deno.test("unverified, stale or mismatched inventory blocks the bridge", () => {
  const s = snapshot();
  s.nbbInventory.independentlyVerified = false;
  const result = assessInventoryBridge("NBD_TO_NBB","1000000",s,NOW);
  assertFalse(result.eligible);
  assert(result.blockers.includes("target_inventory_evidence_unverified_or_stale"));
});

Deno.test("missing any independently evidenced replenishment component blocks all-in eligibility", () => {
  const s = snapshot();
  s.replenishmentCosts = s.replenishmentCosts.filter(c => c.kind !== "settlement");
  const result = assessInventoryBridge("NBD_TO_NBB","1000000",s,NOW);
  assertFalse(result.eligible);
  assert(result.blockers.includes("bridge_settlement_cost_unverified"));
  assertEquals(result.replenishment.totalUsd,null);
});

Deno.test("insufficient source or target free inventory blocks quote", () => {
  const s = snapshot();
  s.nbdInventory.reservedRaw = s.nbdInventory.balanceRaw;
  const result = assessInventoryBridge("NBD_TO_NBB","1000000",s,NOW);
  assertFalse(result.eligible);
  assert(result.blockers.includes("insufficient_verified_free_source_inventory"));
});

Deno.test("Relay remains a comparator and never triggers automatic route selection", () => {
  const internal = assessInventoryBridge("NBD_TO_NBB","1000000",snapshot(),NOW);
  const comparison = compareInternalWithRelay(internal,{quoteVerified:true,sameDirection:true,sameUsdNotional:true,netOutputValueUsd:0.9,costsVerified:true});
  assertEquals(comparison.status,"COMPARABLE_DIAGNOSTICS_ONLY");
  assertEquals(comparison.preferred_route,null);
  assertFalse(comparison.automatic_route_switch);
});

Deno.test("2 percent Jupiter and 4 percent Pons assumptions are not bridge fees", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assert(!source.includes("0.02"));
  assert(!source.includes("0.04"));
});
