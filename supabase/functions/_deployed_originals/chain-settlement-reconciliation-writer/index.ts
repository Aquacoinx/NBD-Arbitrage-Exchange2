import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_PASSWORD = Deno.env.get("NBD_ADMIN_PASSWORD") ?? "";
const H = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,apikey,content-type,x-admin-password",
  "access-control-allow-methods": "POST,OPTIONS"
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: H });
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

async function readLeg(cycleId: string, legId: string) {
  const q = new URLSearchParams({
    select: "id,cycle_id,from_chain,to_chain,tx_hash,source_tx_hash,destination_tx_hash",
    id: "eq." + legId, cycle_id: "eq." + cycleId, limit: "1"
  });
  const r = await fetch(SUPABASE_URL + "/rest/v1/cycle_leg_accounting?" + q.toString(), {
    headers: { apikey: SERVICE_KEY, authorization: "Bearer " + SERVICE_KEY, "accept-profile": "arbitrage" },
    signal: AbortSignal.timeout(12000)
  });
  const t = await r.text();
  if (!r.ok) throw new Error("LEG_READ_" + r.status + ":" + t.slice(0,180));
  const rows = t ? JSON.parse(t) : [];
  return rows[0] ?? null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "POST") return reply({ ok: false, error: "POST_ONLY" }, 405);
  if (!(req.headers.get("Authorization") ?? "").startsWith("Bearer ")) return reply({ ok: false, error: "AUTH_REQUIRED" }, 401);
  if (!ADMIN_PASSWORD || req.headers.get("x-admin-password") !== ADMIN_PASSWORD) return reply({ ok: false, error: "ADMIN_AUTHENTICATION_FAILED" }, 401);
  if (!SUPABASE_URL || !SERVICE_KEY) return reply({ ok: false, error: "SERVER_CONFIGURATION_UNAVAILABLE" }, 503);

  try {
    const body = await req.json();
    const cycleId = String(body?.cycle_id ?? "");
    const legId = String(body?.leg_id ?? "");
    const txHash = String(body?.tx_hash ?? "");
    if (!isUuid(cycleId) || !isUuid(legId) || !txHash) return reply({ ok: false, error: "CYCLE_ID_LEG_ID_AND_TX_HASH_REQUIRED" }, 400);

    const leg = await readLeg(cycleId, legId);
    if (!leg) return reply({ ok: false, error: "CYCLE_LEG_NOT_FOUND" }, 404);
    if (String(leg.from_chain).toLowerCase() !== String(leg.to_chain).toLowerCase()) {
      return reply({ ok: false, error: "CROSS_CHAIN_LEG_REQUIRES_TWO_SIDED_RECONCILIATION", source_chain: leg.from_chain, destination_chain: leg.to_chain, database_write: false }, 422);
    }
    const sourceHashes = [leg.tx_hash, leg.source_tx_hash].filter(Boolean).map((x: string) => String(x).toLowerCase());
    if (!sourceHashes.includes(txHash.toLowerCase())) {
      return reply({ ok: false, error: "ONLY_A_HASH_LINKED_TO_THE_LEG_SOURCE_SIDE_CAN_BE_RECONCILED", leg_source_chain: leg.from_chain }, 409);
    }

    const readerUrl = new URL(SUPABASE_URL + "/functions/v1/transaction-settlement-evidence-reader");
    readerUrl.searchParams.set("cycle_id", cycleId);
    readerUrl.searchParams.set("leg_id", legId);
    readerUrl.searchParams.set("tx_hash", txHash);
    const readerResponse = await fetch(readerUrl, {
      method: "GET",
      headers: {
        authorization: req.headers.get("Authorization")!,
        ...(req.headers.get("apikey") ? { apikey: req.headers.get("apikey")! } : {})
      },
      signal: AbortSignal.timeout(45000)
    });
    const readerText = await readerResponse.text();
    let reader: any;
    try { reader = JSON.parse(readerText); } catch { throw new Error("EVIDENCE_READER_RETURNED_INVALID_JSON"); }
    if (!readerResponse.ok || reader?.ok !== true) {
      return reply({ ok: false, stage: "chain_evidence", reader_status: readerResponse.status, reader_result: reader, database_write: false, funds_moved: false }, 422);
    }

    const evidence = reader.evidence ?? {};
    const chain = String(leg.from_chain ?? "").toLowerCase();
    const supported = chain === "solana" || chain === "robinhood";
    if (!supported) return reply({ ok: false, error: "UNSUPPORTED_SOURCE_CHAIN", source_chain: chain, database_write: false }, 422);
    const confirmations = chain === "solana" ? (evidence.finalized ? 1 : 0) : Number(evidence.confirmations ?? 0);
    const chainConfirmed = evidence.finalized === true && evidence.transaction_success === true && confirmations > 0;
    const blockReference = chain === "solana"
      ? (evidence.slot === undefined || evidence.slot === null ? null : String(evidence.slot))
      : (evidence.block_number === undefined || evidence.block_number === null ? null : String(evidence.block_number));

    const rpcResponse = await fetch(SUPABASE_URL + "/rest/v1/rpc/record_chain_settlement_evidence", {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        authorization: "Bearer " + SERVICE_KEY,
        "content-type": "application/json",
        "content-profile": "arbitrage",
        "accept-profile": "arbitrage"
      },
      body: JSON.stringify({
        p_cycle_id: cycleId,
        p_leg_id: legId,
        p_chain: chain,
        p_tx_hash: txHash,
        p_block_reference: blockReference,
        p_confirmations: confirmations,
        p_chain_confirmed: chainConfirmed,
        p_actual_input: evidence.actual_input ?? null,
        p_actual_output: evidence.actual_output ?? null,
        p_amount_tolerance_bps: 50
      }),
      signal: AbortSignal.timeout(20000)
    });
    const rpcText = await rpcResponse.text();
    let stored: any;
    try { stored = JSON.parse(rpcText); } catch { stored = { raw: rpcText.slice(0,500) }; }
    if (!rpcResponse.ok) return reply({ ok: false, stage: "database_reconciliation", database_status: rpcResponse.status, database_result: stored, chain_evidence: evidence, funds_moved: false }, 502);

    return reply({
      ok: true,
      writer: "chain-settlement-reconciliation-writer",
      version: 1,
      cycle_id: cycleId,
      leg_id: legId,
      chain,
      tx_hash: txHash,
      reconciliation: stored,
      evidence_summary: {
        transaction_success: evidence.transaction_success === true,
        chain_confirmed: chainConfirmed,
        confirmations,
        actual_input_observed: evidence.actual_input ?? null,
        actual_output_observed: evidence.actual_output ?? null
      },
      safeguards: {
        expected_amounts_loaded_from_database: true,
        actual_amounts_fetched_server_side_from_chain_reader: true,
        amount_tolerance_bps: 50,
        matched_requires_both_amounts_within_tolerance_and_chain_confirmation: true,
        existing_matched_record_is_immutable: true,
        leg_status_not_changed: true,
        cycle_status_not_changed: true,
        participant_balances_not_changed: true,
        execution_enabled: false,
        signing_enabled: false,
        broadcasting_enabled: false,
        funds_moved: false
      },
      checked_at: new Date().toISOString()
    });
  } catch (e) {
    return reply({ ok: false, writer: "chain-settlement-reconciliation-writer", version: 1, error: e instanceof Error ? e.message : String(e), funds_moved: false }, 502);
  }
});