import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { isValidRawFee, isZeroSponsorshipComponent, reconcileVerifiedCosts } from "../_shared/nbd-nbb-evidence-contract.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_PASSWORD = Deno.env.get("NBD_ADMIN_PASSWORD") ?? "";
const RELAY_API_KEY = Deno.env.get("RELAY_API_KEY") ?? "";
const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa".toLowerCase();
const NBD_MINT = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB_TOKEN = "0xfc786a3d29753aea901020c628e57354a1361690";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952adf163c4a11628f55a4df523b3ef";
const ZERO = "0x0000000000000000000000000000000000000000";
const H = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,apikey,content-type,x-admin-password",
  "access-control-allow-methods": "GET,POST,OPTIONS"
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: H });
const isAddress = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const decimal = (raw: bigint, decimals: number) => {
  const neg = raw < 0n;
  const n = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = n / base;
  const fraction = (n % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + whole.toString() + (fraction ? "." + fraction : "");
};
async function dbLeg(cycleId: string, legId: string) {
  const q = new URLSearchParams({
    select: "id,cycle_id,leg_number,from_chain,from_asset,from_token_address,input_amount,to_chain,to_asset,to_token_address,output_amount,tx_hash,source_tx_hash,destination_tx_hash,status",
    id: "eq." + legId,
    cycle_id: "eq." + cycleId,
    limit: "1"
  });
  const r = await fetch(SUPABASE_URL + "/rest/v1/cycle_leg_accounting?" + q.toString(), {
    headers: { apikey: SERVICE_KEY, authorization: "Bearer " + SERVICE_KEY, "accept-profile": "arbitrage" },
    signal: AbortSignal.timeout(12000)
  });
  const t = await r.text();
  if (!r.ok) throw new Error("LEG_READ_" + r.status + ":" + t.slice(0, 180));
  const rows = t ? JSON.parse(t) : [];
  return rows[0] ?? null;
}
async function solanaEvidence(signature: string, leg: any) {
  const r = await fetch(SOLANA_RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 }] }),
    signal: AbortSignal.timeout(25000)
  });
  const j = await r.json();
  if (j.error) throw new Error("SOLANA_RPC:" + (j.error.message ?? "request failed"));
  const tx = j.result;
  if (!tx) return { found: false, finalized: false, reason: "TRANSACTION_NOT_FOUND_AT_FINALIZED_COMMITMENT" };
  const meta = tx.meta;
  const keys = tx.transaction?.message?.accountKeys ?? [];
  const feePayer = keys.find((k: any) => k.signer)?.pubkey ?? (typeof keys[0] === "string" ? keys[0] : keys[0]?.pubkey) ?? null;
  const mintIn = String(leg.from_token_address ?? "");
  const mintOut = String(leg.to_token_address ?? "");
  const deltaByMint = new Map<string, bigint>();
  const decimalsByMint = new Map<string, number>();
  const owner = feePayer;
  for (const [beforeKey, afterKey] of [["preTokenBalances", "postTokenBalances"]] as const) {
    const before = new Map<string, bigint>();
    for (const b of (meta?.[beforeKey] ?? [])) {
      if (b.owner === owner && b.mint) {
        const key = String(b.mint);
        before.set(key, BigInt(b.uiTokenAmount?.amount ?? "0"));
        decimalsByMint.set(key, Number(b.uiTokenAmount?.decimals ?? 0));
      }
    }
    if (afterKey === "postTokenBalances") {
      const after = new Map<string, bigint>();
      for (const b of (meta?.[afterKey] ?? [])) {
        if (b.owner === owner && b.mint) {
          const key = String(b.mint);
          after.set(key, BigInt(b.uiTokenAmount?.amount ?? "0"));
          decimalsByMint.set(key, Number(b.uiTokenAmount?.decimals ?? 0));
        }
      }
      for (const mint of new Set([...before.keys(), ...after.keys()])) {
        deltaByMint.set(mint, (after.get(mint) ?? 0n) - (before.get(mint) ?? 0n));
      }
    }
  }
  const inDelta = deltaByMint.get(mintIn) ?? null;
  const outDelta = deltaByMint.get(mintOut) ?? null;
  const actualInputRaw = inDelta !== null && inDelta < 0n ? -inDelta : null;
  const actualOutputRaw = outDelta !== null && outDelta > 0n ? outDelta : null;
  const statusOk = meta?.err === null;
  return {
    found: true, finalized: true, transaction_success: statusOk,
    slot: tx.slot, block_time: tx.blockTime ?? null, fee_payer: feePayer,
    actual_input_raw: actualInputRaw?.toString() ?? null,
    actual_input: actualInputRaw !== null ? decimal(actualInputRaw, decimalsByMint.get(mintIn) ?? 0) : null,
    input_decimals: decimalsByMint.get(mintIn) ?? null,
    actual_output_raw: actualOutputRaw?.toString() ?? null,
    actual_output: actualOutputRaw !== null ? decimal(actualOutputRaw, decimalsByMint.get(mintOut) ?? 0) : null,
    output_decimals: decimalsByMint.get(mintOut) ?? null,
    token_owner_delta_scope: "FEE_PAYER_TOKEN_ACCOUNTS_ONLY",
    network_fee_lamports: meta?.fee ?? null,
    transaction_error: meta?.err ?? null,
    note: "Amounts are fee-payer token-account balance deltas for the expected mint addresses. If a swap used a different fee payer or intermediary custody, this will be incomplete rather than guessed."
  };
}
async function rhRpc(method: string, params: unknown[]) {
  const r = await fetch(RH_RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const j = await r.json();
  if (j.error) throw new Error("ROBINHOOD_RPC:" + (j.error.message ?? "request failed"));
  return j.result;
}
async function rhEvidence(hash: string, leg: any) {
  const [chainId, receipt, tx, latestHex] = await Promise.all([
    rhRpc("eth_chainId", []), rhRpc("eth_getTransactionReceipt", [hash]),
    rhRpc("eth_getTransactionByHash", [hash]), rhRpc("eth_blockNumber", [])
  ]);
  if (String(chainId).toLowerCase() !== "0x1237") throw new Error("WRONG_ROBINHOOD_CHAIN:" + String(chainId));
  if (!receipt || !tx) return { found: false, finalized: false, reason: "TRANSACTION_NOT_MINED" };
  const block = BigInt(receipt.blockNumber);
  const latest = BigInt(latestHex);
  const confirmations = Number(latest - block + 1n);
  const wallet = String(tx.from ?? "").toLowerCase();
  const inToken = String(leg.from_token_address ?? "").toLowerCase();
  const outToken = String(leg.to_token_address ?? "").toLowerCase();
  const totals = new Map<string, { outgoing: bigint; incoming: bigint }>();
  const decimals = new Map<string, number>();
  for (const log of receipt.logs ?? []) {
    if (!isAddress(log.address) || !Array.isArray(log.topics) || String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    const from = "0x" + String(log.topics[1] ?? "").slice(-40).toLowerCase();
    const to = "0x" + String(log.topics[2] ?? "").slice(-40).toLowerCase();
    const token = String(log.address).toLowerCase();
    const amount = BigInt(log.data ?? "0x0");
    const cur = totals.get(token) ?? { outgoing: 0n, incoming: 0n };
    if (from === wallet) cur.outgoing += amount;
    if (to === wallet) cur.incoming += amount;
    totals.set(token, cur);
  }
  for (const token of new Set([inToken, outToken])) {
    if (isAddress(token) && token !== ZERO) {
      try {
        const raw = await rhRpc("eth_call", [{ to: token, data: "0x313ce567" }, "latest"]);
        const n = Number(BigInt(raw));
        if (Number.isInteger(n) && n >= 0 && n <= 36) decimals.set(token, n);
      } catch { /* leave amount raw and explicitly incomplete */ }
    }
  }
  const inRaw = totals.get(inToken)?.outgoing ?? null;
  const outRaw = totals.get(outToken)?.incoming ?? null;
  const ok = String(receipt.status).toLowerCase() === "0x1";
  return {
    found: true, transaction_success: ok, chain_id: chainId,
    block_number: block.toString(), latest_block: latest.toString(), confirmations,
    finalized: confirmations >= 12 && ok,
    sender: tx.from ?? null, recipient: tx.to ?? null,
    actual_input_raw: inRaw?.toString() ?? null,
    actual_input: inRaw !== null && decimals.has(inToken) ? decimal(inRaw, decimals.get(inToken)!) : null,
    input_decimals: decimals.get(inToken) ?? null,
    actual_output_raw: outRaw?.toString() ?? null,
    actual_output: outRaw !== null && decimals.has(outToken) ? decimal(outRaw, decimals.get(outToken)!) : null,
    output_decimals: decimals.get(outToken) ?? null,
    native_value_wei: tx.value ?? null,
    gas_used: receipt.gasUsed ?? null,
    effective_gas_price_wei: receipt.effectiveGasPrice ?? null,
    note: "ERC-20 transfers are summed only when the transaction sender is the token owner/source or destination. Native-asset outputs and intermediary custody are not inferred from logs."
  };
}
async function dbWrite(path: string, init: RequestInit = {}) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...init,
    headers: { apikey: SERVICE_KEY, authorization: "Bearer " + SERVICE_KEY, "content-type": "application/json", "accept-profile": "arbitrage", "content-profile": "arbitrage", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(15000)
  });
  const t = await r.text();
  if (!r.ok) throw new Error("DB_WRITE_" + r.status + ":" + t.slice(0, 240));
  return t ? JSON.parse(t) : null;
}
async function receiptFeeWrite(cycleId: string, legId: string, hash: string, chainChoice: string) {
  const leg = await dbLeg(cycleId, legId);
  if (!leg) throw new Error("CYCLE_LEG_NOT_FOUND");
  const isSource = String(leg.source_tx_hash ?? leg.tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  const isDestination = String(leg.destination_tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  if (!isSource && !isDestination) throw new Error("TX_HASH_NOT_LINKED_TO_THIS_LEG");
  const chain = String(chainChoice || (isSource ? leg.from_chain : leg.to_chain)).toLowerCase();
  const expectedSideChain = String(isSource ? leg.from_chain : leg.to_chain).toLowerCase();
  const chainAliases: Record<string,string[]> = { solana: ["solana","sol"], robinhood: ["robinhood","robinhood_chain","rh","4663"], robinhood_chain: ["robinhood","robinhood_chain","rh","4663"] };
  const allowedForSide = chainAliases[expectedSideChain] ?? [expectedSideChain];
  if (!allowedForSide.includes(chain)) throw new Error("TX_HASH_CHAIN_DOES_NOT_MATCH_RECORDED_LEG_SIDE");
  let feeRaw = "", feeAsset = "", blockRef = "", evidenceSource = "", receiptEvidence: any;
  if (chain === "solana" || chain === "sol") {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(hash)) throw new Error("INVALID_SOLANA_SIGNATURE");
    receiptEvidence = await solanaEvidence(hash, leg);
    if (!receiptEvidence.found || !receiptEvidence.finalized || receiptEvidence.transaction_success !== true) throw new Error("SOLANA_FINALIZED_SUCCESS_RECEIPT_REQUIRED");
    feeRaw = String(receiptEvidence.network_fee_lamports);
    feeAsset = "SOL"; blockRef = String(receiptEvidence.slot); evidenceSource = "solana_rpc_transaction_meta";
  } else if (chain === "robinhood" || chain === "robinhood_chain" || chain === "rh" || chain === "4663") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("INVALID_EVM_TRANSACTION_HASH");
    receiptEvidence = await rhEvidence(hash, leg);
    if (!receiptEvidence.found || !receiptEvidence.finalized || !receiptEvidence.transaction_success) throw new Error("ROBINHOOD_CONFIRMED_SUCCESS_RECEIPT_REQUIRED");
    const gas = BigInt(receiptEvidence.gas_used);
    const price = BigInt(receiptEvidence.effective_gas_price_wei);
    feeRaw = (gas * price).toString(); feeAsset = "ETH"; blockRef = String(receiptEvidence.block_number); evidenceSource = "robinhood_receipt_and_logs";
  } else throw new Error("UNSUPPORTED_RECEIPT_CHAIN");
  if (!isValidRawFee(feeRaw)) throw new Error("INVALID_RECEIPT_NATIVE_FEE");
  const evidencePayload = { chain, tx_hash: hash.toLowerCase(), block_reference: blockRef, fee_raw: feeRaw, fee_asset: feeAsset, receipt_evidence: receiptEvidence };
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(evidencePayload))))).map(x => x.toString(16).padStart(2,"0")).join("");
  const query = new URLSearchParams({ select: "id,evidence_digest,verification_status", leg_id: "eq." + legId, transaction_hash: "eq." + hash, fee_category: "eq.other_execution_fee", limit: "1" });
  const prior = await dbWrite("cycle_leg_fee_evidence?" + query.toString());
  if (prior?.length) {
    if (prior[0].evidence_digest !== digest) throw new Error("EXISTING_EVIDENCE_DIGEST_MISMATCH");
    return { fee_record_id: prior[0].id, idempotent: true, verification_status: prior[0].verification_status, native_fee_raw: feeRaw, native_fee_asset: feeAsset, usd_value: null, usd_valuation_status: "PENDING" };
  }
  const row = {
    cycle_id: cycleId, leg_id: legId, fee_category: "other_execution_fee", fee_asset: feeAsset,
    fee_amount: feeRaw, fee_value_usd: 0, transaction_hash: hash,
    evidence_source: evidenceSource, evidence_reference: chain + ":" + hash.toLowerCase() + "@" + blockRef,
    evidence_digest: digest, valuation_source: "PENDING_INDEPENDENT_NATIVE_ASSET_USD_VALUATION",
    verification_status: "pending", verification_method: "FINALIZED_CHAIN_RECEIPT_NATIVE_GAS_FEE_ONLY",
    verified_at: null, observed_at: new Date().toISOString()
  };
  const inserted = await dbWrite("cycle_leg_fee_evidence", { method: "POST", headers: { prefer: "return=representation" }, body: JSON.stringify(row) });
  const saved = Array.isArray(inserted) ? inserted[0] : inserted;
  return { fee_record_id: saved?.id ?? null, idempotent: false, verification_status: "pending", native_fee_raw: feeRaw, native_fee_asset: feeAsset, usd_value: null, usd_valuation_status: "PENDING" };
}


