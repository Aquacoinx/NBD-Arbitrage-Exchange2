export type ReceiptFeeDependencies = {
  dbSelect: (path: string) => Promise<any[]>;
  dbLeg: (cycleId: string, legId: string) => Promise<any>;
  rpc: (url: string, method: string, params: unknown[]) => Promise<any>;
  historicalCandles: (asset: "SOL" | "ETH", minute: number) => Promise<unknown>;
  dbUpdate: (path: string, init: RequestInit) => Promise<any>;
  now: () => Date;
};

const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";

export async function valueHistoricalGasFeeWithDependencies(
  cycleId: string,
  legId: string,
  hash: string,
  deps: ReceiptFeeDependencies,
) {
  const q = new URLSearchParams({
    select: "id,cycle_id,leg_id,fee_asset,fee_amount,fee_value_usd,transaction_hash,evidence_digest,verification_status,evidence_source,verification_method,valuation_source",
    cycle_id: "eq." + cycleId, leg_id: "eq." + legId, transaction_hash: "eq." + hash,
    fee_category: "eq.other_execution_fee", limit: "1",
  });
  const rows = await deps.dbSelect("cycle_leg_fee_evidence?" + q.toString());
  if (Array.isArray(rows) && rows.length > 1) throw new Error("DUPLICATE_RECEIPT_FEE_EVIDENCE_ROWS");
  const row = rows?.[0];
  if (!row) throw new Error("PENDING_RECEIPT_FEE_EVIDENCE_NOT_FOUND");
  if (String(row.verification_status).toLowerCase() === "verified") {
    return { fee_record_id: row.id, already_verified: true, fee_asset: row.fee_asset, fee_amount: row.fee_amount, fee_value_usd: row.fee_value_usd, valuation_source: row.valuation_source };
  }
  if (String(row.verification_status).toLowerCase() !== "pending") throw new Error("FEE_EVIDENCE_NOT_PENDING");
  const leg = await deps.dbLeg(cycleId, legId);
  if (!leg) throw new Error("CYCLE_LEG_NOT_FOUND");
  const isSource = String(leg.source_tx_hash ?? leg.tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  const isDestination = String(leg.destination_tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  if (!isSource && !isDestination) throw new Error("TX_HASH_NOT_LINKED_TO_THIS_LEG");
  const chain = String(isSource ? leg.from_chain : leg.to_chain).toLowerCase();
  let nativeAsset: "SOL" | "ETH", rawFee = "", timestamp = 0, blockRef = "";
  if (chain === "solana" || chain === "sol") {
    const sig = await deps.rpc(SOLANA_RPC, "getTransaction", [hash, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 }]);
    if (!sig?.meta || sig.meta.err !== null || !Number.isFinite(Number(sig.blockTime))) {
      throw new Error("SOLANA_FINALIZED_SUCCESS_RECEIPT_WITH_BLOCK_TIME_REQUIRED");
    }
    nativeAsset = "SOL"; rawFee = String(sig.meta.fee); timestamp = Number(sig.blockTime); blockRef = String(sig.slot);
  } else if (chain === "robinhood" || chain === "robinhood_chain" || chain === "rh" || chain === "4663") {
    const [chainId, receipt] = await Promise.all([
      deps.rpc(RH_RPC, "eth_chainId", []), deps.rpc(RH_RPC, "eth_getTransactionReceipt", [hash]),
    ]);
    if (String(chainId).toLowerCase() !== "0x1237") throw new Error("WRONG_ROBINHOOD_CHAIN");
    if (!receipt || String(receipt.status).toLowerCase() !== "0x1" || !receipt.blockNumber) {
      throw new Error("ROBINHOOD_SUCCESS_RECEIPT_REQUIRED");
    }
    const [block, latestHex] = await Promise.all([
      deps.rpc(RH_RPC, "eth_getBlockByNumber", [receipt.blockNumber, false]),
      deps.rpc(RH_RPC, "eth_blockNumber", []),
    ]);
    if (!block?.timestamp || BigInt(latestHex) - BigInt(receipt.blockNumber) + 1n < 12n) {
      throw new Error("ROBINHOOD_BLOCK_TIMESTAMP_OR_12_CONFIRMATIONS_REQUIRED");
    }
    if (!receipt.gasUsed || !receipt.effectiveGasPrice) throw new Error("ROBINHOOD_GAS_FIELDS_MISSING");
    nativeAsset = "ETH";
    rawFee = (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString();
    timestamp = Number(BigInt(block.timestamp)); blockRef = BigInt(receipt.blockNumber).toString();
  } else throw new Error("UNSUPPORTED_NATIVE_GAS_CHAIN");

  if (String(row.fee_asset).toUpperCase() !== nativeAsset) throw new Error("RECORDED_FEE_ASSET_DOES_NOT_MATCH_RECEIPT");
  if (!/^\d+$/.test(rawFee)) throw new Error("INVALID_RECEIPT_NATIVE_FEE");
  const decimals = nativeAsset === "SOL" ? 9 : 18;
  const base = 10n ** BigInt(decimals);
  const raw = BigInt(rawFee);
  const nativeAmount = (raw / base).toString() + "." + (raw % base).toString().padStart(decimals, "0");
  const minute = Math.floor(timestamp / 60) * 60;
  const candles = await deps.historicalCandles(nativeAsset, minute);
  if (!Array.isArray(candles)) throw new Error("COINBASE_HISTORICAL_CANDLE_RESPONSE_INVALID");
  const candle = candles.find((x: any) => Array.isArray(x) && Number(x[0]) === minute);
  if (!candle || !Number.isFinite(Number(candle[4])) || Number(candle[4]) <= 0) {
    throw new Error("NO_EXACT_TRANSACTION_MINUTE_COINBASE_CANDLE");
  }
  const price = Number(candle[4]);
  const feeUsd = Number(nativeAmount) * price;
  if (!Number.isFinite(feeUsd) || feeUsd <= 0) throw new Error("HISTORICAL_FEE_USD_CALCULATION_INVALID");
  const product = nativeAsset + "-USD";
  const valuationEvidence = {
    provider: "Coinbase Exchange", endpoint: "products/" + product + "/candles",
    granularity_seconds: 60, candle_unix_seconds: minute, candle_close_usd: price,
    transaction_timestamp_unix: timestamp, block_reference: blockRef, raw_native_fee: rawFee,
    native_decimals: decimals, native_amount: nativeAmount, fee_value_usd: feeUsd,
    method: "transaction-minute candle close proxy",
  };
  const digestPayload = { prior_receipt_evidence_digest: row.evidence_digest, transaction_hash: hash.toLowerCase(), valuation: valuationEvidence };
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(digestPayload)))))
    .map(x => x.toString(16).padStart(2, "0")).join("");
  const patch = {
    fee_amount: nativeAmount, fee_value_usd: feeUsd.toFixed(10),
    valuation_source: "Coinbase Exchange " + product + " historical 1-minute candle close; candle=" + new Date(minute * 1000).toISOString(),
    evidence_digest: digest, verification_status: "verified",
    verification_method: "FINALIZED_RECEIPT_GAS_RECALCULATION_PLUS_COINBASE_TRANSACTION_MINUTE_CANDLE",
    verified_at: deps.now().toISOString(),
  };
  const updated = await deps.dbUpdate("cycle_leg_fee_evidence?id=eq." + row.id + "&verification_status=eq.pending", {
    method: "PATCH", headers: { prefer: "return=representation" }, body: JSON.stringify(patch),
  });
  if (!updated?.length) throw new Error("FEE_EVIDENCE_UPDATE_CONFLICT_OR_NOT_PENDING");
  return {
    fee_record_id: row.id, already_verified: false, fee_asset: nativeAsset, fee_amount: nativeAmount,
    fee_value_usd: feeUsd.toFixed(10), transaction_timestamp: new Date(timestamp * 1000).toISOString(),
    price_candle_timestamp: new Date(minute * 1000).toISOString(), price_usd: price,
    price_source: "Coinbase Exchange historical 1-minute candle close", evidence_digest: digest,
    verification_status: "verified", valuation_evidence: valuationEvidence,
  };
}
