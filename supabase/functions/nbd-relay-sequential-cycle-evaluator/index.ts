import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure } from "../_shared/admin-auth.ts";

const SOL = 792703809;
const RH = 4663;
const SW = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RW = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const DECIMALS = { USDC: 6, NBD: 6, NBB: 18, USDG: 6 };
const headers = { "content-type": "application/json", "cache-control": "no-store" };

function rawUnits(amount: string, decimals: number): string {
  const [whole, fraction = ""] = amount.split(".");
  return (BigInt(whole || "0") * (10n ** BigInt(decimals)) +
    BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

function extractOutput(body: any): string | null {
  const candidates = [
    body?.details?.currencyOut?.amount,
    body?.quote?.currencyOut?.amount,
    body?.details?.amountOut,
    body?.amountOut,
    body?.steps?.flatMap((s: any) => s?.items ?? [])
      ?.map((i: any) => i?.data?.amountOut)?.find((v: any) => v != null)
  ];
  const value = candidates.find((v) => v !== undefined && v !== null);
  return value == null ? null : String(value);
}


function pick(obj: any, keys: string[]) {
  if (!obj || typeof obj !== "object") return null;
  const out: any = {};
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) out[key] = obj[key];
  }
  return Object.keys(out).length ? out : null;
}

function relayBreakdown(body: any) {
  const details = body?.details ?? body?.data?.details ?? {};
  const root = body?.data ?? body;
  const route = details?.route ?? root?.route ?? body?.route ?? null;
  const fees = details?.fees ?? root?.fees ?? body?.fees ?? null;
  const amountKeys = ["amount", "amountFormatted", "amountUsd", "amountUsdCurrent", "minimumAmount"];
  const currencyKeys = ["chainId", "address", "symbol", "name", "decimals"];
  const amountSummary = (v: any) => v && typeof v === "object" ? {
    currency: pick(v.currency, currencyKeys),
    ...pick(v, amountKeys)
  } : null;
  const routeSide = (v: any) => v ? {
    inputCurrency: amountSummary(v.inputCurrency),
    outputCurrency: amountSummary(v.outputCurrency),
    router: v.router ?? null
  } : null;
  const feePhase = (v: any) => v ? {
    swap: pick(v.swap, ["usd", "percent"]),
    execution: pick(v.execution, ["usd", "percent"]),
    platform: pick(v.platform ?? v.relay, ["usd", "percent"]),
    app: pick(v.app, ["usd", "percent"]),
    sponsored: pick(v.sponsored, ["usd", "percent"])
  } : null;
  const steps = Array.isArray(body?.steps) ? body.steps : Array.isArray(root?.steps) ? root.steps : [];
  return {
    currency_in: amountSummary(details?.currencyIn ?? root?.currencyIn),
    currency_out: amountSummary(details?.currencyOut ?? root?.currencyOut),
    rate: details?.rate ?? root?.rate ?? null,
    price_impact: details?.priceImpact ?? root?.priceImpact ?? null,
    fees_currency: pick(fees?.currency, currencyKeys),
    fees_quoted: feePhase(fees?.quoted),
    fees_actual: feePhase(fees?.actual),
    route_quoted: route?.quoted ? {
      origin: routeSide(route.quoted.origin),
      destination: routeSide(route.quoted.destination)
    } : null,
    route_actual: route?.actual ? {
      origin: routeSide(route.actual.origin),
      destination: routeSide(route.actual.destination)
    } : null,
    step_kinds: steps.map((step: any, index: number) => ({
      index,
      id: step?.id ?? null,
      kind: step?.kind ?? step?.type ?? null,
      item_count: Array.isArray(step?.items) ? step.items.length : 0
    }))
  };
}

async function quote(label: string, from: any, to: any, amount: string) {
  const key = Deno.env.get("RELAY_API_KEY");
  if (!key) throw new Error("RELAY_API_KEY secret is missing.");
  const response = await fetch("https://api.relay.link/quote/v3", {
    method: "POST",
    headers: { "content-type": "application/json", "accept": "application/json", "x-api-key": key },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      user: from.chain === SOL ? SW : RW,
      recipient: to.chain === SOL ? SW : RW,
      originChainId: from.chain,
      destinationChainId: to.chain,
      originCurrency: from.address,
      destinationCurrency: to.address,
      amount,
      tradeType: "EXACT_INPUT"
    })
  });
  const body: any = await response.json().catch(() => ({}));
  const steps = Array.isArray(body?.steps) ? body.steps.length : 0;
  const output = extractOutput(body);
  let snapshotStorage: any = { attempted: false, stored: false };
  if (response.ok && steps > 0 && output !== null && from.chain !== to.chain) {
    snapshotStorage = { attempted: true, stored: false };
    try {
      const supabaseUrl = Deno.env.get("SUPABASE_URL");
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!supabaseUrl || !serviceKey) throw new Error("Supabase server credentials are unavailable.");
      const digestBytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(body))
      );
      const digest = Array.from(new Uint8Array(digestBytes))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      const rawRequestId = body?.requestId ?? body?.id ?? null;
      const relayRequestId = typeof rawRequestId === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(rawRequestId) ? rawRequestId : null;
      const rpcResponse = await fetch(
        `${supabaseUrl}/rest/v1/rpc/store_relay_quote_snapshot`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "apikey": serviceKey,
            "authorization": `Bearer ${serviceKey}`
          },
          body: JSON.stringify({
            p_quote_reference: `relay-v3:${crypto.randomUUID()}`,
            p_relay_request_id: relayRequestId,
            p_origin_chain_id: from.chain,
            p_destination_chain_id: to.chain,
            p_input_token_address: from.address,
            p_output_token_address: to.address,
            p_input_amount_raw: amount,
            p_output_amount_raw: output,
            p_quote_payload_sha256: digest
          })
        }
      );
      const rpcBody = await rpcResponse.json().catch(() => null);
      if (!rpcResponse.ok) {
        throw new Error(`Quote registry returned HTTP ${rpcResponse.status}: ${JSON.stringify(rpcBody).slice(0, 300)}`);
      }
      snapshotStorage = { attempted: true, stored: true, result: rpcBody };
    } catch (storageError) {
      snapshotStorage = {
        attempted: true,
        stored: false,
        error: storageError instanceof Error ? storageError.message : String(storageError)
      };
    }
  }
  return {
    label,
    http_status: response.status,
    quote_found: response.ok && steps > 0 && output !== null,
    input_amount_raw: amount,
    output_amount_raw: output,
    steps,
    relay_breakdown: relayBreakdown(body),
    request_id: body?.requestId ?? body?.id ?? null,
    snapshot_storage: snapshotStorage,
    error_code: body?.errorCode ?? body?.code ?? body?.error?.code ?? null,
    error: response.ok ? (output === null ? "Relay returned no recognised output amount." : null)
      : String(body?.message ?? body?.error?.message ?? body?.details ?? JSON.stringify(body)).slice(0, 500),
    _output: response.ok && steps > 0 && output !== null ? output : null
  };
}