async function valueHistoricalGasFee(cycleId: string, legId: string, hash: string) {
  const q = new URLSearchParams({select:"id,cycle_id,leg_id,fee_asset,fee_amount,fee_value_usd,transaction_hash,evidence_digest,verification_status,evidence_source,verification_method,valuation_source",cycle_id:"eq."+cycleId,leg_id:"eq."+legId,transaction_hash:"eq."+hash,fee_category:"eq.other_execution_fee",limit:"1"});
  const rows = await dbWrite("cycle_leg_fee_evidence?" + q.toString());
  const row = rows?.[0];
  if (!row) throw new Error("PENDING_RECEIPT_FEE_EVIDENCE_NOT_FOUND");
  if (String(row.verification_status).toLowerCase() === "verified") return {fee_record_id:row.id,already_verified:true,fee_asset:row.fee_asset,fee_amount:row.fee_amount,fee_value_usd:row.fee_value_usd,valuation_source:row.valuation_source};
  if (String(row.verification_status).toLowerCase() !== "pending") throw new Error("FEE_EVIDENCE_NOT_PENDING");
  const leg = await dbLeg(cycleId,legId);
  if (!leg) throw new Error("CYCLE_LEG_NOT_FOUND");
  const isSource = String(leg.source_tx_hash ?? leg.tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  const isDestination = String(leg.destination_tx_hash ?? "").toLowerCase() === hash.toLowerCase();
  if (!isSource && !isDestination) throw new Error("TX_HASH_NOT_LINKED_TO_THIS_LEG");
  const chain = String(isSource ? leg.from_chain : leg.to_chain).toLowerCase();
  let nativeAsset = "", rawFee = "", timestamp = 0, blockRef = "";
  if (chain === "solana" || chain === "sol") {
    const sig = await rpc(SOLANA_RPC,"getTransaction",[hash,{encoding:"jsonParsed",commitment:"finalized",maxSupportedTransactionVersion:0}]);
    if (!sig?.meta || sig.meta.err !== null || !Number.isFinite(Number(sig.blockTime))) throw new Error("SOLANA_FINALIZED_SUCCESS_RECEIPT_WITH_BLOCK_TIME_REQUIRED");
    nativeAsset = "SOL"; rawFee = String(sig.meta.fee); timestamp = Number(sig.blockTime); blockRef = String(sig.slot);
  } else if (chain === "robinhood" || chain === "robinhood_chain" || chain === "rh" || chain === "4663") {
    const [chainId,receipt] = await Promise.all([rpc(RH_RPC,"eth_chainId",[]),rpc(RH_RPC,"eth_getTransactionReceipt",[hash])]);
    if (String(chainId).toLowerCase() !== "0x1237") throw new Error("WRONG_ROBINHOOD_CHAIN");
    if (!receipt || String(receipt.status).toLowerCase() !== "0x1" || !receipt.blockNumber) throw new Error("ROBINHOOD_SUCCESS_RECEIPT_REQUIRED");
    const [block,latestHex] = await Promise.all([rpc(RH_RPC,"eth_getBlockByNumber",[receipt.blockNumber,false]),rpc(RH_RPC,"eth_blockNumber",[])]);
    if (!block?.timestamp || BigInt(latestHex)-BigInt(receipt.blockNumber)+1n < 12n) throw new Error("ROBINHOOD_BLOCK_TIMESTAMP_OR_12_CONFIRMATIONS_REQUIRED");
    if (!receipt.gasUsed || !(receipt.effectiveGasPrice)) throw new Error("ROBINHOOD_GAS_FIELDS_MISSING");
    nativeAsset = "ETH"; rawFee = (BigInt(receipt.gasUsed)*BigInt(receipt.effectiveGasPrice)).toString(); timestamp = Number(BigInt(block.timestamp)); blockRef = BigInt(receipt.blockNumber).toString();
  } else throw new Error("UNSUPPORTED_NATIVE_GAS_CHAIN");
  const expectedAsset = nativeAsset;
  if (String(row.fee_asset).toUpperCase() !== expectedAsset) throw new Error("RECORDED_FEE_ASSET_DOES_NOT_MATCH_RECEIPT");
  const decimals = nativeAsset === "SOL" ? 9 : 18;
  const base = 10n ** BigInt(decimals);
  const raw = BigInt(rawFee);
  const nativeAmount = (raw/base).toString() + "." + (raw%base).toString().padStart(decimals,"0");
  const minute = Math.floor(timestamp/60)*60;
  const start = new Date(minute*1000).toISOString();
  const end = new Date((minute+60)*1000).toISOString();
  const product = nativeAsset === "SOL" ? "SOL-USD" : "ETH-USD";
  const priceUrl = "https://api.exchange.coinbase.com/products/"+product+"/candles?granularity=60&start="+encodeURIComponent(start)+"&end="+encodeURIComponent(end);
  const pr = await fetch(priceUrl,{headers:{"Accept":"application/json","User-Agent":"NBD-Arbitrage-Exchange fee valuation"},signal:AbortSignal.timeout(20000)});
  if (!pr.ok) throw new Error("COINBASE_HISTORICAL_PRICE_HTTP_"+pr.status);
  const candles = await pr.json();
  if (!Array.isArray(candles)) throw new Error("COINBASE_HISTORICAL_CANDLE_RESPONSE_INVALID");
  const candle = candles.find((x:any)=>Array.isArray(x)&&Number(x[0])===minute);
  if (!candle || !Number.isFinite(Number(candle[4])) || Number(candle[4])<=0) throw new Error("NO_EXACT_TRANSACTION_MINUTE_COINBASE_CANDLE");
  const price = Number(candle[4]);
  const feeUsd = Number(nativeAmount)*price;
  if (!Number.isFinite(feeUsd) || feeUsd<=0) throw new Error("HISTORICAL_FEE_USD_CALCULATION_INVALID");
  const valuationEvidence = {provider:"Coinbase Exchange",endpoint:"products/"+product+"/candles",granularity_seconds:60,candle_unix_seconds:minute,candle_close_usd:price,transaction_timestamp_unix:timestamp,block_reference:blockRef,raw_native_fee:rawFee,native_decimals:decimals,native_amount:nativeAmount,fee_value_usd:feeUsd,method:"transaction-minute candle close proxy"};
  const digestPayload = {prior_receipt_evidence_digest:row.evidence_digest,transaction_hash:hash.toLowerCase(),valuation:valuationEvidence};
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(digestPayload))))).map(x=>x.toString(16).padStart(2,"0")).join("");
  const patch = {fee_amount:nativeAmount,fee_value_usd:feeUsd.toFixed(10),valuation_source:"Coinbase Exchange "+product+" historical 1-minute candle close; candle="+new Date(minute*1000).toISOString(),evidence_digest:digest,verification_status:"verified",verification_method:"FINALIZED_RECEIPT_GAS_RECALCULATION_PLUS_COINBASE_TRANSACTION_MINUTE_CANDLE",verified_at:new Date().toISOString()};
  const updated = await dbWrite("cycle_leg_fee_evidence?id=eq."+row.id+"&verification_status=eq.pending",{method:"PATCH",headers:{prefer:"return=representation"},body:JSON.stringify(patch)});
  if (!updated?.length) throw new Error("FEE_EVIDENCE_UPDATE_CONFLICT_OR_NOT_PENDING");
  return {fee_record_id:row.id,already_verified:false,fee_asset:nativeAsset,fee_amount:nativeAmount,fee_value_usd:feeUsd.toFixed(10),transaction_timestamp:new Date(timestamp*1000).toISOString(),price_candle_timestamp:new Date(minute*1000).toISOString(),price_usd:price,price_source:"Coinbase Exchange historical 1-minute candle close",evidence_digest:digest,verification_status:"verified",valuation_evidence:valuationEvidence};
}


