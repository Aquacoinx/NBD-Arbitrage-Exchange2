import { assertEquals, assertFalse, assertTrue } from "jsr:@std/assert@1";
import { assessInternal, assessRelay, calculateReturnReward } from "./route-comparison-policy.ts";

Deno.test("Relay included fees are not separately deducted; missing gas/sponsorship blocks route", () => {
  const result = assessRelay({
    inputRaw: 1_000_000n, outputRaw: 900_000n, inputDecimals: 6, outputDecimals: 6,
    inputIdentityVerified: true, outputIdentityVerified: true,
    reverseInputRaw: 900_000n, reverseInputMatchesForwardOutput: true,
    quoteFeesIncludedInOutput: true, originGasUsd: 0.01,
    originGasCurrencyVerified: true, sponsorshipSemanticsVerified: false,
  }, 1);
  assertFalse(result.eligible);
  assertTrue(result.blockers.includes("fee_sponsorship_semantics_unverified"));
  assertEquals(result.separatelyPayableCostsUsd, 0.01);
});

Deno.test("internal route rejects assumed fees and stale/non-independent prices", () => {
  const result = assessInternal({
    inputAmount: 100, inputPriceUsd: 0.01, outputPriceUsd: 0.00001,
    targetInventoryFree: 2_000_000, targetInventoryVerified: true,
    sourcePriceIndependent: false, targetPriceIndependent: true, pricesFresh: true,
    actualChargesVerified: false, actualChargePercent: null,
  });
  assertFalse(result.eligible);
  assertTrue(result.blockers.includes("independent_fresh_market_references_missing"));
  assertTrue(result.blockers.includes("actual_transfer_and_settlement_charges_unverified"));
});

Deno.test("return reward is added in NBD and requires independently verified positive net funding", () => {
  const result = calculateReturnReward({
    principalNbd: 100_000, targetBps: 300, nbdPriceUsd: 0.00001,
    nbdPriceFreshAndIndependent: true, verifiedRealizedNetProfitUsd: 0.5,
    realizedProfitIndependentlyVerified: true,
  });
  assertEquals(result.rewardNbd, 3_000);
  assertEquals(result.participantReturnNbd, 103_000);
  assertTrue(result.funded);
  assertEquals(result.systemNetAfterRewardUsd, 0.47);
});

Deno.test("no projected quote surplus can fund the return reward", () => {
  const result = calculateReturnReward({
    principalNbd: 100_000, targetBps: 500, nbdPriceUsd: 0.00001,
    nbdPriceFreshAndIndependent: true, verifiedRealizedNetProfitUsd: null,
    realizedProfitIndependentlyVerified: false,
  });
  assertFalse(result.funded);
  assertTrue(result.blockers.includes("verified_realized_profit_missing"));
});