Deno.serve(async (req: Request) => {
  const authFailure = await adminAuthFailure(req);
  if (authFailure) return authFailure;
  if (req.method !== "GET") return new Response(JSON.stringify({ ok:false, error:"GET only" }), { status:405, headers });
  const started = new Date().toISOString();
  try {
    if (!Deno.env.get("RELAY_API_KEY")) throw new Error("RELAY_API_KEY secret is missing.");
    const assets: any = {
      USDC: { chain: SOL, address: USDC, decimals: DECIMALS.USDC },
      NBD_SOL: { chain: SOL, address: NBD, decimals: DECIMALS.NBD },
      NBB: { chain: RH, address: NBB, decimals: DECIMALS.NBB },
      USDG: { chain: RH, address: USDG, decimals: DECIMALS.USDG }
    };
    const legs: any[] = [];
    let currentAmount = rawUnits("5", DECIMALS.USDC);
    let currentAsset = "USDC";
    const route = [
      ["Cycle 1 / USDC → NBD", "NBD_SOL"],
      ["Cycle 1 / NBD → NBB", "NBB"],
      ["Cycle 1 / NBB → USDG", "USDG"],
      ["Cycle 2 / USDG → NBB", "NBB"],
      ["Cycle 2 / NBB → NBD", "NBD_SOL"],
      ["Cycle 2 / NBD → USDC", "USDC"]
    ];
    for (const [label, nextAsset] of route) {
      const result = await quote(label, assets[currentAsset], assets[nextAsset], currentAmount);
      const { _output, ...visible } = result;
      legs.push({ from: currentAsset, to: nextAsset, ...visible });
      if (!_output) break;
      currentAmount = _output;
      currentAsset = nextAsset;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    const cycle1Complete = legs.length >= 3 && legs.slice(0,3).every((x) => x.quote_found);
    const cycle2Complete = legs.length === 6 && legs.slice(3,6).every((x) => x.quote_found);
    const finalRaw = cycle2Complete ? legs[5].output_amount_raw : null;
    const finalUsdc = finalRaw ? Number(finalRaw) / 1_000_000 : null;
    return new Response(JSON.stringify({
      ok: true,
      evaluator: "nbd_relay_sequential_cycle_evaluator",
      version: 3,
      provider: "Relay",
      endpoint: "/quote/v3",
      started_at: started,
      finished_at: new Date().toISOString(),
      read_only: false,
      evidence_persistence: true,
      quote_only: true,
      trading_enabled: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      approvals_enabled: false,
      start_amount: { asset: "USDC", amount: "5.00", raw: rawUnits("5",6) },
      sequential_amount_chaining: true,
      diagnostics: "Relay v3 details: currency in/out, rate, price impact, quoted/actual fees and route sides are captured where supplied. Transaction payloads are excluded.",
      legs,
      cycle1: {
        route: "USDC → NBD → NBB → USDG",
        complete: cycle1Complete,
        ending_asset: cycle1Complete ? "USDG" : null,
        ending_amount_raw: cycle1Complete ? legs[2].output_amount_raw : null,
        ending_amount: cycle1Complete ? Number(legs[2].output_amount_raw) / 1_000_000 : null
      },
      cycle2: {
        route: "USDG → NBB → NBD → USDC",
        started_with_cycle1_output: cycle1Complete,
        complete: cycle2Complete,
        ending_asset: cycle2Complete ? "USDC" : null,
        ending_amount_raw: cycle2Complete ? finalRaw : null,
        ending_amount: finalUsdc
      },
      full_loop: {
        complete: cycle2Complete,
        starting_usdc: 5,
        ending_usdc: finalUsdc,
        gross_pnl_usdc: finalUsdc === null ? null : finalUsdc - 5,
        gross_return_pct: finalUsdc === null ? null : ((finalUsdc / 5) - 1) * 100,
        net_profit_verified: false,
        note: "Gross quote comparison only. No verified deduction of all network, provider, protocol, platform, gas, slippage, or settlement costs."
      },
      route_failure: legs.find((x) => !x.quote_found) ?? null,
      note: "Every leg uses the immediately preceding Relay output amount. Quotes only; no transaction, approval, signature, broadcast, or swap was created."
    }), { headers });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      evaluator: "nbd_relay_sequential_cycle_evaluator",
      read_only: false,
      evidence_persistence: true,
      quote_only: true,
      trading_enabled: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      error: error instanceof Error ? error.message : String(error)
    }), { headers });
  }
});