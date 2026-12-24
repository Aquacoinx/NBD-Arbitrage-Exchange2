import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const JUPITER_API_KEY = Deno.env.get("JUPITER_API_KEY") ?? "";

const TOKENS = {
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  NBD: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",
} as const;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

function isUnsignedInteger(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond(405, { ok: false, error: "METHOD_NOT_ALLOWED" });

  const auth = req.headers.get("Authorization") ?? "";
  const apiKey = req.headers.get("apikey") ?? "";
  if (!auth.startsWith("Bearer ") || !apiKey) {
    return respond(401, { ok: false, error: "AUTH_REQUIRED" });
  }

  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY },
    });
    if (!userRes.ok) return respond(401, { ok: false, error: "INVALID_SESSION" });
  } catch {
    return respond(503, { ok: false, error: "AUTH_SERVICE_UNAVAILABLE" });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return respond(400, { ok: false, error: "INVALID_JSON" });
  }

  const inputSymbol = String(body.input_symbol ?? "").toUpperCase();
  const outputSymbol = String(body.output_symbol ?? "").toUpperCase();
  const amount = String(body.amount_raw ?? "");
  const allowedPair =
    (inputSymbol === "USDC" && outputSymbol === "NBD") ||
    (inputSymbol === "NBD" && outputSymbol === "USDC");

  if (!allowedPair) return respond(400, { ok: false, error: "UNSUPPORTED_PAIR", supported_pairs: ["USDC/NBD", "NBD/USDC"] });
  if (!/^[1-9][0-9]{0,37}$/.test(amount)) return respond(400, { ok: false, error: "INVALID_RAW_AMOUNT" });

  const inputMint = TOKENS[inputSymbol as keyof typeof TOKENS];
  const outputMint = TOKENS[outputSymbol as keyof typeof TOKENS];
  const params = new URLSearchParams({ inputMint, outputMint, amount });

  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (JUPITER_API_KEY) headers["x-api-key"] = JUPITER_API_KEY;

    const upstream = await fetch(`https://api.jup.ag/swap/v2/order?${params.toString()}`, {
      method: "GET",
      headers,
    });
    const raw = await upstream.text();
    let quote: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      quote = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      quote = {};
    }

    if (!upstream.ok) {
      return respond(upstream.status === 429 ? 429 : 502, {
        ok: false, provider: "Jupiter Swap API V2", error: "JUPITER_QUOTE_FAILED",
        provider_status: upstream.status, details: quote,
      });
    }

    const outAmount = quote.outAmount;
    const threshold = quote.otherAmountThreshold;
    const inAmount = quote.inAmount;
    const providerInputMint = quote.inputMint;
    const providerOutputMint = quote.outputMint;
    const swapMode = quote.swapMode;

    const structuralChecks = {
      input_amount_matches_request: inAmount === amount,
      input_mint_matches_request: providerInputMint === inputMint,
      output_mint_matches_request: providerOutputMint === outputMint,
      output_amount_is_positive_integer: isUnsignedInteger(outAmount) && outAmount !== "0",
      threshold_is_positive_integer: isUnsignedInteger(threshold) && threshold !== "0",
      exact_in_mode: swapMode === "ExactIn",
    };

    const thresholdWithinOutput =
      isUnsignedInteger(outAmount) && isUnsignedInteger(threshold) &&
      BigInt(threshold) <= BigInt(outAmount);
    const allStructuralChecks = Object.values(structuralChecks).every(Boolean) && thresholdWithinOutput;

    if (!allStructuralChecks) {
      return respond(502, {
        ok: false,
        error: "INVALID_PROVIDER_QUOTE",
        provider: "Jupiter Swap API V2",
        quote_validation: {
          valid: false,
          checks: structuralChecks,
          threshold_not_above_output: thresholdWithinOutput,
        },
      });
    }

    const totalFeeBps = typeof quote.feeBps === "number" && Number.isFinite(quote.feeBps)
      ? quote.feeBps : null;
    const platformFee = quote.platformFee && typeof quote.platformFee === "object"
      ? quote.platformFee as Record<string, unknown> : null;
    const platformFeeBps = platformFee && typeof platformFee.feeBps === "number" &&
      Number.isFinite(platformFee.feeBps) ? platformFee.feeBps : null;
    const additionalFeeBps = totalFeeBps !== null && platformFeeBps !== null
      ? totalFeeBps - platformFeeBps : null;

    // Jupiter documents priceImpact in percentage points. Reject sentinel/extreme
    // values such as -100 rather than treating any finite number as usable.
    const priceImpact = typeof quote.priceImpact === "number" &&
      Number.isFinite(quote.priceImpact) && quote.priceImpact > -100 &&
      quote.priceImpact <= 100 ? quote.priceImpact : null;
    const legacyPriceImpactPct = typeof quote.priceImpactPct === "string" &&
      quote.priceImpactPct !== "-1" && Number.isFinite(Number(quote.priceImpactPct)) &&
      Number(quote.priceImpactPct) > -1 && Number(quote.priceImpactPct) <= 1
      ? Number(quote.priceImpactPct) : null;
    const priceImpactAvailable = priceImpact !== null || legacyPriceImpactPct !== null;
    const priceImpactRaw = quote.priceImpact ?? quote.priceImpactPct ?? null;

    const expiresAt = quote.expireAt ?? null;
    const quoteExpiryKnown = expiresAt !== null && expiresAt !== "";
    const thresholdEqualsOutput = threshold === outAmount;
    // /order applies RTSE automatically when slippageBps is omitted.
    // Read the provider's actual selected slippage; do not invent a fixed tolerance.
    const slippageBps = typeof quote.slippageBps === "number" &&
      Number.isFinite(quote.slippageBps) && quote.slippageBps >= 0 &&
      quote.slippageBps <= 10000 ? quote.slippageBps : null;
    const router = typeof quote.router === "string" ? quote.router : null;
    const orderMode = typeof quote.mode === "string" ? quote.mode : null;
    const guaranteedPrice = quote.guaranteedPrice === true;
    const outUsdValue = typeof quote.outUsdValue === "number" &&
      Number.isFinite(quote.outUsdValue) && quote.outUsdValue > 0
      ? quote.outUsdValue : null;
    // A zero slippage value plus an unchanged minimum output is not
    // evidence of a usable execution buffer for this leg.
    const rtseEvidenceAvailable = slippageBps !== null && slippageBps > 0;
    const thresholdConsistentWithSlippage =
      rtseEvidenceAvailable && BigInt(threshold) < BigInt(outAmount);
    const priceImpactUsable = priceImpactAvailable;
    const quoteValueUsable = outUsdValue !== null;
    const acceptedForLeg = priceImpactUsable && quoteValueUsable &&
      rtseEvidenceAvailable && thresholdConsistentWithSlippage;
    const quoteReceivedAt = new Date().toISOString();

    return respond(200, {
      ok: true,
      read_only: true,
      execution_enabled: false,
      provider: "Jupiter Swap API V2",
      direction: `${inputSymbol}_TO_${outputSymbol}`,
      input: { symbol: inputSymbol, mint: inputMint, amount_raw: amount },
      output: { symbol: outputSymbol, mint: outputMint, amount_raw: outAmount },
      fee_accounting: {
        total_fee_bps: totalFeeBps,
        platform_fee_bps: platformFeeBps,
        additional_fee_bps_over_platform: additionalFeeBps,
        platform_fee_amount_raw: platformFee?.amount ?? null,
        platform_fee_mint: platformFee?.feeMint ?? quote.feeMint ?? null,
        out_amount_already_reflects_jupiter_platform_fee: true,
        additional_platform_fee_deduction_required: false,
        note: "Do not subtract feeBps or platformFee again from outAmount. feeBps is the total rate; platformFee.feeBps is the Jupiter platform component.",
      },
      price_impact: priceImpact,
      price_impact_pct_legacy: legacyPriceImpactPct,
      price_impact_raw: priceImpactRaw,
      route_plan: Array.isArray(quote.routePlan) ? quote.routePlan : null,
      request_id: quote.requestId ?? null,
      quote_expires_at: expiresAt,
      quote_received_at: new Date().toISOString(),
      transaction_returned: Boolean(quote.transaction),
      quote_validation: {
        structural_valid: true,
        accepted_for_leg: acceptedForLeg,
        checks: {
          ...structuralChecks,
          price_impact_usable: priceImpactUsable,
          output_usd_value_positive: quoteValueUsable,
          rtse_slippage_positive: rtseEvidenceAvailable,
          minimum_output_below_quote: thresholdConsistentWithSlippage,
        },
        threshold_not_above_output: thresholdWithinOutput,
        threshold_equals_output_no_slippage_buffer: thresholdEqualsOutput,
        price_impact_available: priceImpactAvailable,
        quote_expiry_known: quoteExpiryKnown,
      },
      raw_provider_fields: {
        inputMint: providerInputMint ?? null,
        outputMint: providerOutputMint ?? null,
        inAmount: inAmount ?? null,
        outAmount,
        otherAmountThreshold: threshold,
        swapMode,
        feeBps: quote.feeBps ?? null,
        platformFee: platformFee,
        priceImpact: quote.priceImpact ?? null,
        priceImpactPct: quote.priceImpactPct ?? null,
        slippageBps: quote.slippageBps ?? null,
        router: quote.router ?? null,
        mode: quote.mode ?? null,
        guaranteedPrice: quote.guaranteedPrice ?? null,
        inUsdValue: quote.inUsdValue ?? null,
        outUsdValue: quote.outUsdValue ?? null,
        feeMint: quote.feeMint ?? null,
        platformFeeAmount: platformFee?.amount ?? null,
        signatureFeeLamports: quote.signatureFeeLamports ?? null,
        signatureFeePayer: quote.signatureFeePayer ?? null,
      },
      note: "Quote only. No transaction is signed, submitted, or executed. A separate 2% NBD fee assumption remains unverified and is not deducted here.",
    });
  } catch (error) {
    return respond(502, {
      ok: false, error: "JUPITER_UNREACHABLE",
      message: error instanceof Error ? error.message : "Unknown upstream error",
    });
  }
});