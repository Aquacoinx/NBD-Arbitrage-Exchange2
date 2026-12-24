export function isValidRawFee(value: string): boolean { return /^\d+$/.test(value); }

export function isZeroSponsorshipComponent(component: unknown): boolean {
  if (!component || typeof component !== "object") return false;
  const value = component as Record<string, unknown>;
  if (value.amount === null || value.amount === undefined || value.usd === null || value.usd === undefined ||
      String(value.amount).trim() === "" || String(value.usd).trim() === "") return false;
  const amount = Number(value.amount);
  const usd = Number(value.usd);
  return Number.isFinite(amount) && Number.isFinite(usd) && amount === 0 && usd === 0;
}


export interface SettlementSideEvidence {
  ok: boolean;
  found?: boolean;
  confirmed?: boolean;
  success?: boolean;
  raw_amount?: string;
}
export function verifyTwoSidedSettlement(input: {
  source: SettlementSideEvidence;
  destination: SettlementSideEvidence;
  expectedInputRaw: bigint;
  expectedOutputRaw: bigint;
  sourceTxHash: string;
  destinationTxHash: string;
  relayLinked: boolean;
  toleranceBps?: number;
}): { verified: boolean; failedChecks: string[] } {
  const failedChecks: string[] = [];
  const validSide = (side: SettlementSideEvidence): side is SettlementSideEvidence & { raw_amount: string } => {
    if (typeof side.raw_amount !== "string") return false;
    return side.ok === true && side.found === true && side.confirmed === true &&
      side.success === true && /^\d+$/.test(side.raw_amount) && BigInt(side.raw_amount) > 0n;
  };
  if (!validSide(input.source)) failedChecks.push("SOURCE_RECEIPT_NOT_FINALIZED_SUCCESSFUL");
  if (!validSide(input.destination)) failedChecks.push("DESTINATION_RECEIPT_NOT_FINALIZED_SUCCESSFUL");
  if (!input.sourceTxHash || !input.destinationTxHash ||
      input.sourceTxHash.toLowerCase() === input.destinationTxHash.toLowerCase()) {
    failedChecks.push("DISTINCT_SOURCE_AND_DESTINATION_TX_HASHES_REQUIRED");
  }
  const tolerance = input.toleranceBps ?? 50;
  const within = (actual: bigint, expected: bigint) =>
    expected > 0n && tolerance >= 0 &&
    (actual >= expected ? actual - expected : expected - actual) * 10000n <= expected * BigInt(tolerance);
  if (validSide(input.source) && !within(BigInt(input.source.raw_amount), input.expectedInputRaw)) {
    failedChecks.push("SOURCE_AMOUNT_OUTSIDE_TOLERANCE");
  }
  if (validSide(input.destination) && !within(BigInt(input.destination.raw_amount), input.expectedOutputRaw)) {
    failedChecks.push("DESTINATION_AMOUNT_OUTSIDE_TOLERANCE");
  }
  if (input.relayLinked !== true) failedChecks.push("RELAY_REQUEST_AND_BOTH_HASHES_NOT_LINKED");
  return { verified: failedChecks.length === 0, failedChecks };
}

export interface VerifiedCostEvidence {
  transaction_hash: string;
  fee_category: string;
  verification_status: string;
  evidence_digest: string;
  fee_value_usd: number | string;
}
export function reconcileVerifiedCosts(records: VerifiedCostEvidence[]): {
  complete: boolean; totalUsd: number | null; failedChecks: string[];
} {
  const failedChecks: string[] = [];
  if (!Array.isArray(records) || records.length === 0) {
    return { complete: false, totalUsd: null, failedChecks: ["NO_COST_EVIDENCE_RECORDS"] };
  }
  const seen = new Set<string>();
  let total = 0;
  for (const record of records) {
    const hash = String(record.transaction_hash ?? "").toLowerCase();
    const category = String(record.fee_category ?? "").toLowerCase();
    const key = hash + "|" + category;
    if (!hash || !category) failedChecks.push("COST_RECORD_TRANSACTION_AND_CATEGORY_REQUIRED");
    if (seen.has(key)) failedChecks.push("DUPLICATE_COST_COMPONENT_WOULD_DOUBLE_COUNT");
    seen.add(key);
    if (record.verification_status !== "verified") failedChecks.push("UNVERIFIED_COST_COMPONENT");
    if (!/^[0-9a-f]{64}$/i.test(String(record.evidence_digest ?? ""))) {
      failedChecks.push("COST_EVIDENCE_DIGEST_REQUIRED");
    }
    const feeValueMissing = record.fee_value_usd === null || record.fee_value_usd === undefined || (typeof record.fee_value_usd === "string" && record.fee_value_usd.trim() === "");
    const value = Number(record.fee_value_usd);
    if (feeValueMissing || !Number.isFinite(value) || value < 0) failedChecks.push("INVALID_COST_USD_VALUE");
    else total += value;
  }
  return {
    complete: failedChecks.length === 0,
    totalUsd: failedChecks.length === 0 ? Number(total.toFixed(10)) : null,
    failedChecks: [...new Set(failedChecks)],
  };
}

