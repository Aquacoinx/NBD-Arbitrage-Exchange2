import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BASE = URL + "/rest/v1/";

function out(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

async function rpc(name: string, body: unknown) {
  const r = await fetch(BASE + "rpc/" + name, {
    method: "POST",
    headers: {
      apikey: KEY,
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json",
      "Accept-Profile": "arbitrage",
      "Content-Profile": "arbitrage"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const data = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, data };
}

async function probeProviderCircuits() {
  const gate = await rpc("provider_admission_gate", {});
  if (!gate.ok || !gate.data) {
    return { attempted: false, reason: "provider_circuit_gate_unavailable", status: gate.status };
  }
  if (gate.data.admitted === true) {
    return { attempted: false, reason: "all_required_providers_healthy" };
  }
  const blockers = Array.isArray(gate.data.blockers) ? gate.data.blockers : [];
  const shouldProbe = blockers.some((item: any) => {
    if (item?.state === "half_open") return true;
    if (item?.state !== "closed") return false;
    const at = item?.last_success_at ? Date.parse(item.last_success_at) : NaN;
    return !Number.isFinite(at) || Date.now() - at >= 240000;
  });
  if (!shouldProbe) {
    return { attempted: false, reason: "provider_circuit_cooldown_active", blockers };
  }
  const probeKey = crypto.randomUUID();
  const lease = await rpc("claim_provider_health_probe", {
    p_probe_key: probeKey,
    p_ttl_seconds: 120
  });
  if (!lease.ok || lease.data?.claimed !== true) {
    return { attempted: false, reason: lease.data?.reason || "provider_probe_lease_unavailable" };
  }
  try {
    const r = await fetch(URL + "/functions/v1/round-cycle-diagnostic-quote-audit?amount_usdc=0.30", {
      method: "GET",
      headers: { apikey: KEY, Authorization: "Bearer " + KEY },
      signal: AbortSignal.timeout(90000)
    });
    const data = await r.json().catch(() => null);
    return {
      attempted: true,
      ok: r.ok && data?.market_valuation_ok === true,
      http_status: r.status,
      market_valuation_ok: data?.market_valuation_ok === true,
      diagnostic_status: data?.status ?? null,
      provider_blockers: blockers,
      read_only: true,
      signing_enabled: false,
      broadcasting_enabled: false,
      funds_moved: false
    };
  } catch (e) {
    return {
      attempted: true,
      ok: false,
      error: e instanceof Error ? e.message : "provider_health_probe_failed",
      provider_blockers: blockers,
      read_only: true,
      funds_moved: false
    };
  } finally {
    await rpc("release_provider_health_probe", { p_probe_key: probeKey });
  }
}

async function rest(path: string, method = "GET", body?: unknown) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      apikey: KEY,
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json",
      "Accept-Profile": "arbitrage",
      "Content-Profile": "arbitrage",
      ...(method === "POST" ? { Prefer: "return=minimal" } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const data = method === "GET" ? await r.json().catch(() => null) : null;
  return { ok: r.ok, status: r.status, data };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return out({ ok: false, error: "POST_required" }, 405);
  try {
    const tsText = req.headers.get("x-scheduler-timestamp") || "";
    const signature = req.headers.get("x-scheduler-signature") || "";
    if (!/^\d{10}$/.test(tsText) || !/^[0-9a-f]{64}$/i.test(signature)) {
      return out({ ok: false, error: "scheduler_signature_headers_required" }, 401);
    }

    const verified = await rpc("verify_return_scheduler_signature", {
      p_timestamp: Number(tsText),
      p_signature: signature
    });
    if (!verified.ok || verified.data !== true) {
      return out({ ok: false, error: "invalid_or_replayed_scheduler_signature" }, 401);
    }

    const tick = await rpc("run_return_cycle_scheduler_tick", {});
    if (!tick.ok) return out({ ok: false, error: "scheduler_tick_failed", status: tick.status }, 502);
    const providerHealthProbe = await probeProviderCircuits();

    const work = await rpc("get_return_cycle_batch_worklist", { p_limit: 10 });
    if (!work.ok || !work.data?.ok) {
      return out({ ok: false, error: "return_worklist_unavailable", status: work.status, detail: work.data }, 502);
    }

    const status = work.data.scheduler_status;
    const headBatch = work.data.head_batch;
    let readinessReport: any = null;
    let readinessLog: any = null;
    if (headBatch?.batch_id) {
      const readiness = await rpc("get_round_cycle_batch_readiness_report", {
        p_batch_id: headBatch.batch_id
      });
      if (!readiness.ok || !readiness.data?.ok) {
        return out({
          ok: false,
          error: "batch_readiness_report_failed",
          status: readiness.status,
          detail: readiness.data,
          trading_started: false,
          execution_authorized: false,
          funds_moved: false
        }, 502);
      }
      readinessReport = readiness.data;
      readinessLog = await rest("round_cycle_batch_readiness_reports", "POST", {
        batch_id: headBatch.batch_id,
        readiness_status: readinessReport.readiness_status || "blocked",
        blockers: Array.isArray(readinessReport.blockers) ? readinessReport.blockers : [],
        report: readinessReport
      });
      if (!readinessLog.ok) {
        return out({
          ok: false,
          error: "batch_readiness_report_logging_failed",
          status: readinessLog.status,
          trading_started: false,
          execution_authorized: false,
          funds_moved: false
        }, 502);
      }
    }

    if (status !== "ready_for_individual_profit_checks") {
      return out({
        ok: true,
        scheduler_status: status,
        reason: work.data.reason || null,
        readiness_report: readinessReport,
        participant_checks_started: 0,
        trading_started: false,
        execution_authorized: false,
        funds_moved: false,
        provider_health_probe: providerHealthProbe,
        tick: tick.data
      });
    }

    const batch = work.data.head_batch;
    const participants = Array.isArray(batch?.participants) ? batch.participants : [];
    if (!batch?.batch_id || participants.length === 0) {
      return out({ ok: true, scheduler_status: "empty_ready_batch", participant_checks_started: 0, trading_started: false });
    }

    const cutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const recent = await rest(
      "return_cycle_participant_gate_runs?batch_id=eq." + encodeURIComponent(batch.batch_id) +
      "&created_at=gte." + encodeURIComponent(cutoff) + "&select=queue_id,created_at&order=created_at.desc"
    );
    if (!recent.ok) return out({ ok: false, error: "recent_participant_check_lookup_failed", status: recent.status }, 502);

    const checked = new Set((Array.isArray(recent.data) ? recent.data : []).map((x: any) => x.queue_id));
    const pending = participants.filter((x: any) => x.queue_id && !checked.has(x.queue_id)).slice(0, 2);

    const results = await Promise.all(pending.map(async (member: any) => {
      const url = URL + "/functions/v1/return-cycle-participant-profit-gate?queue_id=" + encodeURIComponent(member.queue_id);
      let gate: any;
      let httpStatus = 0;
      try {
        const r = await fetch(url, {
          method: "GET",
          headers: {
            apikey: KEY,
            Authorization: "Bearer " + KEY,
            "x-internal-scheduler": "return-cycle-scheduler-worker"
          },
          signal: AbortSignal.timeout(155000)
        });
        httpStatus = r.status;
        gate = await r.json().catch(() => ({ ok: false, error: "gate_response_not_json" }));
      } catch (e) {
        gate = { ok: false, error: e instanceof Error ? e.message : "participant_gate_request_failed" };
      }
      const row = {
        batch_id: batch.batch_id,
        queue_id: member.queue_id,
        decision: typeof gate?.decision === "string" ? gate.decision : "WAIT",
        gate_result: { http_status: httpStatus, result: gate, read_only: true, execution_authorized: false }
      };
      return row;
    }));

    if (results.length > 0) {
      const saved = await rest("return_cycle_participant_gate_runs", "POST", results);
      if (!saved.ok) {
        return out({ ok: false, error: "participant_gate_result_logging_failed", status: saved.status, checks_completed: results.length, trading_started: false }, 502);
      }
    }

    return out({
      ok: true,
      scheduler_status: "individual_profit_checks_recorded",
      batch_id: batch.batch_id,
      batch_number: batch.batch_number,
      participants_in_batch: participants.length,
      participant_checks_started: results.length,
      participants_still_to_check: Math.max(0, participants.length - checked.size - results.length),
      results: results.map(x => ({ queue_id: x.queue_id, decision: x.decision, http_status: x.gate_result.http_status })),
      readiness_report: readinessReport,
      check_policy: "oldest_fifo_batch_only; maximum_two_new_participant_checks_per_tick; five_minute_freshness",
      trading_started: false,
      execution_authorized: false,
      participant_funds_moved: false,
      central_wallet_funds_moved: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      swaps_enabled: false,
      provider_health_probe: providerHealthProbe,
      tick: tick.data
    });
  } catch (e) {
    return out({
      ok: false,
      error: e instanceof Error ? e.message : "unexpected_scheduler_error",
      trading_started: false,
      execution_authorized: false,
      funds_moved: false
    }, 500);
  }
});