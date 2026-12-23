export type ReceiptRecordingDependencies = {
  dbLeg: (cycleId: string, legId: string) => Promise<any>;
  dbSelect: (path: string) => Promise<any[]>;
  dbInsert: (path: string, init: RequestInit) => Promise<any>;
  solanaReceipt: (hash: string, leg: any) => Promise<any>;
  robinhoodReceipt: (hash: string, leg: any) => Promise<any>;
  now: () => Date;
};

const isValidRawFee = (value: string) => /^\\d+$/.test(value) && BigInt(value) >= 0n;

export async function recordReceiptFeeWithDependencies(
  cycleId: string, legId: string, hash: string, chainChoice: string,
  deps: ReceiptRecordingDependencies,
) {
  const leg = await deps.dbLeg(cycleId, legId);
  if (!leg) throw new Error("CYCLE_LEG_NOT_FOUND");
  const isSource = String(leg.source_tx_hash ?? leg.tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  const isDestination = String(leg.destination_tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  if (!isSource && !isDestination) throw new Error("TX_HASH_NOT_LINKED_TO_THIS_LEG");
  const chain = String(chainChoice || (isSource ? leg.from_chain : leg.to_chain)).toLowerCase();
  const expectedSideChain = String(isSource ? leg.from_chain : leg.to_chain).toLowerCase();
  const aliases: Record<string,string[]> = {
    solana: ["solana","sol"], sol: ["solana","sol"],
    robinhood: ["robinhood","robinhood_chain","rh","4663"],
    robinhood_chain: ["robinhood","robinhood_chain","rh","4663"],
    rh: ["robinhood","robinhood_chain","rh","4663"], "4663": ["robinhood","robinhood_chain","rh","4663"],
  };
  if (!(aliases[expectedSideChain] ?? [expectedSideChain]).includes(chain)) {
    throw new Error("TX_HASH_CHAIN_DOES_NOT_MATCH_RECORDED_LEG_SIDE");
  }

  let feeRaw = "", feeAsset = "", blockRef = "", evidenceSource = "", receiptEvidence: any;
  if (chain === "solana" || chain === "sol") {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(hash)) throw new Error("INVALID_SOLANA_SIGNATURE");
    receiptEvidence = await deps.solanaReceipt(hash, leg);
    if (!receiptEvidence?.found || !receiptEvidence.finalized || receiptEvidence.transaction_success !== true) {
      throw new Error("SOLANA_FINALIZED_SUCCESS_RECEIPT_REQUIRED");
    }
    feeRaw = String(receiptEvidence.network_fee_lamports);
    feeAsset = "SOL"; blockRef = String(receiptEvidence.slot); evidenceSource = "solana_rpc_transaction_meta";
  } else if (["robinhood","robinhood_chain","rh","4663"].includes(chain)) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("INVALID_EVM_TRANSACTION_HASH");
    receiptEvidence = await deps.robinhoodReceipt(hash, leg);
    if (!receiptEvidence?.found || !receiptEvidence.finalized || receiptEvidence.transaction_success !== true) {
      throw new Error("ROBINHOOD_CONFIRMED_SUCCESS_RECEIPT_REQUIRED");
    }
    if (receiptEvidence.gas_used == null || receiptEvidence.effective_gas_price_wei == null) {
      throw new Error("ROBINHOOD_GAS_FIELDS_MISSING");
    }
    const gas = BigInt(receiptEvidence.gas_used);
    const price = BigInt(receiptEvidence.effective_gas_price_wei);
    feeRaw = (gas * price).toString(); feeAsset = "ETH";
    blockRef = String(receiptEvidence.block_number); evidenceSource = "robinhood_receipt_and_logs";
  } else throw new Error("UNSUPPORTED_RECEIPT_CHAIN");
  if (!isValidRawFee(feeRaw)) throw new Error("INVALID_RECEIPT_NATIVE_FEE");

  const evidencePayload = { chain, tx_hash: hash.toLowerCase(), block_reference: blockRef, fee_raw: feeRaw, fee_asset: feeAsset, receipt_evidence: receiptEvidence };
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(evidencePayload)))))
    .map(x => x.toString(16).padStart(2,"0")).join("");
  const query = new URLSearchParams({
    select: "id,evidence_digest,verification_status", leg_id: "eq." + legId,
    transaction_hash: "eq." + hash, fee_category: "eq.other_execution_fee", limit: "2",
  });
  const prior = await deps.dbSelect("cycle_leg_fee_evidence?" + query.toString());
  if (prior?.length > 1) throw new Error("DUPLICATE_RECEIPT_FEE_EVIDENCE_ROWS");
  if (prior?.length === 1) {
    if (prior[0].evidence_digest !== digest) throw new Error("EXISTING_EVIDENCE_DIGEST_MISMATCH");
    return { fee_record_id: prior[0].id, idempotent: true, verification_status: prior[0].verification_status, native_fee_raw: feeRaw, native_fee_asset: feeAsset, usd_value: null, usd_valuation_status: "PENDING" };
  }
  const row = {
    cycle_id: cycleId, leg_id: legId, fee_category: "other_execution_fee", fee_asset: feeAsset,
    fee_amount: feeRaw, fee_value_usd: 0, transaction_hash: hash,
    evidence_source: evidenceSource, evidence_reference: chain + ":" + hash.toLowerCase() + "@" + blockRef,
    evidence_digest: digest, valuation_source: "PENDING_INDEPENDENT_NATIVE_ASSET_USD_VALUATION",
    verification_status: "pending", verification_method: "FINALIZED_CHAIN_RECEIPT_NATIVE_GAS_FEE_ONLY",
    verified_at: null, observed_at: deps.now().toISOString(),
  };
  const inserted = await deps.dbInsert("cycle_leg_fee_evidence", {
    method: "POST", headers: { prefer: "return=representation" }, body: JSON.stringify(row),
  });
  const saved = Array.isArray(inserted) ? inserted[0] : inserted;
  if (!saved?.id) throw new Error("RECEIPT_FEE_INSERT_NOT_CONFIRMED");
  return { fee_record_id: saved.id, idempotent: false, verification_status: "pending", native_fee_raw: feeRaw, native_fee_asset: feeAsset, usd_value: null, usd_valuation_status: "PENDING" };
}
