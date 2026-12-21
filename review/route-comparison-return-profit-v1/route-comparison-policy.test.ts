/// <reference lib="deno.ns" />
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { assessInternal, assessRelay, calculateReturnReward, compareRoutes } from "./route-comparison-policy.ts";

Deno.test("Relay included fees are not separately deducted; missing gas/sponsorship blocks route", () => {
  const result = assessRelay({
    inputRaw: 1_000_000n, outputRaw: 900_000n, inputDecimals: 6, outputDecimals: 6,
    inputIdentityVerified: true, outputIdentityVerified: true,
    reverseInputRaw: 900_000n, reverseInputMatchesForwardOutput: true,
    quoteFeesIncludedInOutput: true, originGasUsd: 0.01,
    originGasCurrencyVerified: true, sponsorshipSemanticsVerified: false,
  }, 1);
  assertFalse(result.eligible);
  assert(result.blockers.includes("fee_sponsorship_semantics_unverified"));
  assertEquals(result.separatelyPayableCostsUsd, 0.01);
});

Deno.test("internal inventory bridge keeps gross market conversion separate from replenishment costs", () => {
  const result = assessInternal({
    inputAmount: 100, inputPriceUsd: 0.01, outputPriceUsd: 0.00001,
    targetInventoryFree: 2_000_000, targetInventoryVerified: true,
    sourcePriceIndependent: false, targetPriceIndependent: true, pricesFresh: true,
    bridgeCostsVerified: false, bridgeRebalancingCostsUsd: null,
  });
  assertFalse(result.eligible);
  assert(result.blockers.includes("independent_fresh_market_references_missing"));
  assert(result.blockers.includes("bridge_rebalancing_and_settlement_costs_unverified"));
  assert(Math.abs((result.outputAmount ?? 0) - 100_000_000) < 0.001);
  assertEquals(result.separatelyPayableCostsUsd, null);
});

Deno.test("return reward is added in NBD and requires independently verified positive net funding", () => {
  const result = calculateReturnReward({
    principalNbd: 100_000, targetBps: 300, nbdPriceUsd: 0.00001,
    nbdPriceFreshAndIndependent: true, verifiedRealizedNetProfitUsd: 0.5,
    realizedProfitIndependentlyVerified: true,
  });
  assertEquals(result.rewardNbd, 3_000);
  assertEquals(result.participantReturnNbd, 103_000);
  assert(result.funded);
  assertEquals(result.systemNetAfterRewardUsd, 0.47);
});

Deno.test("no projected quote surplus can fund the return reward", () => {
  const result = calculateReturnReward({
    principalNbd: 100_000, targetBps: 500, nbdPriceUsd: 0.00001,
    nbdPriceFreshAndIndependent: true, verifiedRealizedNetProfitUsd: null,
    realizedProfitIndependentlyVerified: false,
  });
  assertFalse(result.funded);
  assert(result.blockers.includes("verified_realized_profit_missing"));
});

Deno.test("route comparison selects the higher verified net value only when both routes qualify", () => {
  const relay = { route: "relay" as const, eligible: true, outputAmount: 95, outputValueUsd: 0.95, separatelyPayableCostsUsd: 0.01, blockers: [] };
  const internal = { route: "internal" as const, eligible: true, outputAmount: 97, outputValueUsd: 0.97, separatelyPayableCostsUsd: 0.02, blockers: [] };
  const result = compareRoutes(relay, internal);
  assertEquals(result.status, "BOTH_ELIGIBLE_COMPARABLE");
  assertEquals(result.preferred, "internal");
  assertEquals(result.relay_net_usd, 0.94);
  assertEquals(result.internal_net_usd, 0.95);
});
