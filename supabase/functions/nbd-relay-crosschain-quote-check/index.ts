import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SOLANA_CHAIN_ID = 792703809;
const ROBINHOOD_CHAIN_ID = 4663;
const SOLANA_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const ROBINHOOD_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const NBD_MINT = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB_TOKEN = "0xfc786a3d29753aea901020c628e57354a1361690";
const HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "GET, OPTIONS"
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: HEADERS });

function decimalToRaw(value: string, decimals: number): string {
  if (!/^\\d+(\\.\\d+)?$/.test(value)) throw new Error("INVALID_DECIMAL_AMOUNT");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error("AMOUNT_EXCEEDS_TOKEN_DECIMALS");
  return (BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

function rawToDecimal(raw: string, decimals: number): string {
  const n = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = n / base;
  const fraction = (n % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

function extractOutput(body: any): string | null {
  const candidates = [
    body?.details?.currencyOut?.amount,
    body?.quote?.currencyOut?.amount,
    body?.details?.amountOut,
    body?.amountOut,
    ...(Array.isArray(body?.steps)
      ? body.steps.flatMap((step: any) =>
          Array.isArray(step?.items) ? step.items.map((item: any) => item?.data?.amountOut) : [])
      : [])
  ];
  const value = candidates.find((item) => item !== undefined && item !== null);
  if (value === undefined || value === null) return null;
  const result = String(value);
  return /^\\d+$/.test(result) && BigInt(result) > 0n ? result : null;
}

async function authenticatedUser(req: Request): Promise<string | null> {
  const authorization = req.headers.get("authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) return null;
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("SUPABASE_AUTH_CONFIGURATION_MISSING");
  if (
    authorization === "Bearer " + key &&
    req.headers.get("x-internal-scheduler") === "return-cycle-scheduler-worker"
  ) return "internal_scheduler";
  const response = await fetch(url + "/auth/v1/user", {
    headers: { apikey: key, authorization },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) return null;
  const user = await response.json().catch(() => null);
  return typeof user?.id === "string" ? user.id : null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: HEADERS });
  if (req.method !== "GET") return reply({ ok: false, error: "GET_ONLY" }, 405);

  try {
    const userId = await authenticatedUser(req);
    if (!userId) return reply({ ok: false, error: "AUTHENTICATION_REQUIRED" }, 401);

    const url = new URL(req.url);
    const stage = url.searchParams.get("stage");
    if (stage !== "forward" && stage !== "return") {
      return reply({ ok: false, error: "STAGE_MUST_BE_FORWARD_OR_RETURN" }, 400);
    }

    const isForward = stage === "forward";
    const inputAmount = url.searchParams.get(isForward ? "nbd_amount" : "nbb_amount") ?? "";
    const inputDecimals = isForward ? 6 : 18;
    const inputRaw = decimalToRaw(inputAmount, inputDecimals);
    if (BigInt(inputRaw) <= 0n) return reply({ ok: false, error: "AMOUNT_MUST_BE_POSITIVE" }, 400);

    const apiKey = Deno.env.get("RELAY_API_KEY");
    if (!apiKey) return reply({
      ok: false, error: "RELAY_API_KEY_MISSING", stage, read_only: true,
      quote_only: true, trading_enabled: false, signing_enabled: false,
      broadcasting_enabled: false, transfers_enabled: false, funds_moved: false
    }, 503);

    const requestBody = isForward
      ? {
          user: SOLANA_WALLET,
          recipient: ROBINHOOD_WALLET,
          originChainId: SOLANA_CHAIN_ID,
          destinationChainId: ROBINHOOD_CHAIN_ID,
          originCurrency: NBD_MINT,
          destinationCurrency: NBB_TOKEN,
          amount: inputRaw,
          tradeType: "EXACT_INPUT"
        }
      : {
          user: ROBINHOOD_WALLET,
          recipient: SOLANA_WALLET,
          originChainId: ROBINHOOD_CHAIN_ID,
          destinationChainId: SOLANA_CHAIN_ID,
          originCurrency: NBB_TOKEN,
          destinationCurrency: NBD_MINT,
          amount: inputRaw,
          tradeType: "EXACT_INPUT"
        };

    const response = await fetch("https://api.relay.link/quote/v3", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "application/json",
        "x-api-key": apiKey
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(25000)
    });
    const body: any = await response.json().catch(() => ({}));
    const outputRaw = extractOutput(body);
    const steps = Array.isArray(body?.steps) ? body.steps.length : 0;
    const quoteFound = response.ok && steps > 0 && outputRaw !== null;
    const outputDecimals = isForward ? 18 : 6;

    return reply({
      ok: true,
      engine: "nbd-nbb-two-cycle-engine",
      version: 1,
      authenticated_user_id: userId,
      stage,
      direction: isForward ? "NBD_TO_NBB" : "NBB_TO_NBD",
      provider: "Relay",
      endpoint: "/quote/v3",
      http_status: response.status,
      quote_found: quoteFound,
      input: {
        asset: isForward ? "NBD" : "NBB",
        chain_id: isForward ? SOLANA_CHAIN_ID : ROBINHOOD_CHAIN_ID,
        token_address: isForward ? NBD_MINT : NBB_TOKEN,
        decimals: inputDecimals,
        amount: inputAmount,
        amount_raw: inputRaw
      },
      output: {
        asset: isForward ? "NBB" : "NBD",
        chain_id: isForward ? ROBINHOOD_CHAIN_ID : SOLANA_CHAIN_ID,
        token_address: isForward ? NBB_TOKEN : NBD_MINT,
        decimals: outputDecimals,
        amount: outputRaw === null ? null : rawToDecimal(outputRaw, outputDecimals),
        amount_raw: outputRaw
      },
      steps_found: steps,
      request_id: body?.requestId ?? body?.id ?? body?.quoteId ?? null,
      quote_expires_at: body?.details?.quoteExpiresAt ?? body?.quote?.expiresAt ?? body?.expiresAt ?? null,
      fees: body?.fees ?? body?.details?.fees ?? body?.quote?.fees ?? null,
      provider_error: response.ok ? null : String(
        body?.message ?? body?.error?.message ?? body?.details ?? JSON.stringify(body)
      ).slice(0, 500),
      evidence: {
        provider_response_received: true,
        exact_input_amount_preserved: true,
        output_amount_parsed: outputRaw !== null,
        quote_is_not_settlement: true
      },
      safeguards: {
        read_only: true,
        quote_only: true,
        transaction_payload_requested: false,
        transaction_built: false,
        approval_requested: false,
        signing_enabled: false,
        broadcasting_enabled: false,
        swaps_enabled: false,
        transfers_enabled: false,
        payouts_enabled: false,
        funds_moved: false
      },
      profitability_verified: false,
      participant_return_verified: false,
      note: isForward
        ? "Forward quote only. Persist the actual destination settlement amount before requesting the return quote."
        : "Return quote only. Use the exact settled NBB amount as input; do not treat a quote as a completed return or participant profit.",
      checked_at: new Date().toISOString()
    }, response.ok ? 200 : 502);
  } catch (error) {
    return reply({
      ok: false,
      engine: "nbd-nbb-two-cycle-engine",
      version: 1,
      read_only: true,
      quote_only: true,
      trading_enabled: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      transfers_enabled: false,
      funds_moved: false,
      error: error instanceof Error ? error.message : String(error)
    }, 502);
  }
});