export function calculateVerifiedNetPnl(input: {
  initialValueUsd: number;
  finalValueUsd: number;
  verifiedCostUsd: number;
  initialValuationVerified: boolean;
  finalValuationVerified: boolean;
  settlementEvidenceVerified: boolean;
  verifiedCostsComplete: boolean;
  noPlatformSubsidy: boolean;
  targetReturnBps: number;
}): { verified: boolean; netPnlUsd: number | null; netReturnBps: number | null; targetMet: boolean; failedChecks: string[] } {
  const failedChecks: string[] = [];
  if (!input.initialValuationVerified) failedChecks.push("INITIAL_VALUATION_NOT_VERIFIED");
  if (!input.finalValuationVerified) failedChecks.push("FINAL_VALUATION_NOT_VERIFIED");
  if (!input.settlementEvidenceVerified) failedChecks.push("BOTH_SETTLEMENTS_NOT_VERIFIED");
  if (!input.verifiedCostsComplete) failedChecks.push("ALL_COSTS_NOT_VERIFIED");
  if (!input.noPlatformSubsidy) failedChecks.push("PLATFORM_SUBSIDY_NOT_ALLOWED");
  if (!Number.isFinite(input.initialValueUsd) || input.initialValueUsd <= 0) failedChecks.push("INVALID_INITIAL_VALUE");
  if (!Number.isFinite(input.finalValueUsd) || input.finalValueUsd <= 0) failedChecks.push("INVALID_FINAL_VALUE");
  if (!Number.isFinite(input.verifiedCostUsd) || input.verifiedCostUsd < 0) failedChecks.push("INVALID_VERIFIED_COSTS");
  if (!Number.isInteger(input.targetReturnBps) || input.targetReturnBps < 200 || input.targetReturnBps > 500) {
    failedChecks.push("TARGET_OUTSIDE_2_TO_5_PERCENT");
  }
  if (failedChecks.length) return { verified: false, netPnlUsd: null, netReturnBps: null, targetMet: false, failedChecks };
  const netPnlUsd = Number((input.finalValueUsd - input.initialValueUsd - input.verifiedCostUsd).toFixed(10));
  const exactNetReturnBps = netPnlUsd / input.initialValueUsd * 10000;
  const netReturnBps = Math.round(exactNetReturnBps);
  const targetMet = exactNetReturnBps >= 200 && exactNetReturnBps <= 500 && exactNetReturnBps >= input.targetReturnBps;
  return { verified: true, netPnlUsd, netReturnBps, targetMet, failedChecks: [] };
}


