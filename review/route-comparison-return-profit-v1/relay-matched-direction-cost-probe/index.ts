/// <reference lib="deno.ns" />
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SOL = 792703809;
const RH = 4663;
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const headers = { "content-type": "application/json", "cache-control": "no-store" };

function validRaw(value: string | null): value is string {
  return value !== null && /^\d+$/.test(value) && BigInt(value) > 0n;
}
function pick(obj: any, keys: string[]) {
  if (!obj || typeof obj !== "object") return null;
  const out: Record<string, unknown> = {};
  for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) out[key] = obj[key];
  return Object.keys(out).length ? out : null;
}
function currency(value: any) {
  return value ? pick(value, ["chainId", "address", "symbol", "name", "decimals"]) : null;
}
function feeComponent(value: any) {
  if (!value) return null;
  return {
    amount: value.amount ?? null,
    amountFormatted: value.amountFormatted ?? null,
    amountUsd: value.amountUsd ?? null,
    amountUsdCurrent: value.amountUsdCurrent ?? null,
    percent: value.percent ?? null
  };
}
function feeBreakdown(body: any) {
  const root = body?.data ?? body;
  const details = root?.details ?? body?.details ?? {};
  const fees = details?.fees ?? root?.fees ?? body?.fees ?? null;
  const sponsorship = details?.feeSponsorship ?? root?.feeSponsorship ?? body?.feeSponsorship ?? null;
  const gas = details?.originGas ?? root?.originGas ?? body?.originGas ?? null;
  const components = (v: any) => v ? {
    swap: feeComponent(v.swap),
    execution: feeComponent(v.execution),
    platform: feeComponent(v.platform ?? v.relay),
    app: feeComponent(v.app),
    sponsored: feeComponent(v.sponsored)
  } : null;
  return {
    fee_currency: currency(fees?.currency),
    fee_components: components(fees),
    quoted_fee_components: components(fees?.quoted),
    actual_fee_components: components(fees?.actual),
    fee_sponsorship_quoted: sponsorship?.quoted ?? null,
    fee_sponsorship_actual: sponsorship?.actual ?? null,
    origin_gas: gas ? {
      amount: gas.amount ?? null,
      amountFormatted: gas.amountFormatted ?? null,
      amountUsd: gas.amountUsd ?? null,
      currency: currency(gas.currency),
      payer: gas.payer ?? gas.paidBy ?? null
    } : null,
    quote_details: {
      currency_in: details?.currencyIn ? { ...pick(details.currencyIn, ["amount", "amountFormatted", "amountUsd"]), currency: currency(details.currencyIn.currency) } : null,
      currency_out: details?.currencyOut ? { ...pick(details.currencyOut, ["amount", "amountFormatted", "amountUsd"]), currency: currency(details.currencyOut.currency) } : null,
      rate: details?.rate ?? root?.rate ?? null,
      price_impact: details?.priceImpact ?? root?.priceImpact ?? null,
      time_estimate: details?.timeEstimate ?? root?.timeEstimate ?? null
    }
  };
}
async function quote(direction: "NBD_TO_NBB" | "NBB_TO_NBD", amount: string, key: string) {
  const forward = direction === "NBD_TO_NBB";
  const originChainId = forward ? SOL : RH;
  const destinationChainId = forward ? RH : SOL;
  const originCurrency = forward ? NBD : NBB;
  const destinationCurrency = forward ? NBB : NBD;
  const response = await fetch("https://api.relay.link/quote/v3", {
    method: "POST",
    headers: { "content-type": "application/json", "accept": "application/json", "x-api-key": key },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      user: forward ? SOL_WALLET : RH_WALLET,
      recipient: forward ? RH_WALLET : SOL_WALLET,
      originChainId, destinationChainId, originCurrency, destinationCurrency,
      amount, tradeType: "EXACT_INPUT"
    })
  });
  const body: any = await response.json().catch(() => ({}));
  const details = body?.details ?? body?.data?.details ?? body?.data ?? body;
  const outputCandidates = [
    details?.currencyOut?.amount,
    body?.details?.currencyOut?.amount,
    body?.quote?.currencyOut?.amount,
    body?.details?.amountOut,
    body?.amountOut,
    body?.steps?.flatMap((step: any) => step?.items ?? [])
      ?.map((item: any) => item?.data?.amountOut)?.find((value: any) => value != null)
  ];
  const output = outputCandidates.find((value: any) => value !== undefined && value !== null) ?? null;
  return {
    direction, http_status: response.status,
    quote_found: response.ok && Array.isArray(body?.steps) && body.steps.length > 0 && output !== null,
    request_id: body?.requestId ?? body?.id ?? null,
    input: { chain_id: originChainId, token: forward ? "NBD" : "NBB", token_address: originCurrency, amount_raw: amount },
    output: { chain_id: destinationChainId, token: forward ? "NBB" : "NBD", token_address: destinationCurrency, amount_raw: output === null ? null : String(output) },
    ttl: body?.ttl ?? body?.details?.ttl ?? null,
    observed_at: new Date().toISOString(),
    fee_evidence: feeBreakdown(body),
    error_code: body?.errorCode ?? body?.code ?? body?.error?.code ?? null,
    error: response.ok ? (output === null ? "Relay response did not expose a recognised currencyOut amount." : null)
      : String(body?.message ?? body?.error?.message ?? body?.details ?? JSON.stringify(body)).slice(0, 500)
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET") return Response.json({ ok: false, error: "GET only" }, { status: 405, headers });
  const url = new URL(req.url);
  const nbdAmountRaw = url.searchParams.get("nbd_amount_raw");
  const nbbAmountRaw = url.searchParams.get("nbb_amount_raw");
  if (!validRaw(nbdAmountRaw) || !validRaw(nbbAmountRaw)) {
    return Response.json({
      ok: false, error: "Supply positive integer raw amounts using nbd_amount_raw and nbb_amount_raw.",
      read_only: true, quote_only: true, database_writes: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false
    }, { status: 400, headers });
  }
  const key = Deno.env.get("RELAY_API_KEY");
  if (!key) return Response.json({
    ok: false, error: "RELAY_API_KEY secret is missing.", checker_ran: false,
    read_only: true, quote_only: true, database_writes: false,
    trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false
  }, { status: 503, headers });
  try {
    const started = new Date().toISOString();
    const results = await Promise.all([
      quote("NBD_TO_NBB", nbdAmountRaw, key),
      quote("NBB_TO_NBD", nbbAmountRaw, key)
    ]);
    return Response.json({
      ok: true, checker: "relay-matched-direction-cost-probe", version: 1,
      provider: "Relay", endpoint: "/quote/v3", started_at: started, finished_at: new Date().toISOString(),
      read_only: true, quote_only: true, database_writes: false, transaction_payloads_requested: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false,
      amounts_are_user_supplied: true,
      comparability_note: "Caller must choose NBD and NBB exact-input raw amounts representing the same independently verified USD notional. This probe does not infer parity or claim the amounts are economically matched.",
      directions: results,
      net_profit_verified: false,
      note: "Only quote endpoints were called. No transaction payload was requested, constructed, signed, approved, broadcast, submitted, or stored."
    }, { headers });
  } catch (error) {
    return Response.json({
      ok: false, checker: "relay-matched-direction-cost-probe", version: 1,
      read_only: true, quote_only: true, database_writes: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false,
      error: error instanceof Error ? error.message : String(error)
    }, { status: 502, headers });
  }
});
