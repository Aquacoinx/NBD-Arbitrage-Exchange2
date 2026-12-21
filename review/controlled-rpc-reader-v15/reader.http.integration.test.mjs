import { createHmac } from "node:crypto";

const secret = "isolated-http-test-secret-at-least-32-bytes";
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const header = b64({ alg: "HS256", typ: "JWT" });
const payload = b64({ role: "service_role", exp: Math.floor(Date.now()/1000)+300 });
const signature = createHmac("sha256", secret).update(header+"."+payload).digest("base64url");
const token = header+"."+payload+"."+signature;
const base = "http://127.0.0.1:8000";
const baseV14 = "http://127.0.0.1:8001";
const rest = "http://127.0.0.1:3001/rest/v1";
const cycle = "11111111-1111-4111-8111-111111111111";
const leg = "22222222-2222-4222-8222-222222222222";
const txHash = "2222222222222222222222222222222222222222222222222222222222222222";
const auth = { authorization: "Bearer "+token };

const options = await fetch(base+"/", { method: "OPTIONS" });
if (options.status !== 200 || !(options.headers.get("access-control-allow-methods") ?? "").includes("GET,POST,OPTIONS") ||
    !(options.headers.get("access-control-allow-headers") ?? "").includes("x-admin-password")) {
  throw new Error("OPTIONS/CORS contract failed: "+options.status);
}
const getNoAuth = await fetch(base+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash="+txHash);
if (getNoAuth.status !== 401) throw new Error("GET JWT boundary failed: "+getNoAuth.status);
const getRead = await fetch(base+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash="+txHash, { headers: auth });
const getBody = await getRead.json();
const v14ValidGet = await fetch(baseV14+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash="+txHash, { headers: auth });
const v14ValidBody = await v14ValidGet.json();
if (v14ValidGet.status !== getRead.status || v14ValidBody.ok !== true ||
    v14ValidBody.read_only !== getBody.read_only || v14ValidBody.cycle_id !== getBody.cycle_id ||
    v14ValidBody.leg_id !== getBody.leg_id || v14ValidBody.transaction_hash !== getBody.transaction_hash ||
    v14ValidBody.database_write !== false || v14ValidBody.settlement_record_created !== false ||
    v14ValidBody.execution_enabled !== false || v14ValidBody.signing_enabled !== false ||
    v14ValidBody.broadcasting_enabled !== false || v14ValidBody.funds_moved !== false) {
  throw new Error("successful GET/read-only behavior differs from preserved v14: "+v14ValidGet.status+" "+JSON.stringify(v14ValidBody));
}
if (getRead.status !== 200 || getBody.read_only !== true || getBody.database_write !== false ||
    getBody.settlement_record_created !== false || getBody.execution_enabled !== false ||
    getBody.signing_enabled !== false || getBody.broadcasting_enabled !== false || getBody.funds_moved !== false) {
  throw new Error("GET read-only/JWT compatibility contract failed: "+getRead.status+" "+JSON.stringify(getBody));
}

// Compare unauthenticated and authenticated-invalid GET plus OPTIONS against the byte-preserved v14 handler.
const v14Options = await fetch(baseV14+"/", { method: "OPTIONS" });
const v14NoAuth = await fetch(baseV14+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash=wrong");
const v14BadGet = await fetch(baseV14+"/", { headers: auth });
const candidateBadGet = await fetch(base+"/", { headers: auth });
if (v14Options.status !== options.status ||
    v14Options.headers.get("access-control-allow-methods") !== options.headers.get("access-control-allow-methods") ||
    v14NoAuth.status !== getNoAuth.status ||
    v14BadGet.status !== candidateBadGet.status) {
  throw new Error("candidate OPTIONS/GET/JWT behavior differs from preserved v14 contract");
}
const v14BadBody = await v14BadGet.json();
const candidateBadBody = await candidateBadGet.json();
if (v14BadBody.error !== candidateBadBody.error || v14BadBody.read_only !== candidateBadBody.read_only) {
  throw new Error("candidate authenticated-invalid GET response differs from v14: "+JSON.stringify({v14:v14BadBody,candidate:candidateBadBody}));
}

const noAuth = await fetch(base+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash=wrong");
if (noAuth.status !== 401) throw new Error("reader auth boundary failed: "+noAuth.status);

const badId = await fetch(base+"/?cycle_id=bad&leg_id="+leg+"&tx_hash=wrong", { headers: auth });
if (badId.status !== 400) throw new Error("reader request validation failed: "+badId.status);

const mismatch = await fetch(base+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash=not-linked", { headers: auth });
const body = await mismatch.json();
if (mismatch.status !== 409 || body.error !== "TX_HASH_NOT_LINKED_TO_THIS_LEG") {
  throw new Error("reader did not retrieve fixture through real PostgREST before rejecting mismatched hash: "+mismatch.status+" "+JSON.stringify(body));
}
if (body.database_write !== undefined || body.funds_moved !== undefined) {
  throw new Error("mismatch response unexpectedly claims evidence write or fund movement");
}

const deniedPost = await fetch(base+"/", {
  method: "POST",
  headers: { ...auth, "content-type": "application/json" },
  body: JSON.stringify({ action: "record_receipt_fee", cycle_id: cycle, leg_id: leg, tx_hash: txHash, chain: "solana" })
});
if (deniedPost.status !== 401) throw new Error("POST admin-password boundary failed: "+deniedPost.status);

const post = await fetch(base+"/", {
  method: "POST",
  headers: { ...auth, "content-type": "application/json", "x-admin-password": "isolated-http-admin" },
  body: JSON.stringify({ action: "record_receipt_fee", cycle_id: cycle, leg_id: leg, tx_hash: txHash, chain: "solana" })
});
const posted = await post.json();
if (post.status !== 200 || posted.ok !== true) {
  throw new Error("receipt-fee POST did not complete through the reader: "+post.status+" "+JSON.stringify(posted));
}
const evidence = posted.receipt_fee_evidence;
if (!evidence?.fee_record_id || evidence.idempotent !== false ||
    evidence.verification_status !== "pending" || evidence.native_fee_raw !== "5000" ||
    evidence.native_fee_asset !== "SOL" || evidence.usd_valuation_status !== "PENDING") {
  throw new Error("receipt-fee POST response did not preserve native-only pending status: "+JSON.stringify(evidence));
}
if (posted.execution_enabled !== false || posted.signing_enabled !== false ||
    posted.broadcasting_enabled !== false || posted.funds_moved !== false) {
  throw new Error("receipt-fee POST changed an execution/funds-movement guard");
}

const storedResponse = await fetch(
  rest+"/cycle_leg_fee_evidence?select=id,cycle_id,leg_id,fee_category,fee_asset,fee_amount,fee_value_usd,transaction_hash,evidence_source,evidence_digest,verification_status&id=eq."+encodeURIComponent(evidence.fee_record_id),
  { headers: { ...auth, apikey: token, "accept-profile": "arbitrage" } }
);
if (!storedResponse.ok) throw new Error("could not verify persisted evidence via PostgREST: "+storedResponse.status+" "+await storedResponse.text());
const storedRows = await storedResponse.json();
if (storedRows.length !== 1) throw new Error("expected exactly one persisted receipt-fee row, got "+storedRows.length);
const stored = storedRows[0];
if (stored.id !== evidence.fee_record_id || stored.cycle_id !== cycle || stored.leg_id !== leg ||
    stored.fee_category !== "other_execution_fee" || stored.fee_asset !== "SOL" ||
    Number(stored.fee_amount) !== 0.000005 || Number(stored.fee_value_usd) !== 0 ||
    stored.transaction_hash !== txHash || stored.evidence_source !== "solana_rpc_transaction_meta" ||
    stored.verification_status !== "pending" || !/^[0-9a-f]{64}$/.test(stored.evidence_digest)) {
  throw new Error("persisted evidence did not match the finalized chain-receipt fixture: "+JSON.stringify(stored));
}

const replay = await fetch(base+"/", {
  method: "POST",
  headers: { ...auth, "content-type": "application/json", "x-admin-password": "isolated-http-admin" },
  body: JSON.stringify({ action: "record_receipt_fee", cycle_id: cycle, leg_id: leg, tx_hash: txHash, chain: "solana" })
});
const replayed = await replay.json();
if (replay.status !== 200 || replayed.receipt_fee_evidence?.idempotent !== true ||
    replayed.receipt_fee_evidence?.fee_record_id !== evidence.fee_record_id) {
  throw new Error("receipt-fee replay was not idempotent: "+replay.status+" "+JSON.stringify(replayed));
}
const afterReplay = await fetch(rest+"/cycle_leg_fee_evidence?select=id&cycle_id=eq."+cycle+"&leg_id=eq."+leg+"&transaction_hash=eq."+txHash+"&fee_category=eq.other_execution_fee", {
  headers: { ...auth, apikey: token, "accept-profile": "arbitrage" }
});
const afterRows = await afterReplay.json();
if (!afterReplay.ok || afterRows.length !== 1) throw new Error("idempotent replay created a duplicate evidence row");

// Successful Relay Requests v3 evidence recording, idempotent replay, and origin debit reconciliation.
const relayRecord = async () => fetch(base+"/", {
  method: "POST",
  headers: { ...auth, "content-type": "application/json", "x-admin-password": "isolated-http-admin" },
  body: JSON.stringify({ action: "record_relay_actual_platform_fee", cycle_id: cycle, leg_id: leg })
});
const relayFirst = await relayRecord();
const relayFirstBody = await relayFirst.json();
const relayEvidence = relayFirstBody.relay_actual_platform_fee_evidence;
if (relayFirst.status !== 200 || relayFirstBody.ok !== true || !relayEvidence?.fee_record_id ||
    relayEvidence.idempotent !== false || relayEvidence.verification_status !== "pending" ||
    Number(relayEvidence.relay_platform_fee_usd) !== 0.25 || relayEvidence.payer_attribution_complete !== true ||
    relayEvidence.fee_debit_reconciled !== false) {
  throw new Error("Relay Requests v3 actual platform fee was not recorded as pending through HTTP: "+relayFirst.status+" "+JSON.stringify(relayFirstBody));
}
const relayReplay = await relayRecord();
const relayReplayBody = await relayReplay.json();
if (relayReplay.status !== 200 || relayReplayBody.relay_actual_platform_fee_evidence?.idempotent !== true ||
    relayReplayBody.relay_actual_platform_fee_evidence?.fee_record_id !== relayEvidence.fee_record_id) {
  throw new Error("Relay actual platform fee replay was not idempotent: "+relayReplay.status+" "+JSON.stringify(relayReplayBody));
}
const relayPendingResponse = await fetch(rest+"/cycle_leg_fee_evidence?select=id,fee_category,fee_asset,fee_amount,fee_value_usd,transaction_hash,evidence_source,verification_status,evidence_digest,evidence_reference&id=eq."+encodeURIComponent(relayEvidence.fee_record_id), {
  headers: { ...auth, apikey: token, "accept-profile": "arbitrage" }
});
if (!relayPendingResponse.ok) throw new Error("Relay pending evidence read failed: "+await relayPendingResponse.text());
const relayPendingRows = await relayPendingResponse.json();
if (relayPendingRows.length !== 1 || relayPendingRows[0].fee_category !== "relay_fee" ||
    relayPendingRows[0].fee_asset !== "SOL" || Number(relayPendingRows[0].fee_amount) !== 0.01 ||
    Number(relayPendingRows[0].fee_value_usd) !== 0.25 ||
    relayPendingRows[0].transaction_hash !== "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" ||
    relayPendingRows[0].evidence_source !== "relay_requests_v3_authenticated_api" ||
    relayPendingRows[0].verification_status !== "pending" ||
    !String(relayPendingRows[0].evidence_reference).includes('"fee_debit_reconciliation_status":"NOT_PROVEN"')) {
  throw new Error("Relay actual fee evidence was not persisted with pending/not-proven status: "+JSON.stringify(relayPendingRows));
}

const relayReconcile = await fetch(base+"/", {
  method: "POST",
  headers: { ...auth, "content-type": "application/json", "x-admin-password": "isolated-http-admin" },
  body: JSON.stringify({ action: "reconcile_relay_platform_fee_debit", cycle_id: cycle, leg_id: leg })
});
const relayReconcileBody = await relayReconcile.json();
const relayProof = relayReconcileBody.relay_platform_fee_debit_reconciliation?.transfer_proof;
if (relayReconcile.status !== 200 || relayReconcileBody.ok !== true ||
    relayReconcileBody.relay_platform_fee_debit_reconciliation?.verification_status !== "verified" ||
    relayReconcileBody.relay_platform_fee_debit_reconciliation?.fee_debit_reconciled !== true ||
    relayProof?.chain !== "solana" || relayProof?.fee_amount_raw !== "10000000" ||
    relayProof?.matching_transfer?.expected_fee_recipient !== "RelayFeeRecipient111111111111111111111111111" ||
    relayReconcileBody.funds_moved !== false || relayReconcileBody.signing_enabled !== false ||
    relayReconcileBody.broadcasting_enabled !== false) {
  throw new Error("Relay origin payer transfer reconciliation did not finalize over HTTP: "+relayReconcile.status+" "+JSON.stringify(relayReconcileBody));
}
const relayFinalResponse = await fetch(rest+"/cycle_leg_fee_evidence?select=id,verification_status,verification_method,evidence_digest,evidence_reference&id=eq."+encodeURIComponent(relayEvidence.fee_record_id), {
  headers: { ...auth, apikey: token, "accept-profile": "arbitrage" }
});
if (!relayFinalResponse.ok) throw new Error("Relay finalized evidence read failed: "+await relayFinalResponse.text());
const relayFinalRows = await relayFinalResponse.json();
if (relayFinalRows.length !== 1 || relayFinalRows[0].verification_status !== "verified" ||
    relayFinalRows[0].verification_method !== "RELAY_REQUESTS_V3_ACTUAL_PLATFORM_FEE_SUCCESS_AND_BOTH_TX_HASHES_MATCH" ||
    relayFinalRows[0].evidence_digest === relayPendingRows[0].evidence_digest ||
    !String(relayFinalRows[0].evidence_reference).includes('"fee_debit_reconciliation_status":"VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA"') ||
    !String(relayFinalRows[0].evidence_reference).includes('"match_count":1')) {
  throw new Error("Relay verified debit proof and digest were not persisted: "+JSON.stringify(relayFinalRows));
}

const valuation = await fetch(base+"/", {
  method: "POST",
  headers: { ...auth, "content-type": "application/json", "x-admin-password": "isolated-http-admin" },
  body: JSON.stringify({ action: "value_historical_gas_fee", cycle_id: cycle, leg_id: leg, tx_hash: txHash })
});
const valued = await valuation.json();
if (valuation.status !== 200 || valued.ok !== true ||
    valued.historical_fee_valuation?.verification_status !== "verified" ||
    Number(valued.historical_fee_valuation?.fee_value_usd) !== 0.00075) {
  throw new Error("historical fee valuation did not finalize through the reader: "+valuation.status+" "+JSON.stringify(valued));
}
if (valued.execution_enabled !== false || valued.signing_enabled !== false ||
    valued.broadcasting_enabled !== false || valued.funds_moved !== false) {
  throw new Error("historical fee valuation changed an execution/funds-movement guard");
}

const finalizedResponse = await fetch(rest+"/cycle_leg_fee_evidence?select=id,fee_amount,fee_value_usd,verification_status,verification_method,valuation_source,valuation_at,evidence_digest,evidence_reference&id=eq."+encodeURIComponent(evidence.fee_record_id), {
  headers: { ...auth, apikey: token, "accept-profile": "arbitrage" }
});
if (!finalizedResponse.ok) throw new Error("could not verify finalized evidence via PostgREST: "+finalizedResponse.status+" "+await finalizedResponse.text());
const finalizedRows = await finalizedResponse.json();
if (finalizedRows.length !== 1) throw new Error("expected one finalized evidence row, got "+finalizedRows.length);
const finalized = finalizedRows[0];
if (finalized.verification_status !== "verified" || finalized.verification_method !== "FINALIZED_RECEIPT_GAS_RECALCULATION_PLUS_COINBASE_TRANSACTION_MINUTE_CANDLE" ||
    Number(finalized.fee_amount) !== 0.000005 || Number(finalized.fee_value_usd) !== 0.00075 ||
    !finalized.valuation_at || finalized.evidence_digest === stored.evidence_digest ||
    !String(finalized.evidence_reference).includes("historical_usd_valuation")) {
  throw new Error("finalized evidence did not persist the historical valuation and new digest: "+JSON.stringify(finalized));
}

console.log("PASS: Deno reader HTTP -> local PostgREST -> isolated PostgreSQL; OPTIONS/CORS, GET JWT/read-only contract, POST auth, DB-backed hash linkage, receipt-fee record/finalize RPCs, persisted evidence, idempotent replay, historical valuation, Relay Requests v3 HTTP record/replay and finalized origin-payer transfer reconciliation, and execution guards");