async function recordRelayActualPlatformFee(cycleId: string, legId: string) {
  if (!RELAY_API_KEY) throw new Error("RELAY_API_KEY_SECRET_NOT_CONFIGURED");
  const leg = await dbLeg(cycleId, legId);
  if (!leg) throw new Error("CYCLE_LEG_NOT_FOUND");
  const from = String(leg.from_chain ?? "").toLowerCase();
  const to = String(leg.to_chain ?? "").toLowerCase();
  const chainIds: Record<string, number> = { solana: 792703809, robinhood: 4663, robinhood_chain: 4663 };
  if (!chainIds[from] || !chainIds[to] || from === to) throw new Error("RELAY_FEE_REQUIRES_SUPPORTED_CROSS_CHAIN_LEG");
  const sourceHash = String(leg.source_tx_hash ?? leg.tx_hash ?? "");
  const destinationHash = String(leg.destination_tx_hash ?? "");
  if (!sourceHash || !destinationHash) throw new Error("BOTH_RELAY_TRANSACTION_HASHES_REQUIRED");
  const [maps, intents] = await Promise.all([
    dbWrite("relay_request_cycle_leg_map?select=relay_request_id,leg_id,expected_origin_chain_id,expected_destination_chain_id&leg_id=eq." + legId + "&limit=2"),
    dbWrite("relay_execution_intents?select=relay_request_id,leg_id,quote_provider,origin_chain_id,destination_chain_id,input_token_address,output_token_address&leg_id=eq." + legId + "&limit=2")
  ]);
  if (maps?.length !== 1 || intents?.length !== 1) throw new Error("UNIQUE_RELAY_REQUEST_MAP_AND_INTENT_REQUIRED");
  const map = maps[0], intent = intents[0];
  if (String(map.leg_id) !== legId || String(intent.leg_id) !== legId) throw new Error("RELAY_MAPPING_LEG_ID_MISMATCH");
  const requestId = String(map.relay_request_id ?? "");
  if (!/^0x[0-9a-f]{64}$/i.test(requestId)) throw new Error("INVALID_RELAY_REQUEST_ID");
  if (String(intent.quote_provider).toLowerCase() !== "relay" || String(intent.relay_request_id).toLowerCase() !== requestId.toLowerCase()) throw new Error("RELAY_INTENT_MAPPING_MISMATCH");
  if (Number(map.expected_origin_chain_id) !== chainIds[from] || Number(map.expected_destination_chain_id) !== chainIds[to] ||
      Number(intent.origin_chain_id) !== chainIds[from] || Number(intent.destination_chain_id) !== chainIds[to]) throw new Error("RELAY_INTENT_CHAIN_MISMATCH");
  const webhooks = await dbWrite("relay_webhook_inbox?select=relay_request_id,event_name,relay_status,origin_chain_id,destination_chain_id,in_tx_hashes,tx_hashes,payload_sha256,signature_verified_at,received_at&relay_request_id=eq." + requestId + "&order=event_timestamp_ms.desc&limit=1");
  const webhook = webhooks?.[0];
  const hasHash = (arr: unknown, chain: string, hash: string) => Array.isArray(arr) && arr.some((v: any) => chain === "solana" ? String(v) === hash : String(v).toLowerCase() === hash.toLowerCase());
  if (!webhook || !webhook.signature_verified_at || String(webhook.event_name) !== "request.status.updated" ||
      String(webhook.relay_status).toLowerCase() !== "success" ||
      Number(webhook.origin_chain_id) !== chainIds[from] || Number(webhook.destination_chain_id) !== chainIds[to] ||
      !hasHash(webhook.in_tx_hashes, from, sourceHash) || !hasHash(webhook.tx_hashes, to, destinationHash) ||
      !/^[0-9a-f]{64}$/i.test(String(webhook.payload_sha256 ?? ""))) throw new Error("SIGNED_SUCCESS_WEBHOOK_WITH_BOTH_HASHES_REQUIRED");
  const relayUrl = new URL("https://api.relay.link/requests/v3");
  relayUrl.searchParams.set("id", requestId);
  relayUrl.searchParams.set("limit", "2");
  relayUrl.searchParams.set("includeAuthenticatedData", "true");
  const relayResponse = await fetch(relayUrl, {
    headers: { "accept": "application/json", "x-api-key": RELAY_API_KEY },
    signal: AbortSignal.timeout(25000)
  });
  const relayText = await relayResponse.text();
  if (!relayResponse.ok) throw new Error("RELAY_REQUESTS_V3_HTTP_" + relayResponse.status + ":" + relayText.slice(0, 180));
  let relayBody: any;
  try { relayBody = JSON.parse(relayText); } catch { throw new Error("RELAY_REQUESTS_V3_INVALID_JSON"); }
  const matches = Array.isArray(relayBody?.requests) ? relayBody.requests.filter((x: any) => String(x?.id).toLowerCase() === requestId.toLowerCase()) : [];
  if (matches.length !== 1) throw new Error("UNIQUE_RELAY_REQUEST_V3_RECORD_REQUIRED");
  const request = matches[0], data = request.data ?? {};
  if (String(request.status).toLowerCase() !== "success") throw new Error("RELAY_REQUEST_NOT_SUCCESSFUL");
  if (!hasHash(data.inTxs?.map((x: any) => x.txHash), from, sourceHash) ||
      !hasHash(data.outTxs?.map((x: any) => x.txHash), to, destinationHash)) throw new Error("RELAY_REQUEST_V3_TRANSACTION_HASH_MISMATCH");
  const platform = data.fees?.actual?.platform;
  const feeCurrency = data.fees?.currency;
  const originInput = data.route?.actual?.origin?.inputCurrency;
  const destinationOutput = data.route?.actual?.destination?.outputCurrency;
  if (!platform || platform.usd === undefined || !feeCurrency || !originInput?.currency || !destinationOutput?.currency ||
      originInput.amountFormatted === undefined || destinationOutput.amountFormatted === undefined) {
    throw new Error("RELAY_ACTUAL_PLATFORM_FEE_AND_ACTUAL_ROUTE_AMOUNT_FIELDS_REQUIRED");
  }
  const feeUsd = Number(platform.usd);
  if (!Number.isFinite(feeUsd) || feeUsd < 0) throw new Error("RELAY_ACTUAL_PLATFORM_FEE_USD_INVALID_OR_NEGATIVE");
  const feeCurrencyAddress = String(feeCurrency.address ?? "").toLowerCase();
  const originCurrencyAddress = String(originInput.currency.address ?? "").toLowerCase();
  if (!feeCurrencyAddress || feeCurrencyAddress !== originCurrencyAddress ||
      Number(feeCurrency.chainId) !== chainIds[from] ||
      Number(originInput.currency.chainId) !== chainIds[from] ||
      Number(destinationOutput.currency.chainId) !== chainIds[to]) {
    throw new Error("RELAY_PLATFORM_FEE_CURRENCY_MUST_MATCH_ORIGIN_INPUT_ASSET");
  }
  const sameAsset = (chain: string, a: unknown, b: unknown) => chain === "solana" ? String(a) === String(b) : String(a).toLowerCase() === String(b).toLowerCase();
  if (!sameAsset(from, intent.input_token_address, leg.from_token_address) || !sameAsset(to, intent.output_token_address, leg.to_token_address)) throw new Error("RELAY_INTENT_ASSETS_DO_NOT_MATCH_CYCLE_LEG");
  if (!sameAsset(from, originInput.currency.address, leg.from_token_address) ||
      !sameAsset(to, destinationOutput.currency.address, leg.to_token_address)) throw new Error("RELAY_ACTUAL_ROUTE_ASSETS_DO_NOT_MATCH_CYCLE_LEG");
  const sponsorship = data.feeSponsorship?.actual?.components?.platform ?? null;
  let userPaysUsd: number | null = null, sponsoredUsd: number | null = null, payerAttributionComplete = true;
  if (!data.feeSponsorship?.actual) {
    throw new Error("RELAY_ACTUAL_FEE_PAYER_ATTRIBUTION_REQUIRED_NO_ASSUMPTIONS");
  }
  {
    const totalUsd = Number(sponsorship?.total?.amountUsd);
    userPaysUsd = Number(sponsorship?.userPays?.amountUsd);
    sponsoredUsd = Number(sponsorship?.sponsored?.amountUsd);
    if (!Number.isFinite(totalUsd) || !Number.isFinite(userPaysUsd) || !Number.isFinite(sponsoredUsd) ||
        Math.abs(totalUsd - feeUsd) > 0.02 || Math.abs(userPaysUsd + sponsoredUsd - totalUsd) > 0.02) {
      throw new Error("RELAY_PLATFORM_FEE_SPONSORSHIP_TOTAL_DOES_NOT_RECONCILE");
    }
    payerAttributionComplete = sponsoredUsd <= 0.0000001 && Math.abs(userPaysUsd - feeUsd) <= 0.02;
  }
  const rawPlatformRecipient = platform.recipient ?? platform.recipientAddress ?? platform.receiver ?? platform.receiverAddress ?? platform.to ?? platform.feeRecipient ?? null;
  const platformFeeRecipient = typeof rawPlatformRecipient === "string" ? rawPlatformRecipient :
    (rawPlatformRecipient && typeof rawPlatformRecipient === "object" ? String(rawPlatformRecipient.address ?? rawPlatformRecipient.value ?? "") : "");
  const evidence = {
    relay_request_id: requestId, relay_status: request.status,
    platform_fee_recipient: platformFeeRecipient || null,
    source_tx_hash: sourceHash, destination_tx_hash: destinationHash,
    webhook_payload_sha256: webhook.payload_sha256,
    platform_fee_usd: feeUsd, platform_fee_amount: platform.amountFormatted ?? platform.amount ?? "0",
    fee_currency: feeCurrency,
    user_pays_usd: userPaysUsd, sponsored_usd: sponsoredUsd,
    payer_attribution_complete: payerAttributionComplete,
    route_actual_origin_input: { amount: originInput.amount, amount_formatted: originInput.amountFormatted, currency: originInput.currency },
    route_actual_destination_output: { amount: destinationOutput.amount, amount_formatted: destinationOutput.amountFormatted, currency: destinationOutput.currency },
    fee_component: "platform",
    excluded_components: ["execution", "swap", "app", "sponsored"],
    fee_debit_reconciliation_status: "NOT_PROVEN",
    fee_debit_in_round_trip_balance_delta: "NOT_INDEPENDENTLY_PROVEN",
    accounting_rule: "Actual Relay platform fee and payer are recorded separately. Whether its debit is already included in the round-trip start/end balance delta is not inferred from currency matching; independent payer balance-delta reconciliation is required before final net P&L can be certified."
  };
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(evidence))))).map(x => x.toString(16).padStart(2, "0")).join("");
  const txHash = destinationHash;
  const priorQuery = new URLSearchParams({select:"id,evidence_digest,verification_status,fee_value_usd",cycle_id:"eq."+cycleId,leg_id:"eq."+legId,transaction_hash:"eq."+txHash,fee_category:"eq.relay_fee",limit:"2"});
  const prior = await dbWrite("cycle_leg_fee_evidence?" + priorQuery.toString());
  if (prior?.length > 1) throw new Error("DUPLICATE_RELAY_FEE_EVIDENCE_ROWS");
  if (prior?.length === 1) {
    if (prior[0].evidence_digest !== digest) throw new Error("EXISTING_RELAY_FEE_EVIDENCE_DIGEST_MISMATCH");
    if (String(prior[0].verification_status).toLowerCase() === "verified") {
      await dbWrite("cycle_leg_fee_evidence?id=eq." + prior[0].id, {
        method: "PATCH", headers: { prefer: "return=representation" },
        body: JSON.stringify({
          verification_status: "pending",
          verification_method: "RELAY_REQUESTS_V3_ACTUAL_PLATFORM_FEE_RECORDED_AWAITING_INDEPENDENT_PAYER_DEBIT_RECONCILIATION",
          verified_at: null
        })
      });
    } else if (String(prior[0].verification_status).toLowerCase() !== "pending") {
      throw new Error("EXISTING_RELAY_FEE_EVIDENCE_STATUS_NOT_RECONCILABLE");
    }
    return {
      fee_record_id: prior[0].id, idempotent: true, verification_status: "pending",
      relay_platform_fee_usd: feeUsd, payer_attribution_complete: payerAttributionComplete,
      fee_debit_reconciled: false,
      next_required: "INDEPENDENT_ORIGIN_PAYER_BALANCE_DELTA_AND_FEE_TRANSFER_RECONCILIATION",
      evidence
    };
  }
  const row = {
    cycle_id: cycleId, leg_id: legId, fee_category: "relay_fee",
    fee_asset: String(feeCurrency.symbol ?? "UNKNOWN"),
    fee_amount: String(platform.amountFormatted ?? platform.amount ?? "0"),
    fee_value_usd: feeUsd.toFixed(10), transaction_hash: txHash,
    evidence_source: "relay_requests_v3_authenticated_api",
    evidence_reference: JSON.stringify(evidence), evidence_digest: digest,
    valuation_source: "Relay Requests v3 actual platform fee USD field; provider-reported actual, not quote",
    verification_status: "pending",
    verification_method: "RELAY_REQUESTS_V3_ACTUAL_PLATFORM_FEE_RECORDED_AWAITING_INDEPENDENT_PAYER_DEBIT_RECONCILIATION",
    verified_at: null, observed_at: new Date().toISOString()
  };
  const inserted = await dbWrite("cycle_leg_fee_evidence", { method: "POST", headers: { prefer: "return=representation" }, body: JSON.stringify(row) });
  const saved = Array.isArray(inserted) ? inserted[0] : inserted;
  if (!saved?.id) throw new Error("RELAY_FEE_EVIDENCE_INSERT_NOT_CONFIRMED");
  return {
    fee_record_id: saved.id, idempotent: false, verification_status: "pending",
    relay_platform_fee_usd: feeUsd, payer_attribution_complete: payerAttributionComplete,
    fee_debit_reconciled: false,
    next_required: "INDEPENDENT_ORIGIN_PAYER_BALANCE_DELTA_AND_FEE_TRANSFER_RECONCILIATION",
    evidence
  };
}


