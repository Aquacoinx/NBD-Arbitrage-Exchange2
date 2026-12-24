import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const H = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-admin-password",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function out(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: H });
}

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function evaluate(p: any, targetBps: number) {
  const blockers: string[] = [];
  const checks: Record<string, boolean> = {};

  const legs = Array.isArray(p?.legs) ? p.legs : [];
  const expected = [
    "entry_usdc_to_nbd", "entry_nbd_to_nbb", "entry_nbb_to_usdg",
    "return_usdg_to_nbb", "return_nbb_to_nbd", "return_nbd_to_usdc"
  ];
  const legMap = new Map(legs.map((x: any) => [x?.id, x]));
  checks.six_distinct_route_legs = legs.length === 6 && expected.every((id, i) => legMap.has(id) && legs[i]?.id === id);
  if (!checks.six_distinct_route_legs) blockers.push("The route does not contain all six expected legs in the required order.");

  checks.all_leg_quotes_traceable = checks.six_distinct_route_legs && expected.every(id => {
    const q: any = legMap.get(id);
    return q?.quote_verified === true && typeof q?.route_id === "string" || q?.quote_verified === true && typeof q?.request_id === "string";
  });
  if (!checks.all_leg_quotes_traceable) blockers.push("At least one leg lacks a verified, traceable quote identifier.");

  checks.amount_continuity = p?.checks?.amount_continuity_verified === true;
  if (!checks.amount_continuity) blockers.push("Amounts do not form a verified continuous six-leg path.");

  const cost = p?.cost_audit;
  checks.all_in_costs_verified = cost?.all_in_costs_confirmed === true &&
    Array.isArray(cost?.legs) && cost.legs.length === 6 &&
    cost.legs.every((x: any) => x?.cost_confirmation === "VERIFIED");
  if (!checks.all_in_costs_verified) blockers.push("All-in costs are not independently confirmed for every leg.");

  const valuation = p?.valuation_gates;
  checks.approved_curve_sources_verified =
    valuation?.nbd?.ok === true &&
    valuation?.nbd?.source === "Meteora DBC bonding curve only" &&
    valuation?.nbb_usdg?.ok === true &&
    valuation?.nbb_usdg?.source === "PonsFamily launchpad only" &&
    valuation?.leg2_nbd_to_nbb?.verified === true &&
    valuation?.leg5_nbb_to_nbd?.verified === true;
  if (!checks.approved_curve_sources_verified) blockers.push("Approved curve evidence or cross-market amount linkage is missing: USDC/NBD must use Meteora DBC, NBB/USDG must use PonsFamily, and Legs 2 and 5 must match both adjacent curve quotes in exact raw units. Independent market references and pre-launch volume are not required.");

  checks.pons_minimum_outputs_protected = ["entry_nbb_to_usdg", "return_usdg_to_nbb"].every(id => {
    const q: any = legMap.get(id);
    try { return q && BigInt(String(q.min_output_raw ?? "0")) > 0n; } catch { return false; }
  });
  if (!checks.pons_minimum_outputs_protected) blockers.push("Pons legs still use zero minimum output; execution-price protection is not established.");

  const recovery = p?.recovery_verification;
  checks.recovery_route_independently_verified =
    recovery?.status === "independently_verified" &&
    recovery?.settlement_confirmed === true &&
    recovery?.principal_recovered_raw !== undefined &&
    recovery?.source_transaction_hash &&
    recovery?.destination_transaction_hash &&
    recovery?.verified_at &&
    recovery?.independent_verifier;
  if (!checks.recovery_route_independently_verified) blockers.push("No independently verified recovery and settlement evidence is attached to the route. A quote or stored recovery-path description is not proof of recovery.");

  const cycle = p?.diagnostic_cycle;
  const bonus = p?.central_wallet_nbd_bonus;
  const start = num(cycle?.starting_usdc);
  const final = num(cycle?.final_usdc_after_bonus ?? cycle?.indicative_final_usdc);
  const returnBps = start !== null && start > 0 && final !== null ? ((final - start) / start) * 10000 : null;
  checks.route_return_meets_target = returnBps !== null && returnBps >= targetBps && returnBps <= 500;
  if (!checks.route_return_meets_target) blockers.push("Final USDC value after the separately itemized central-wallet NBD bonus and verified costs does not meet the selected 2-5% target.");

  checks.central_wallet_bonus_separately_verified =
    bonus?.verified === true &&
    bonus?.separate_from_arbitrage_pnl === true &&
    bonus?.funded_from_verified_inventory === true &&
    bonus?.exact_dbc_bonus_quote_verified === true;
  if (!checks.central_wallet_bonus_separately_verified) blockers.push("Central-wallet NBD bonus is not separately sized, inventory-verified and valued through an exact-size Meteora DBC sell quote.");

  checks.preflight_quotes_present = p?.ok === true && p?.checks?.all_six_quotes_present === true;
  if (!checks.preflight_quotes_present) blockers.push("The underlying six-leg preflight did not complete successfully.");

  const ready = Object.values(checks).every(Boolean) && blockers.length === 0;
  return {
    status: ready ? "READY_FOR_SEPARATE_AUTHORIZATION_REVIEW" : "BLOCKED_NOT_READY",
    ready_for_execution: false,
    checks,
    blockers,
    quoted_return_bps: returnBps === null ? null : Number(returnBps.toFixed(2)),
    requested_minimum_return_bps: targetBps,
    important: "This gate is read-only. Even a future passing result is not permission to trade, approve tokens, sign, broadcast, transfer, swap or pay out."
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "GET") return out({ ok: false, error: "GET only", read_only: true }, 405);

  const expectedPassword = Deno.env.get("NBD_ADMIN_PASSWORD") ?? "";
  const suppliedPassword = req.headers.get("x-admin-password") ?? "";
  if (!expectedPassword || suppliedPassword !== expectedPassword) {
    return out({ ok: false, error: "Unauthorized", read_only: true }, 401);
  }

  const base = Deno.env.get("SUPABASE_URL") ?? "";
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!base || !service) return out({ ok: false, error: "Server configuration unavailable", read_only: true }, 503);

  const u = new URL(req.url);
  const amount = Number(u.searchParams.get("amount_usdc") ?? "0.30");
  const targetBps = Number(u.searchParams.get("target_profit_bps") ?? "200");
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) {
    return out({ ok: false, error: "amount_usdc must be >0 and <=1000", read_only: true }, 400);
  }
  if (!Number.isInteger(targetBps) || targetBps < 200 || targetBps > 500) {
    return out({ ok: false, error: "target_profit_bps must be an integer from 200 to 500", read_only: true }, 400);
  }

  try {
    const url = new URL(base + "/functions/v1/round-cycle-diagnostic-quote-audit");
    url.searchParams.set("amount_usdc", String(amount));
    url.searchParams.set("target_profit_bps", String(targetBps));
    const response = await fetch(url, {
      method: "GET",
      headers: { apikey: service, Authorization: "Bearer " + service, Accept: "application/json" },
      signal: AbortSignal.timeout(110000)
    });
    const raw = await response.text();
    let preflight: any = null;
    try { preflight = JSON.parse(raw); } catch { }
    if (!response.ok || !preflight) {
      return out({
        ok: false,
        gate: "round_cycle_route_readiness_gate",
        version: 1,
        status: "BLOCKED_PREFLIGHT_UNAVAILABLE",
        read_only: true,
        preflight_http_status: response.status,
        detail: raw.slice(0, 1200),
        ready_for_execution: false,
        execution_authorized: false
      }, 502);
    }

    const result = evaluate(preflight, targetBps);
    return out({
      ok: true,
      gate: "round_cycle_route_readiness_gate",
      version: 1,
      read_only: true,
      amount_usdc: amount,
      preflight_version: preflight.version ?? null,
      preflight_ok: preflight.ok === true,
      status: result.status,
      ready_for_execution: false,
      execution_authorized: false,
      trading_enabled: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      approvals_enabled: false,
      swaps_enabled: false,
      funds_moved: false,
      checks: result.checks,
      quoted_return_bps: result.quoted_return_bps,
      requested_minimum_return_bps: result.requested_minimum_return_bps,
      blockers: result.blockers,
      valuation_gates: preflight.valuation_gates ?? null,
      cost_audit: preflight.cost_audit ?? null,
      diagnostic_cycle: preflight.diagnostic_cycle ?? null,
      recovery_verification: preflight.recovery_verification ?? null,
      important: result.important,
      checked_at: new Date().toISOString()
    });
  } catch (e) {
    return out({
      ok: false,
      gate: "round_cycle_route_readiness_gate",
      version: 1,
      status: "BLOCKED_GATE_CHECK_FAILED",
      read_only: true,
      ready_for_execution: false,
      execution_authorized: false,
      error: e instanceof Error ? e.message : String(e)
    }, 500);
  }
});