export interface CycleLedgerRecord {
  id: string;
  cycle_type: "cycle_1_usdc_to_usdg" | "cycle_2_usdg_to_usdc";
  status: string;
  start_asset: string;
  end_asset: string | null;
  start_amount: number | string;
  end_amount: number | string | null;
}
export interface CycleLedgerLeg {
  cycle_id: string;
  leg_number: number;
  from_asset: string;
  to_asset: string;
  input_amount: number | string;
  output_amount: number | string | null;
  status: string;
  tx_hash?: string | null;
  source_tx_hash?: string | null;
  destination_tx_hash?: string | null;
}
export interface NbdNbbSettlementLink {
  forward_source_tx_hash: string;
  forward_destination_tx_hash: string;
  forward_nbb_amount: number | string;
  return_source_tx_hash: string;
  return_destination_tx_hash: string;
  return_nbd_amount: number | string;
  settlement_evidence_verified: boolean;
}
export function verifySixLegRoundTripLinkage(input: {
  cycle1: CycleLedgerRecord;
  cycle2: CycleLedgerRecord;
  cycle1Legs: CycleLedgerLeg[];
  cycle2Legs: CycleLedgerLeg[];
  roundTrip: { cycle_1_id: string; cycle_2_id: string; usdg_link_amount: number | string };
  settlement: NbdNbbSettlementLink;
  toleranceBps?: number;
}): { verified: boolean; failedChecks: string[] } {
  const failed = new Set<string>();
  const tolerance = input.toleranceBps ?? 50;
  const amount = (v: number | string | null | undefined) => {
    if (v === null || v === undefined || String(v).trim() === "") return NaN;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : NaN;
  };
  const close = (a: number, b: number) =>
    Number.isFinite(a) && Number.isFinite(b) && tolerance >= 0 &&
    Math.abs(a - b) * 10000 <= Math.max(a, b) * tolerance;
  const expected1 = [["USDC", "NBD"], ["NBD", "NBB"], ["NBB", "USDG"]];
  const expected2 = [["USDG", "NBB"], ["NBB", "NBD"], ["NBD", "USDC"]];
  const checkCycle = (cycle: CycleLedgerRecord, legs: CycleLedgerLeg[], type: CycleLedgerRecord["cycle_type"], expected: string[][], label: string) => {
    if (cycle.cycle_type !== type || cycle.status !== "settled") failed.add(label + "_CYCLE_NOT_SETTLED_OR_WRONG_TYPE");
    if (legs.length !== 3 || legs.some((x, i) => x.leg_number !== i + 1 || x.cycle_id !== cycle.id)) failed.add(label + "_MUST_HAVE_EXACTLY_THREE_ORDERED_LINKED_LEGS");
    for (let i = 0; i < 3; i++) {
      const leg = legs.find(x => x.leg_number === i + 1);
      if (!leg) continue;
      if (leg.status !== "confirmed") failed.add(label + "_LEG_" + (i + 1) + "_NOT_CONFIRMED");
      if (leg.from_asset !== expected[i][0] || leg.to_asset !== expected[i][1]) failed.add(label + "_LEG_" + (i + 1) + "_ASSET_ROUTE_MISMATCH");
      if (!Number.isFinite(amount(leg.input_amount)) || !Number.isFinite(amount(leg.output_amount))) failed.add(label + "_LEG_" + (i + 1) + "_AMOUNT_MISSING");
      if (i > 0) {
        const previous = legs.find(x => x.leg_number === i);
        if (previous && !close(amount(previous.output_amount), amount(leg.input_amount))) failed.add(label + "_LEG_AMOUNT_CONTINUITY_BROKEN");
      }
      if (!leg.tx_hash && !(leg.source_tx_hash && leg.destination_tx_hash)) failed.add(label + "_LEG_" + (i + 1) + "_RECEIPT_HASHES_MISSING");
    }
    if (cycle.start_asset !== expected[0][0] || cycle.end_asset !== expected[2][1]) failed.add(label + "_CYCLE_BOUNDARY_ASSET_MISMATCH");
    if (!close(amount(cycle.start_amount), amount(legs.find(x => x.leg_number === 1)?.input_amount))) failed.add(label + "_START_AMOUNT_MISMATCH");
    if (!close(amount(cycle.end_amount), amount(legs.find(x => x.leg_number === 3)?.output_amount))) failed.add(label + "_END_AMOUNT_MISMATCH");
  };
  checkCycle(input.cycle1, input.cycle1Legs, "cycle_1_usdc_to_usdg", expected1, "CYCLE_1");
  checkCycle(input.cycle2, input.cycle2Legs, "cycle_2_usdg_to_usdc", expected2, "CYCLE_2");
  if (input.roundTrip.cycle_1_id !== input.cycle1.id || input.roundTrip.cycle_2_id !== input.cycle2.id) failed.add("ROUND_TRIP_CYCLE_FOREIGN_KEYS_MISMATCH");
  const usdOut = amount(input.cycle1Legs.find(x => x.leg_number === 3)?.output_amount);
  const usdIn = amount(input.cycle2Legs.find(x => x.leg_number === 1)?.input_amount);
  const handoff = amount(input.roundTrip.usdg_link_amount);
  if (!close(usdOut, usdIn) || !close(usdOut, handoff)) failed.add("USDG_HANDOFF_AMOUNT_CONTINUITY_BROKEN");
  const fwd = input.cycle1Legs.find(x => x.leg_number === 2);
  const ret = input.cycle2Legs.find(x => x.leg_number === 2);
  const sameHash = (a: string, b: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  if (input.settlement.settlement_evidence_verified !== true) failed.add("NBD_NBB_SETTLEMENT_EVIDENCE_NOT_VERIFIED");
  if (!fwd || !sameHash(String(fwd.source_tx_hash ?? ""), input.settlement.forward_source_tx_hash) ||
      !sameHash(String(fwd.destination_tx_hash ?? ""), input.settlement.forward_destination_tx_hash)) failed.add("FORWARD_NBD_NBB_RECEIPTS_NOT_LINKED_TO_CYCLE_1_LEG_2");
  if (!ret || !sameHash(String(ret.source_tx_hash ?? ""), input.settlement.return_source_tx_hash) ||
      !sameHash(String(ret.destination_tx_hash ?? ""), input.settlement.return_destination_tx_hash)) failed.add("RETURN_NBD_NBB_RECEIPTS_NOT_LINKED_TO_CYCLE_2_LEG_2");
  if (fwd && !close(amount(fwd.output_amount), amount(input.settlement.forward_nbb_amount))) failed.add("FORWARD_NBB_AMOUNT_DOES_NOT_MATCH_SETTLEMENT");
  if (ret && !close(amount(ret.output_amount), amount(input.settlement.return_nbd_amount))) failed.add("RETURN_NBD_AMOUNT_DOES_NOT_MATCH_SETTLEMENT");
  return { verified: failed.size === 0, failedChecks: [...failed] };
}