function decimalToRaw(value: unknown, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("FEE_CURRENCY_DECIMALS_REQUIRED");
  const s = String(value ?? "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) throw new Error("RELAY_FEE_AMOUNT_NOT_A_NONNEGATIVE_DECIMAL");
  const [whole, fraction = ""] = s.split(".");
  if (fraction.length > decimals) throw new Error("RELAY_FEE_AMOUNT_EXCEEDS_TOKEN_PRECISION");
  return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
}
async function reconcileRelayPlatformFeeDebit(cycleId: string, legId: string) {
  const leg = await dbLeg(cycleId, legId);
  if (!leg) throw new Error("CYCLE_LEG_NOT_FOUND");
  const sourceHash = String(leg.source_tx_hash ?? leg.tx_hash ?? "");
  const destinationHash = String(leg.destination_tx_hash ?? "");
  if (!sourceHash || !destinationHash) throw new Error("BOTH_RELAY_TRANSACTION_HASHES_REQUIRED");
  const q = new URLSearchParams({
    select: "id,cycle_id,leg_id,fee_asset,fee_amount,fee_value_usd,transaction_hash,evidence_source,evidence_reference,evidence_digest,verification_status,verification_method",
    cycle_id: "eq." + cycleId, leg_id: "eq." + legId, transaction_hash: "eq." + destinationHash,
    fee_category: "eq.relay_fee", limit: "2"
  });
  const rows = await dbWrite("cycle_leg_fee_evidence?" + q.toString());
  if (rows?.length !== 1) throw new Error("UNIQUE_RELAY_FEE_EVIDENCE_ROW_REQUIRED");
  const row = rows[0];
  if (String(row.verification_status).toLowerCase() !== "pending") throw new Error("RELAY_FEE_EVIDENCE_MUST_BE_PENDING");
  if (String(row.evidence_source) !== "relay_requests_v3_authenticated_api") throw new Error("AUTHENTICATED_RELAY_REQUEST_EVIDENCE_REQUIRED");
  let detail: any;
  try { detail = JSON.parse(String(row.evidence_reference)); } catch { throw new Error("RELAY_FEE_EVIDENCE_JSON_INVALID"); }
  if (String(detail.source_tx_hash).toLowerCase() !== sourceHash.toLowerCase() ||
      String(detail.destination_tx_hash).toLowerCase() !== destinationHash.toLowerCase() ||
      String(detail.relay_status).toLowerCase() !== "success" ||
      !/^0x[0-9a-f]{64}$/i.test(String(detail.relay_request_id ?? ""))) throw new Error("RELAY_REQUEST_AND_BOTH_LEG_HASHES_MUST_MATCH");
  if (detail.payer_attribution_complete !== true ||
      Number(detail.sponsored_usd ?? 0) > 0.0000001 ||
      Math.abs(Number(detail.user_pays_usd) - Number(detail.platform_fee_usd)) > 0.02) {
    throw new Error("FULL_USER_PAID_PLATFORM_FEE_REQUIRED_SPONSORED_PORTION_NOT_ATTRIBUTABLE");
  }
  const currency = detail.fee_currency ?? {};
  const mintOrToken = String(currency.address ?? "");
  const expectedFeeRecipient = String(detail.platform_fee_recipient ?? "");
  if (!expectedFeeRecipient) throw new Error("RELAY_API_DID_NOT_PROVIDE_VERIFIABLE_PLATFORM_FEE_RECIPIENT");

  const decimals = Number(currency.decimals);
  if (!mintOrToken || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("RELAY_FEE_CURRENCY_ADDRESS_AND_DECIMALS_REQUIRED");
  const feeRaw = decimalToRaw(row.fee_amount, decimals);
  if (feeRaw <= 0n) throw new Error("POSITIVE_RELAY_FEE_REQUIRED_FOR_TRANSFER_MATCH");
  const chain = String(leg.from_chain ?? "").toLowerCase();
  let proof: any;
  if (chain === "solana") {
    if (Number(currency.chainId) !== 792703809 || !/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(sourceHash)) throw new Error("SOLANA_RELAY_FEE_CHAIN_OR_SIGNATURE_MISMATCH");
    const r = await fetch(SOLANA_RPC, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({jsonrpc:"2.0",id:1,method:"getTransaction",params:[sourceHash,{encoding:"jsonParsed",commitment:"finalized",maxSupportedTransactionVersion:0}]}),
      signal: AbortSignal.timeout(25000)
    });
    const j = await r.json();
    if (j.error) throw new Error("SOLANA_RPC:" + String(j.error.message ?? "request failed"));
    const tx = j.result;
    if (!tx?.meta || tx.meta.err !== null) throw new Error("FINALIZED_SUCCESS_SOLANA_ORIGIN_TRANSACTION_REQUIRED");
    const keys = tx.transaction?.message?.accountKeys ?? [];
    const payer = keys.find((x:any)=>x.signer)?.pubkey ?? (typeof keys[0] === "string" ? keys[0] : keys[0]?.pubkey);
    if (!payer) throw new Error("SOLANA_ORIGIN_FEE_PAYER_NOT_IDENTIFIED");
    const ownerByAccount = new Map<number,string>();
    for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) {
      if (Number.isInteger(Number(b.accountIndex)) && b.owner) ownerByAccount.set(Number(b.accountIndex),String(b.owner));
    }
    const instructions = [
      ...(tx.transaction?.message?.instructions ?? []),
      ...((tx.meta.innerInstructions ?? []).flatMap((x:any)=>x.instructions ?? []))
    ];
    const matches: any[] = [];
    for (const ix of instructions) {
      const parsed = ix?.parsed;
      const type = String(parsed?.type ?? "").toLowerCase();
      if (type !== "transfer" && type !== "transferchecked") continue;
      const info = parsed?.info ?? {};
      const ixMint = String(info.mint ?? (type === "transferchecked" ? info.tokenAmount?.mint : "") ?? "");
      const amountText = String(info.tokenAmount?.amount ?? info.amount ?? "");
      const authority = String(info.authority ?? "");
      const sourceAccount = String(info.source ?? "");
      const destinationAccount = String(info.destination ?? "");
      const accountIndex = keys.findIndex((x:any)=>(typeof x === "string" ? x : x?.pubkey) === sourceAccount);
      const destinationIndex = keys.findIndex((x:any)=>(typeof x === "string" ? x : x?.pubkey) === destinationAccount);
      const sourceOwner = accountIndex >= 0 ? ownerByAccount.get(accountIndex) : undefined;
      const destinationOwner = destinationIndex >= 0 ? ownerByAccount.get(destinationIndex) : undefined;
      let amount: bigint;
      try { amount = BigInt(amountText); } catch { continue; }
      if (ixMint === mintOrToken && amount === feeRaw &&
          (authority === payer || sourceOwner === payer) &&
          (destinationAccount === expectedFeeRecipient || destinationOwner === expectedFeeRecipient)) {
        matches.push({program:ix.program ?? null,source:sourceAccount,destination:destinationAccount,destination_owner:destinationOwner ?? null,authority:authority || null,source_owner:sourceOwner ?? null,amount_raw:amount.toString(),mint:ixMint,expected_fee_recipient:expectedFeeRecipient});
      }
    }
    if (matches.length !== 1) throw new Error(matches.length === 0 ? "NO_UNIQUE_ORIGIN_PAYER_TRANSFER_MATCH_FOR_RELAY_PLATFORM_FEE" : "AMBIGUOUS_ORIGIN_PAYER_TRANSFER_MATCH_FOR_RELAY_PLATFORM_FEE");
    proof = {chain:"solana",signature:sourceHash,slot:tx.slot,block_time:tx.blockTime ?? null,finalized:true,transaction_success:true,fee_payer:payer,fee_mint:mintOrToken,fee_amount_raw:feeRaw.toString(),matching_transfer:matches[0],match_count:matches.length};
  } else if (chain === "robinhood" || chain === "robinhood_chain" || chain === "rh" || chain === "4663") {
    if (Number(currency.chainId) !== 4663 || !isAddress(mintOrToken) || !/^0x[0-9a-fA-F]{64}$/.test(sourceHash)) throw new Error("ROBINHOOD_RELAY_FEE_CHAIN_OR_HASH_MISMATCH");
    const [chainId,receipt,tx,latestHex] = await Promise.all([
      rhRpc("eth_chainId",[]),rhRpc("eth_getTransactionReceipt",[sourceHash]),
      rhRpc("eth_getTransactionByHash",[sourceHash]),rhRpc("eth_blockNumber",[])
    ]);
    if (String(chainId).toLowerCase() !== "0x1237") throw new Error("WRONG_ROBINHOOD_CHAIN");
    if (!receipt || !tx || String(receipt.status).toLowerCase() !== "0x1") throw new Error("SUCCESSFUL_ROBINHOOD_ORIGIN_RECEIPT_REQUIRED");
    const confirmations = Number(BigInt(latestHex)-BigInt(receipt.blockNumber)+1n);
    if (confirmations < 12) throw new Error("ROBINHOOD_ORIGIN_RECEIPT_12_CONFIRMATIONS_REQUIRED");
    const payer = String(tx.from ?? "").toLowerCase();
    const matches = (receipt.logs ?? []).filter((log:any) =>
      String(log.address ?? "").toLowerCase() === mintOrToken.toLowerCase() &&
      Array.isArray(log.topics) && String(log.topics[0]).toLowerCase() === TRANSFER_TOPIC &&
      ("0x"+String(log.topics[1] ?? "").slice(-40).toLowerCase()) === payer &&
      ("0x"+String(log.topics[2] ?? "").slice(-40).toLowerCase()) === expectedFeeRecipient.toLowerCase() &&
      BigInt(log.data ?? "0x0") === feeRaw
    ).map((log:any)=>({
      token:String(log.address).toLowerCase(),
      source:"0x"+String(log.topics[1]).slice(-40).toLowerCase(),
      destination:"0x"+String(log.topics[2]).slice(-40).toLowerCase(),
      amount_raw:BigInt(log.data).toString(),
      log_index:log.logIndex ?? null
    }));
    if (matches.length !== 1) throw new Error(matches.length === 0 ? "NO_UNIQUE_ORIGIN_PAYER_TRANSFER_MATCH_FOR_RELAY_PLATFORM_FEE" : "AMBIGUOUS_ORIGIN_PAYER_TRANSFER_MATCH_FOR_RELAY_PLATFORM_FEE");
    proof = {chain:"robinhood",chain_id:chainId,transaction_hash:sourceHash,block_number:String(BigInt(receipt.blockNumber)),confirmations,finalized:true,transaction_success:true,fee_payer:payer,fee_token:mintOrToken,fee_amount_raw:feeRaw.toString(),matching_transfer:matches[0],match_count:matches.length};
  } else {
    throw new Error("UNSUPPORTED_RELAY_ORIGIN_CHAIN_FOR_FEE_DEBIT_RECONCILIATION");
  }
  const updatedEvidence = {
    ...detail,
    fee_amount_verified:true,
    fee_asset_verified:true,
    payer_attribution_complete:true,
    fee_debit_reconciliation_status:"VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA",
    fee_debit_in_round_trip_balance_delta:"VERIFIED",
    fee_included_in_actual_output_delta:true,
    origin_fee_transfer_proof:proof,
    fee_debit_verified_at:new Date().toISOString(),
    accounting_rule:"A unique token transfer equal to the authenticated Relay actual platform fee was found in the exact finalized origin transaction, from the origin transaction fee payer, in the Relay-reported fee asset. This debit is part of the origin transaction balance delta and must not be deducted a second time."
  };
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(updatedEvidence))))).map(x=>x.toString(16).padStart(2,"0")).join("");
  const patch = await dbWrite("cycle_leg_fee_evidence?id=eq."+row.id,{
    method:"PATCH",headers:{prefer:"return=representation"},
    body:JSON.stringify({
      evidence_reference:JSON.stringify(updatedEvidence),evidence_digest:digest,
      verification_status:"verified",
      verification_method:"RELAY_REQUESTS_V3_ACTUAL_PLATFORM_FEE_SUCCESS_AND_BOTH_TX_HASHES_MATCH",
      verified_at:new Date().toISOString()
    })
  });
  if (!Array.isArray(patch) || patch.length !== 1) throw new Error("RELAY_FEE_RECONCILIATION_UPDATE_NOT_CONFIRMED");
  return {fee_record_id:row.id,verification_status:"verified",fee_debit_reconciled:true,origin_transaction_hash:sourceHash,fee_amount:row.fee_amount,fee_asset:row.fee_asset,transfer_proof:proof,execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,funds_moved:false};
}


