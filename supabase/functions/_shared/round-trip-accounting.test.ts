import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import {
  calculateVerifiedNetPnl,
  reconcileVerifiedCosts,
  verifyTwoSidedSettlement,
} from "./nbd-nbb-evidence-contract.ts";

const forwardSource = { ok: true, found: true, confirmed: true, success: true, raw_amount: "100000000" };
const forwardDestination = { ok: true, found: true, confirmed: true, success: true, raw_amount: "250000000000000000000" };
const returnSource = { ok: true, found: true, confirmed: true, success: true, raw_amount: "250000000000000000000" };
const returnDestination = { ok: true, found: true, confirmed: true, success: true, raw_amount: "103000000" };

const forward = verifyTwoSidedSettlement({
  source: forwardSource,
  destination: forwardDestination,
  expectedInputRaw: 100000000n,
  expectedOutputRaw: 250000000000000000000n,
  sourceTxHash: "solana-forward-source",
  destinationTxHash: "robinhood-forward-destination",
  relayLinked: true,
});
const returning = verifyTwoSidedSettlement({
  source: returnSource,
  destination: returnDestination,
  expectedInputRaw: 250000000000000000000n,
  expectedOutputRaw: 103000000n,
  sourceTxHash: "robinhood-return-source",
  destinationTxHash: "solana-return-destination",
  relayLinked: true,
});

