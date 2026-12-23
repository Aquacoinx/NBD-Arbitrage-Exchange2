import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import {
  calculateVerifiedNetPnl,
  isValidRawFee,
  isZeroSponsorshipComponent,
  reconcileVerifiedCosts,
  verifyTwoSidedSettlement,
} from "./nbd-nbb-evidence-contract.ts";

const digest = "a".repeat(64);
const goodSide = { ok: true, found: true, confirmed: true, success: true, raw_amount: "10000" };
const goodSettlement = {
  source: goodSide,
  destination: goodSide,
  expectedInputRaw: 10000n,
  expectedOutputRaw: 10000n,
  sourceTxHash: "source-hash",
  destinationTxHash: "destination-hash",
  relayLinked: true,
};

Deno.test("two-sided settlement accepts only both successful finalized receipts and linked Relay hashes", () => {
  assert(verifyTwoSidedSettlement(goodSettlement).verified);
  assertFalse(verifyTwoSidedSettlement({ ...goodSettlement, source: { ...goodSide, confirmed: false } }).verified);
  assertFalse(verifyTwoSidedSettlement({ ...goodSettlement, destination: { ...goodSide, success: false } }).verified);
  assertFalse(verifyTwoSidedSettlement({ ...goodSettlement, relayLinked: false }).verified);
  assertFalse(verifyTwoSidedSettlement({ ...goodSettlement, destinationTxHash: "source-hash" }).verified);
});

Deno.test("settlement rejects amount mismatch and missing receipt amount", () => {
  assertFalse(verifyTwoSidedSettlement({ ...goodSettlement, source: { ...goodSide, raw_amount: "9000" } }).verified);
  assertFalse(verifyTwoSidedSettlement({ ...goodSettlement, destination: { ...goodSide, raw_amount: "" } }).verified);
});

Deno.test("settlement tolerance accepts exactly 50 bps and rejects 51 bps on either side", () => {
  const accepted = verifyTwoSidedSettlement({
    ...goodSettlement,
    source: { ...goodSide, raw_amount: "10050" },
    destination: { ...goodSide, raw_amount: "9950" },
  });
  assert(accepted.verified);
  const rejectedSource = verifyTwoSidedSettlement({
    ...goodSettlement,
    source: { ...goodSide, raw_amount: "10051" },
  });
  assertFalse(rejectedSource.verified);
  assert(rejectedSource.failedChecks.includes("SOURCE_AMOUNT_OUTSIDE_TOLERANCE"));
  const rejectedDestination = verifyTwoSidedSettlement({
    ...goodSettlement,
    destination: { ...goodSide, raw_amount: "9949" },
  });
  assertFalse(rejectedDestination.verified);
  assert(rejectedDestination.failedChecks.includes("DESTINATION_AMOUNT_OUTSIDE_TOLERANCE"));
});

Deno.test("cost reconciliation sums verified components and rejects duplicates", () => {
  const costs = [
    { transaction_hash: "0xabc", fee_category: "network_gas", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.02" },
    { transaction_hash: "0xdef", fee_category: "relay_platform", verification_status: "verified", evidence_digest: digest, fee_value_usd: 0.03 },
  ];
  const result = reconcileVerifiedCosts(costs);
  assert(result.complete);
  assertEquals(result.totalUsd, 0.05);
  assertFalse(reconcileVerifiedCosts([...costs, costs[0]]).complete);
  assertFalse(reconcileVerifiedCosts([{ ...costs[0], verification_status: "pending" }]).complete);
  assertFalse(reconcileVerifiedCosts([]).complete);
  assertFalse(reconcileVerifiedCosts([{ ...costs[0], fee_value_usd: null as unknown as number }]).complete);
  assertFalse(reconcileVerifiedCosts([{ ...costs[0], fee_value_usd: "" }]).complete);
});

Deno.test("net P&L requires verified valuations, both settlements, complete costs and no subsidy", () => {
  const input = {
    initialValueUsd: 100,
    finalValueUsd: 104,
    verifiedCostUsd: 0.5,
    initialValuationVerified: true,
    finalValuationVerified: true,
    settlementEvidenceVerified: true,
    verifiedCostsComplete: true,
    noPlatformSubsidy: true,
    targetReturnBps: 300,
  };
  const result = calculateVerifiedNetPnl(input);
  assert(result.verified);
  assertEquals(result.netPnlUsd, 3.5);
  assertEquals(result.netReturnBps, 350);
  assert(result.targetMet);
  assertFalse(calculateVerifiedNetPnl({ ...input, noPlatformSubsidy: false }).verified);
  assertFalse(calculateVerifiedNetPnl({ ...input, verifiedCostsComplete: false }).verified);
  assertFalse(calculateVerifiedNetPnl({ ...input, targetReturnBps: 501 }).verified);
});

Deno.test("net P&L does not call a loss or below-target return profitable", () => {
  const base = {
    initialValueUsd: 100, finalValueUsd: 101, verifiedCostUsd: 1.5,
    initialValuationVerified: true, finalValuationVerified: true,
    settlementEvidenceVerified: true, verifiedCostsComplete: true,
    noPlatformSubsidy: true, targetReturnBps: 200,
  };
  const result = calculateVerifiedNetPnl(base);
  assert(result.verified);
  assertEquals(result.netPnlUsd, -0.5);
  assertFalse(result.targetMet);
});

Deno.test("native receipt fee accepts unsigned integer raw units only", () => {
  assert(isValidRawFee("0"));
  assert(isValidRawFee("123456789"));
  assertFalse(isValidRawFee(""));
  assertFalse(isValidRawFee("-1"));
  assertFalse(isValidRawFee("1.5"));
  assertFalse(isValidRawFee("1e9"));
});

Deno.test("profit target uses exact unrounded net return at both boundaries", () => {
  const base = {
    initialValueUsd: 100, finalValueUsd: 101.996, verifiedCostUsd: 0,
    initialValuationVerified: true, finalValuationVerified: true,
    settlementEvidenceVerified: true, verifiedCostsComplete: true,
    noPlatformSubsidy: true, targetReturnBps: 200,
  };
  const below = calculateVerifiedNetPnl(base);
  assertEquals(below.netReturnBps, 200);
  assertFalse(below.targetMet);
  const aboveUpper = calculateVerifiedNetPnl({
    ...base, finalValueUsd: 105.004, targetReturnBps: 500,
  });
  assertEquals(aboveUpper.netReturnBps, 500);
  assertFalse(aboveUpper.targetMet);
});

Deno.test("Relay sponsorship is accepted only when both sponsored amount and USD value are explicitly zero", () => {
  assert(isZeroSponsorshipComponent({ amount: "0", usd: "0" }));
  assert(isZeroSponsorshipComponent({ amount: 0, usd: 0 }));
  assertFalse(isZeroSponsorshipComponent({ amount: "1", usd: "0.01" }));
  assertFalse(isZeroSponsorshipComponent({ amount: "0", usd: "0.01" }));
  assertFalse(isZeroSponsorshipComponent({ amount: "0", usd: null }));
  assertFalse(isZeroSponsorshipComponent(null));
});