async function auditNbdNbbRoundTripCosts(roundTripId:string){
 const q=await dbWrite("nbd_nbb_round_trips?select=id,status,settlement_evidence_verified,forward_source_tx_hash,forward_destination_tx_hash,return_source_tx_hash,return_destination_tx_hash,forward_quote_snapshot,return_quote_snapshot,forward_nbb_amount,return_nbd_amount&id=eq."+encodeURIComponent(roundTripId)+"&limit=1");
 const trip=q?.[0];
 if(!trip)throw new Error("NBD_NBB_ROUND_TRIP_NOT_FOUND");
 if(trip.status!=="return_settled"||trip.settlement_evidence_verified!==true)throw new Error("BOTH_TWO_CYCLE_LEGS_MUST_BE_SETTLED_BEFORE_COST_AUDIT");
 const hashes=[
  {stage:"forward",chain:"solana",hash:String(trip.forward_source_tx_hash??""),asset:"SOL"},
  {stage:"forward",chain:"robinhood",hash:String(trip.forward_destination_tx_hash??""),asset:"ETH"},
  {stage:"return",chain:"robinhood",hash:String(trip.return_source_tx_hash??""),asset:"ETH"},
  {stage:"return",chain:"solana",hash:String(trip.return_destination_tx_hash??""),asset:"SOL"}
 ];
 const costs:any[]=[];
 for(const item of hashes){
  if(!item.hash)throw new Error("BOTH_SOURCE_AND_DESTINATION_TX_HASHES_REQUIRED_FOR_EACH_LEG");
  let timestamp=0,rawFee="0",payer="",blockRef="",receiptOk=false,confirmations=0;
  if(item.chain==="solana"){
   const ev=await solanaEvidence(item.hash,{from_token_address:NBD_MINT,to_token_address:NBB_TOKEN});
   if(!ev.found||!ev.finalized||ev.transaction_success!==true||!ev.block_time||!ev.network_fee_lamports)throw new Error("SOLANA_FINALIZED_FEE_RECEIPT_WITH_BLOCK_TIME_REQUIRED:"+item.stage);
   timestamp=Number(ev.block_time);rawFee=String(ev.network_fee_lamports);payer=String(ev.fee_payer??"");blockRef=String(ev.slot);receiptOk=true;confirmations=1;
  }else{
   const [chain,receipt,tx,latest]=await Promise.all([rhRpc("eth_chainId",[]),rhRpc("eth_getTransactionReceipt",[item.hash]),rhRpc("eth_getTransactionByHash",[item.hash]),rhRpc("eth_blockNumber",[])]);
   if(String(chain).toLowerCase()!=="0x1237")throw new Error("WRONG_ROBINHOOD_CHAIN");
   if(!receipt||!tx||String(receipt.status).toLowerCase()!=="0x1")throw new Error("ROBINHOOD_SUCCESS_RECEIPT_REQUIRED:"+item.stage);
   const block=await rhRpc("eth_getBlockByNumber",[receipt.blockNumber,false]);
   confirmations=Number(BigInt(latest)-BigInt(receipt.blockNumber)+1n);
   if(confirmations<12||!block?.timestamp)throw new Error("ROBINHOOD_12_CONFIRMATIONS_AND_BLOCK_TIME_REQUIRED:"+item.stage);
   rawFee=(BigInt(receipt.gasUsed??"0x0")*BigInt(receipt.effectiveGasPrice??tx.gasPrice??"0x0")).toString();
   timestamp=Number(BigInt(block.timestamp));payer=String(tx.from??"").toLowerCase();blockRef=BigInt(receipt.blockNumber).toString();receiptOk=true;
  }
  const centralPaid=item.chain==="solana"?payer===SOL_WALLET:payer===RH_WALLET;
  let nativeAmount="0",price:number|null=null,feeUsd=0,priceEvidence:any=null;
  const decimals=item.asset==="SOL"?9:18;
  if(centralPaid){
   const raw=BigInt(rawFee),base=10n**BigInt(decimals);
   nativeAmount=(raw/base).toString()+"."+ (raw%base).toString().padStart(decimals,"0");
   const minute=Math.floor(timestamp/60)*60,start=new Date(minute*1000).toISOString(),end=new Date((minute+60)*1000).toISOString(),product=item.asset==="SOL"?"SOL-USD":"ETH-USD";
   const pr=await fetch("https://api.exchange.coinbase.com/products/"+product+"/candles?granularity=60&start="+encodeURIComponent(start)+"&end="+encodeURIComponent(end),{headers:{"Accept":"application/json","User-Agent":"NBD two-cycle historical gas valuation"},signal:AbortSignal.timeout(20000)});
   if(!pr.ok)throw new Error("COINBASE_HISTORICAL_PRICE_HTTP_"+pr.status);
   const candles=await pr.json();const candle=Array.isArray(candles)?candles.find((x:any)=>Array.isArray(x)&&Number(x[0])===minute):null;
   if(!candle||!Number.isFinite(Number(candle[4]))||Number(candle[4])<=0)throw new Error("NO_EXACT_TRANSACTION_MINUTE_COINBASE_CANDLE:"+item.asset);
   price=Number(candle[4]);feeUsd=Number(nativeAmount)*price;
   if(!Number.isFinite(feeUsd)||feeUsd<0)throw new Error("HISTORICAL_GAS_USD_CALCULATION_INVALID");
   priceEvidence={provider:"Coinbase Exchange",product,minute_unix:minute,candle_close_usd:price,transaction_timestamp_unix:timestamp,method:"transaction-minute candle close proxy"};
  }
  costs.push({stage:item.stage,chain:item.chain,tx_hash:item.hash,receipt_verified:receiptOk,confirmations,block_reference:blockRef,transaction_timestamp:new Date(timestamp*1000).toISOString(),fee_asset:item.asset,fee_raw:rawFee,fee_payer:payer,paid_by_central_wallet:centralPaid,native_fee_amount:centralPaid?nativeAmount:null,historical_price_usd:price,fee_value_usd:centralPaid?Number(feeUsd.toFixed(10)):0,price_evidence:priceEvidence,accounting_note:centralPaid?"Count as separate network gas cost.":"Do not charge central wallet for a relayer-paid transaction."});
 }
 const relayFeeState=(snapshot:any)=>{
  const v=snapshot?.fees;
  if(!v||typeof v!=="object"||Array.isArray(v))return {metadata_present:false,quote_api_version:"v3",fee_breakdown_complete:false,sponsored_fee_zero:false,fees:null};
  const names=["swap","execution","platform","app","sponsored"];
  const components:any={};
  const currency=v.currency;
  let complete=!!currency&&typeof currency==="object"&&currency.chainId!==null&&currency.chainId!==undefined&&Number.isInteger(Number(currency.chainId))&&Number(currency.chainId)>0&&typeof currency.address==="string"&&currency.address.length>0&&typeof currency.symbol==="string"&&currency.symbol.length>0&&currency.decimals!==null&&currency.decimals!==undefined&&Number.isInteger(Number(currency.decimals))&&Number(currency.decimals)>=0&&Number(currency.decimals)<=36;
  for(const name of names){
   const c=v[name];
   const usd=Number(c?.usd),amount=Number(c?.amount);
   const hasUsd=c?.usd!==null&&c?.usd!==undefined&&String(c.usd).trim()!=="";
   const hasAmount=c?.amount!==null&&c?.amount!==undefined&&String(c.amount).trim()!=="";
   const valid=!!c&&hasUsd&&hasAmount&&Number.isFinite(usd)&&Number.isFinite(amount)&&amount>=0;
   if(!valid)complete=false;
   components[name]=valid?{usd:c.usd,amount:c.amount,amount_formatted:c.amountFormatted??null}:null;
  }
  const originGas=snapshot?.raw_provider_response?.originGas??null;
  const sponsoredFeeZero=isZeroSponsorshipComponent(v.sponsored);
  return {
   metadata_present:true,quote_api_version:"v3",currency:currency&&typeof currency==="object"?{chain_id:currency.chainId,address:currency.address,symbol:currency.symbol,decimals:currency.decimals}:null,
   fee_breakdown_complete:complete,sponsored_fee_zero:sponsoredFeeZero,
   fees:components,
   origin_gas_quote:originGas,
   accounting_rule:"Relay v3 fee components are disclosed in the quote and are reflected in the quoted output. Do not deduct them a second time. Origin gas is checked against actual chain receipts; count only gas paid by the central wallet.",
   included_in_output_confirmed:complete
  };
 };
 const forwardFees=relayFeeState(trip.forward_quote_snapshot),returnFees=relayFeeState(trip.return_quote_snapshot);
 const relayFeesResolved=forwardFees.metadata_present&&returnFees.metadata_present&&forwardFees.fee_breakdown_complete===true&&returnFees.fee_breakdown_complete===true&&forwardFees.sponsored_fee_zero===true&&returnFees.sponsored_fee_zero===true;
 const costEvidenceRecords=await Promise.all(costs.map(async(x:any)=>{const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(x)));const evidenceDigest=Array.from(new Uint8Array(bytes)).map(v=>v.toString(16).padStart(2,"0")).join("");return {transaction_hash:String(x.tx_hash??""),fee_category:"network_gas",verification_status:x.receipt_verified===true?"verified":"pending",evidence_digest:evidenceDigest,fee_value_usd:x.fee_value_usd};}));
 const costReconciliation=reconcileVerifiedCosts(costEvidenceRecords);
 const candidateGasTotal=Number(costs.reduce((a:any,x:any)=>a+Number(x.fee_value_usd??0),0).toFixed(10));
 const gasTotal=costReconciliation.totalUsd??candidateGasTotal;
 const receiptsComplete=costs.length===4&&costReconciliation.complete;
 const complete=receiptsComplete&&relayFeesResolved;
 const evidence={round_trip_id:roundTripId,network_gas_receipts:costs,network_gas_cost_usdc_candidate:gasTotal,relay_fee_accounting:{forward:forwardFees,return:returnFees,resolved:relayFeesResolved,rule:"Relay quote v3 discloses swap, execution, platform, app and sponsored fee components; its terms state quoted fees and costs are reflected in output. Preserve the breakdown for audit and do not deduct again. Validate origin gas separately against actual chain receipts."},cost_reconciliation:{complete:costReconciliation.complete,total_usd:costReconciliation.totalUsd,failed_checks:costReconciliation.failedChecks},receipts_complete:receiptsComplete,verified_costs_complete:complete,blockers:[...(receiptsComplete?[]:["ONE_OR_MORE_NETWORK_GAS_RECEIPTS_INCOMPLETE"]),...(forwardFees.fee_breakdown_complete&&returnFees.fee_breakdown_complete?[]:["RELAY_V3_FEE_BREAKDOWN_INCOMPLETE_OR_MISSING"]),...((forwardFees.sponsored_fee_zero&&returnFees.sponsored_fee_zero)?[]:["RELAY_FEE_SPONSORSHIP_NONZERO_OR_UNVERIFIED"])],observed_at:new Date().toISOString()};
 const event=await dbWrite("nbd_nbb_round_trip_events",{method:"POST",headers:{prefer:"return=representation"},body:JSON.stringify({round_trip_id:roundTripId,event_type:complete?"cost_evidence_verified":"cost_evidence_observed",evidence})});
 if(complete){
  const patch=await dbWrite("nbd_nbb_round_trips?id=eq."+encodeURIComponent(roundTripId)+"&status=eq.return_settled",{method:"PATCH",headers:{prefer:"return=representation"},body:JSON.stringify({verified_cost_usdc:gasTotal,verified_costs_complete:true})});
  if(!Array.isArray(patch)||patch.length!==1)throw new Error("VERIFIED_COST_UPDATE_CONFLICT");
 }
 return {round_trip_id:roundTripId,network_gas_cost_usdc_candidate:gasTotal,verified_cost_usdc:complete?gasTotal:null,verified_costs_complete:complete,relay_fee_accounting:evidence.relay_fee_accounting,transactions:costs,blockers:evidence.blockers,event_persisted:Array.isArray(event)&&event.length===1};
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (!(req.headers.get("Authorization") ?? "").startsWith("Bearer ")) return reply({ ok: false, error: "AUTH_REQUIRED" }, 401);
  if (!SUPABASE_URL || !SERVICE_KEY) return reply({ ok: false, error: "SERVER_CONFIGURATION_UNAVAILABLE" }, 503);
  if (req.method === "POST") {
    if (!ADMIN_PASSWORD || req.headers.get("x-admin-password") !== ADMIN_PASSWORD) return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
    try {
      const body = await req.json();
      const action = String(body.action ?? "record_receipt_fee");
      if(action==="audit_nbd_nbb_round_trip_costs"){
        const roundTripId=String(body.round_trip_id??"");
        if(!isUuid(roundTripId))return reply({ok:false,error:"VALID_ROUND_TRIP_ID_REQUIRED"},400);
        const result=await auditNbdNbbRoundTripCosts(roundTripId);
        return reply({ok:true,verifier:"transaction-settlement-evidence-reader",version:15,round_trip_cost_audit:result,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false});
      }
      const cycleId = String(body.cycle_id ?? ""), legId = String(body.leg_id ?? ""), hash = String(body.tx_hash ?? ""), chain = String(body.chain ?? "");
      if (!isUuid(cycleId) || !isUuid(legId)) return reply({ ok: false, error: "VALID_CYCLE_ID_AND_LEG_ID_REQUIRED" }, 400);
      if (action === "record_relay_actual_platform_fee") {
        const result = await recordRelayActualPlatformFee(cycleId, legId);
        return reply({ok:true,verifier:"transaction-settlement-evidence-reader",version:11,relay_actual_platform_fee_evidence:result,execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,funds_moved:false});
      }
      if (action === "reconcile_relay_platform_fee_debit") {
        const result = await reconcileRelayPlatformFeeDebit(cycleId, legId);
        return reply({ok:true,verifier:"transaction-settlement-evidence-reader",version:13,relay_platform_fee_debit_reconciliation:result,execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,funds_moved:false});
      }
      if (!hash) return reply({ ok: false, error: "TX_HASH_REQUIRED" }, 400);
      if (action === "value_historical_gas_fee") {
        const result = await valueHistoricalGasFee(cycleId,legId,hash);
        return reply({ok:true,verifier:"transaction-settlement-evidence-reader",version:11,historical_fee_valuation:result,execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,funds_moved:false});
      }
      if (action !== "record_receipt_fee") return reply({ok:false,error:"UNSUPPORTED_ACTION"},400);
      const result = await receiptFeeWrite(cycleId, legId, hash, chain);
      return reply({ ok: true, verifier: "transaction-settlement-evidence-reader", version: 6, receipt_fee_evidence: result, note: "Native gas is recorded from chain receipts; historical USD valuation is a separate action.", execution_enabled: false, signing_enabled: false, broadcasting_enabled: false, funds_moved: false });
    } catch (e) { return reply({ ok: false, error: e instanceof Error ? e.message : String(e), funds_moved: false }, 502); }
  }
  if (req.method !== "GET") return reply({ ok: false, error: "GET_OR_POST_ONLY", read_only: true }, 405);
  if (!(req.headers.get("Authorization") ?? "").startsWith("Bearer ")) return reply({ ok: false, error: "AUTH_REQUIRED", read_only: true }, 401);
  if (!SUPABASE_URL || !SERVICE_KEY) return reply({ ok: false, error: "SERVER_CONFIGURATION_UNAVAILABLE", read_only: true }, 503);
  const u = new URL(req.url);
  const cycleId = u.searchParams.get("cycle_id") ?? "";
  const legId = u.searchParams.get("leg_id") ?? "";
  const hash = u.searchParams.get("tx_hash") ?? "";
  if (!isUuid(cycleId) || !isUuid(legId) || !hash) return reply({ ok: false, error: "CYCLE_ID_LEG_ID_AND_TX_HASH_REQUIRED", read_only: true }, 400);
  try {
    const leg = await dbLeg(cycleId, legId);
    if (!leg) return reply({ ok: false, error: "CYCLE_LEG_NOT_FOUND", read_only: true }, 404);
    const linkedHashes = [leg.tx_hash, leg.source_tx_hash, leg.destination_tx_hash].filter(Boolean).map((x: string) => String(x).toLowerCase());
    if (!linkedHashes.includes(hash.toLowerCase())) return reply({ ok: false, error: "TX_HASH_NOT_LINKED_TO_THIS_LEG", read_only: true, leg_id: legId }, 409);
    const chain = String(leg.from_chain ?? "").toLowerCase();
    let evidence: any;
    if (chain === "solana") {
      if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(hash)) return reply({ ok: false, error: "INVALID_SOLANA_SIGNATURE", read_only: true }, 400);
      evidence = await solanaEvidence(hash, leg);
    } else if (chain === "robinhood" || chain === "robinhood_chain") {
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return reply({ ok: false, error: "INVALID_EVM_TRANSACTION_HASH", read_only: true }, 400);
      evidence = await rhEvidence(hash, leg);
    } else {
      return reply({ ok: false, error: "UNSUPPORTED_LEG_SOURCE_CHAIN", read_only: true, source_chain: chain }, 422);
    }
    const completeAmounts = evidence.actual_input !== null && evidence.actual_output !== null;
    const successful = evidence.transaction_success === true;
    return reply({
      ok: true, reader: "transaction-settlement-evidence-reader", version: 11,
      read_only: true, cycle_id: cycleId, leg_id: legId, leg_number: leg.leg_number,
      route: { from_chain: leg.from_chain, from_asset: leg.from_asset, from_token_address: leg.from_token_address, expected_input: leg.input_amount, to_chain: leg.to_chain, to_asset: leg.to_asset, to_token_address: leg.to_token_address, expected_output: leg.output_amount },
      transaction_hash: hash, evidence,
      assessment: {
        transaction_successful: successful,
        actual_input_and_output_both_observed: completeAmounts,
        settlement_match: "NOT_AUTOMATICALLY_ASSERTED",
        reason: completeAmounts ? "Compare the independently observed amounts against stored leg expectations and configured tolerance before recording a matched settlement." : "One or both actual token amounts could not be independently derived; do not mark this leg matched."
      },
      database_write: false, settlement_record_created: false,
      execution_enabled: false, signing_enabled: false, broadcasting_enabled: false, funds_moved: false,
      checked_at: new Date().toISOString()
    });
  } catch (e) {
    return reply({ ok: false, reader: "transaction-settlement-evidence-reader", version: 1, read_only: true, error: e instanceof Error ? e.message : String(e), funds_moved: false }, 502);
  }
});