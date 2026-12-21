/// <reference lib="deno.ns" />
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SOL = 792703809;
const RH = 4663;
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "content-type": "application/json",
  "cache-control": "no-store"
};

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
  return value ? pick(value, ["chainId", "chain_id", "address", "mint", "symbol", "name", "decimals"]) : null;
}
function findDestinationCurrency(root: any, chainId: number, address: string) {
  const found: any[] = [];
  const seen = new Set<any>();
  const walk = (value: any, depth: number) => {
    if (!value || typeof value !== "object" || depth > 12 || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.slice(0, 30).forEach((item) => walk(item, depth + 1));
      return;
    }
    const chain = value.chainId ?? value.chain_id ?? value.chainID;
    const token = value.address ?? value.mint ?? value.tokenAddress ?? value.token_address ??
      value.currencyAddress ?? value.currency_address;
    if (chain !== undefined && token !== undefined) {
      found.push({ chainId: Number(chain), address: String(token), symbol: value.symbol ?? value.ticker ?? null,
        decimals: value.decimals ?? value.tokenDecimals ?? value.token_decimals ?? null });
    }
    for (const child of Object.values(value)) walk(child, depth + 1);
  };
  walk(root, 0);
  return found.find((item) => item.chainId === chainId &&
    item.address.toLowerCase() === address.toLowerCase()) ?? null;
}
function feeComponent(value: any) {
  if (!value || typeof value !== "object") return null;
  return {
    amount: value.amount ?? null,
    amountFormatted: value.amountFormatted ?? null,
    amountUsd: value.amountUsd ?? value.usd ?? null,
    amountUsdCurrent: value.amountUsdCurrent ?? null,
    percent: value.percent ?? null,
    payer: value.payer ?? value.paidBy ?? null
  };
}
function feeBreakdown(body: any) {
  const root = body?.data ?? body;
  const details = root?.details ?? body?.details ?? {};
  const fees = details?.fees ?? root?.fees ?? body?.fees ?? null;
  const sponsorship = details?.feeSponsorship ?? root?.feeSponsorship ?? body?.feeSponsorship ?? null;
  const gas = details?.originGas ?? root?.originGas ?? body?.originGas ?? null;
  const components = (value: any) => value ? {
    swap: feeComponent(value.swap),
    execution: feeComponent(value.execution),
    platform: feeComponent(value.platform ?? value.relay),
    app: feeComponent(value.app),
    sponsored: feeComponent(value.sponsored)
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
      amountUsd: gas.amountUsd ?? gas.usd ?? null,
      currency: currency(gas.currency),
      payer: gas.payer ?? gas.paidBy ?? gas.sponsoredBy ?? null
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
    details?.currencyOut?.amount, body?.details?.currencyOut?.amount,
    body?.quote?.currencyOut?.amount, body?.details?.amountOut, body?.amountOut,
    ...(Array.isArray(body?.steps) ? body.steps.flatMap((step: any) =>
      (step?.items ?? []).map((item: any) => item?.data?.amountOut)) : [])
  ];
  const output = outputCandidates.find((value: any) => value !== undefined && value !== null) ?? null;
  const requestId = body?.requestId ?? body?.quoteId ?? body?.id ?? null;
  const destinationIdentity = findDestinationCurrency(body, destinationChainId, destinationCurrency);
  const steps = Array.isArray(body?.steps) ? body.steps.length : 0;
  const quoteFound = response.ok && steps > 0 && output !== null &&
    typeof requestId === "string" && requestId.length > 0 && destinationIdentity !== null;
  return {
    direction, http_status: response.status,
    quote_found: quoteFound,
    request_id: requestId,
    input: { chain_id: originChainId, token: forward ? "NBD" : "NBB", token_address: originCurrency, amount_raw: amount },
    output: { chain_id: destinationChainId, token: forward ? "NBB" : "NBD", token_address: destinationCurrency,
      amount_raw: output === null ? null : String(output), identity_verified: destinationIdentity !== null,
      reported_currency: destinationIdentity },
    ttl: body?.ttl ?? body?.details?.ttl ?? null,
    observed_at: new Date().toISOString(),
    fee_evidence: feeBreakdown(body),
    steps_found: steps,
    error_code: body?.errorCode ?? body?.code ?? body?.error?.code ?? null,
    error: response.ok ? (!requestId ? "Relay response did not expose a request identifier." :
      !destinationIdentity ? "Relay response did not expose the expected destination chain and token identity." :
      output === null ? "Relay response did not expose a recognised currencyOut amount." : null)
      : String(body?.message ?? body?.error?.message ?? body?.details ?? JSON.stringify(body)).slice(0, 500)
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET") return Response.json({ ok: false, error: "GET only", read_only: true }, { status: 405, headers });
  const url = new URL(req.url);
  const nbdAmountRaw = url.searchParams.get("nbd_amount_raw");
  const nbbAmountRaw = url.searchParams.get("nbb_amount_raw");
  if (!validRaw(nbdAmountRaw) || !validRaw(nbbAmountRaw)) {
    return Response.json({
      ok: false, error: "Supply positive integer raw amounts using nbd_amount_raw and nbb_amount_raw.",
      read_only: true, quote_only: true, database_writes: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false,
      swaps_enabled: false, transfers_enabled: false, payouts_enabled: false, funds_moved: false
    }, { status: 400, headers });
  }
  const key = Deno.env.get("RELAY_API_KEY");
  if (!key) return Response.json({
    ok: false, error: "RELAY_API_KEY secret is missing.", checker_ran: false,
    read_only: true, quote_only: true, database_writes: false,
    trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false,
    swaps_enabled: false, transfers_enabled: false, payouts_enabled: false, funds_moved: false
  }, { status: 503, headers });
  try {
    const started = new Date().toISOString();
    const results = await Promise.all([
      quote("NBD_TO_NBB", nbdAmountRaw, key),
      quote("NBB_TO_NBD", nbbAmountRaw, key)
    ]);
    const bothQuotesVerified = results.length === 2 && results.every((result) => result.quote_found);
    return Response.json({
      ok: bothQuotesVerified, checker: "relay-matched-direction-cost-probe", version: 2,
      provider: "Relay", endpoint: "/quote/v3", started_at: started, finished_at: new Date().toISOString(),
      read_only: true, quote_only: true, database_writes: false, transaction_payloads_requested: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false,
      swaps_enabled: false, transfers_enabled: false, payouts_enabled: false, funds_moved: false,
      amounts_are_user_supplied: true,
      comparability_note: "Caller must choose NBD and NBB exact-input raw amounts representing the same independently verified USD notional. This probe does not infer parity or claim the amounts are economically matched.",
      directions: results, both_quotes_verified: bothQuotesVerified,
      net_profit_verified: false,
      note: "Only Relay quote endpoints were called. No transaction payload was requested, constructed, signed, approved, broadcast, submitted, or stored."
    }, { headers });
  } catch (error) {
    return Response.json({
      ok: false, checker: "relay-matched-direction-cost-probe", version: 2,
      read_only: true, quote_only: true, database_writes: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false, approvals_enabled: false,
      swaps_enabled: false, transfers_enabled: false, payouts_enabled: false, funds_moved: false,
      error: error instanceof Error ? error.message : String(error)
    }, { status: 502, headers });
  }
});
