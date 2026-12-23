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

export function hasNoPlatformSubsidy(flag: unknown, amount: unknown): boolean {
  if (flag !== true || amount === null || amount === undefined || String(amount).trim() === "") return false;
  const value = Number(amount);
  return Number.isFinite(value) && value === 0;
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