const digest = "b".repeat(64);
const verifiedCosts = [
  { transaction_hash: "solana-forward-source", fee_category: "network_gas", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.10" },
  { transaction_hash: "robinhood-forward-destination", fee_category: "network_gas", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.10" },
  { transaction_hash: "robinhood-return-source", fee_category: "network_gas", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.10" },
  { transaction_hash: "solana-return-destination", fee_category: "network_gas", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.10" },
  { transaction_hash: "robinhood-forward-destination", fee_category: "relay_fee", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.05" },
  { transaction_hash: "solana-return-destination", fee_category: "relay_fee", verification_status: "verified", evidence_digest: digest, fee_value_usd: "0.05" },
];

Deno.test("mocked full round trip: NBD to NBB to NBD links both receipts and calculates net P&L", () => {
  assert(forward.verified);
  assert(returning.verified);
  assertEquals(forwardDestination.raw_amount, returnSource.raw_amount);

  const costs = reconcileVerifiedCosts(verifiedCosts);
  assert(costs.complete);
  assertEquals(costs.totalUsd, 0.5);

  // USD valuations are independently attested inputs; token-unit parity is never assumed.
  const pnl = calculateVerifiedNetPnl({
    initialValueUsd: 100,
    finalValueUsd: 103.5,
    verifiedCostUsd: costs.totalUsd!,
    initialValuationVerified: true,
    finalValuationVerified: true,
    settlementEvidenceVerified: forward.verified && returning.verified,
    verifiedCostsComplete: costs.complete,
    noPlatformSubsidy: true,
    targetReturnBps: 300,
  });
  assert(pnl.verified);
  assertEquals(pnl.netPnlUsd, 3);
  assertEquals(pnl.netReturnBps, 300);
  assert(pnl.targetMet);
});

Deno.test("mocked full round trip: broken NBB handoff blocks the cycle even when each leg receipt exists", () => {
  const brokenReturn = verifyTwoSidedSettlement({
    source: { ...returnSource, raw_amount: "248000000000000000000" },
    destination: returnDestination,
    expectedInputRaw: 250000000000000000000n,
    expectedOutputRaw: 103000000n,
    sourceTxHash: "robinhood-return-source",
    destinationTxHash: "solana-return-destination",
    relayLinked: true,
  });
  assertFalse(brokenReturn.verified);
  assert(brokenReturn.failedChecks.includes("SOURCE_AMOUNT_OUTSIDE_TOLERANCE"));
});

Deno.test("mocked full round trip: duplicate fee evidence is rejected before P&L", () => {
  const costs = reconcileVerifiedCosts([...verifiedCosts, verifiedCosts[0]]);
  assertFalse(costs.complete);
  assertEquals(costs.totalUsd, null);
});

Deno.test("mocked full round trip: subsidy or missing verified valuation blocks profitability", () => {
  const costs = reconcileVerifiedCosts(verifiedCosts);
  const base = {
    initialValueUsd: 100, finalValueUsd: 103.5, verifiedCostUsd: costs.totalUsd!,
    initialValuationVerified: true, finalValuationVerified: true,
    settlementEvidenceVerified: true, verifiedCostsComplete: costs.complete,
    noPlatformSubsidy: true, targetReturnBps: 300,
  };
  assertFalse(calculateVerifiedNetPnl({ ...base, noPlatformSubsidy: false }).verified);
  assertFalse(calculateVerifiedNetPnl({ ...base, finalValuationVerified: false }).verified);
});

Deno.test("NBD entry and exit use actual receipt deltas in round-trip P&L without a second 2 percent deduction", async () => {
  const { ownerMintBalanceDeltas } = await import("./solana-token-deltas.ts");
  const owner = "CentralWallet111";
  const nbd = "NbdMint111";
  const usdc = "UsdcMint111";

  // Entry: the token's embedded fee is already reflected in the 98m NBD actually received.
  const entry = ownerMintBalanceDeltas(
    [{ owner, mint: usdc, uiTokenAmount: { amount: "1000000", decimals: 6 } }],
    [
      { owner, mint: usdc, uiTokenAmount: { amount: "0", decimals: 6 } },
      { owner, mint: nbd, uiTokenAmount: { amount: "98000000", decimals: 6 } },
    ],
    owner,
  );
  assertEquals(entry.deltaByMint.get(nbd), 98000000n);

  // Exit: actual NBD debit and actual net USDC receipt are read from the finalized balances.
  const exit = ownerMintBalanceDeltas(
    [
      { owner, mint: nbd, uiTokenAmount: { amount: "98000000", decimals: 6 } },
      { owner, mint: usdc, uiTokenAmount: { amount: "0", decimals: 6 } },
    ],
    [
      { owner, mint: nbd, uiTokenAmount: { amount: "0", decimals: 6 } },
      { owner, mint: usdc, uiTokenAmount: { amount: "960000", decimals: 6 } },
    ],
    owner,
  );
  assertEquals(exit.deltaByMint.get(nbd), -98000000n);
  assertEquals(exit.deltaByMint.get(usdc), 960000n);

  // Return settlement: NBB is debited and the actual net NBD receipt is 98m raw units.
  const nbb = "NbbToken111";
  const returnSettlement = ownerMintBalanceDeltas(
    [
      { owner, mint: nbb, uiTokenAmount: { amount: "250000000000000000000", decimals: 18 } },
      { owner, mint: nbd, uiTokenAmount: { amount: "0", decimals: 6 } },
    ],
    [
      { owner, mint: nbb, uiTokenAmount: { amount: "0", decimals: 18 } },
      { owner, mint: nbd, uiTokenAmount: { amount: "98000000", decimals: 6 } },
    ],
    owner,
  );
  // Model the values persisted by the settlement reconciler and consumed by the P&L review.
  const persistedRoundTrip = {
    initial_nbd_amount: 100,
    return_nbd_amount: Number(returnSettlement.deltaByMint.get(nbd)!) / 1_000_000,
    final_valuation_snapshot: {
      stage: "final",
      exact_amount_valuation: {
        input_nbd: 98,
        conservative_value_usdc: Number(exit.deltaByMint.get(usdc)!) / 1_000_000,
      },
    },
  };
  assertEquals(persistedRoundTrip.return_nbd_amount, 98);
  assertEquals(persistedRoundTrip.final_valuation_snapshot.exact_amount_valuation.input_nbd, persistedRoundTrip.return_nbd_amount);

  // Realized P&L uses the actual net valuation; there is no second 2% haircut.
  const pnl = calculateVerifiedNetPnl({
    initialValueUsd: 1,
    finalValueUsd: persistedRoundTrip.final_valuation_snapshot.exact_amount_valuation.conservative_value_usdc,
    verifiedCostUsd: 0,
    initialValuationVerified: true,
    finalValuationVerified: true,
    settlementEvidenceVerified: true,
    verifiedCostsComplete: true,
    noPlatformSubsidy: true,
    targetReturnBps: 200,
  });
  assert(pnl.verified);
  assertEquals(pnl.netPnlUsd, -0.04);
  assertFalse(pnl.targetMet);
});
