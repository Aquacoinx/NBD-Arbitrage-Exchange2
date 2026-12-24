import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { VersionedTransaction } from "npm:@solana/web3.js@1.98.4";
import { validateJupiterWalletOrder } from "../_shared/jupiter-wallet-order-contract.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const JUPITER_API_KEY = Deno.env.get("JUPITER_API_KEY") ?? "";
const TAKER_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const SOLANA_RPC = "https://api.mainnet-beta.solana.com";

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

function transactionFeePayer(transaction: string): string | null {
  try {
    const bytes = Uint8Array.from(atob(transaction), (char) => char.charCodeAt(0));
    const decoded = VersionedTransaction.deserialize(bytes);
    return decoded.message.staticAccountKeys[0]?.toBase58() ?? null;
  } catch {
    return null;
  }
}

async function simulateUnsignedOrder(transaction: string) {
  try {
    const response = await fetch(SOLANA_RPC, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: [transaction, { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true, innerInstructions: false }] }),
      signal: AbortSignal.timeout(25000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.error) return { ok: false, error: body?.error?.message ?? "SOLANA_SIMULATION_RPC_FAILED", units_consumed: null, logs: [] };
    const value = body?.result?.value;
    return { ok: value?.err === null, error: value?.err ?? null, units_consumed: value?.unitsConsumed ?? null, logs: value?.logs ?? [] };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), units_consumed: null, logs: [] };
  }
}

async function fetchLeg1DbcBuyEvidence(inputRaw:string) {
  try {
    const url=new URL(`${SUPABASE_URL}/functions/v1/nbd-independent-inventory-evaluator`);
    url.searchParams.set("valuation_usdc_raw",inputRaw);
    const response=await fetch(url,{headers:{apikey:SUPABASE_ANON_KEY,Accept:"application/json"},signal:AbortSignal.timeout(60000)});
    const data=await response.json().catch(()=>null);
    const valuation=data?.exact_amount_valuation;
    const dbc=valuation?.meteora_dbc_sdk_exact_in;
    const verified=response.ok&&data?.ok===true&&valuation?.direction==="USDC_TO_NBD"&&valuation?.validation?.verified===true&&dbc?.simulation?.ok===true;
    return {verified,output_raw:verified?String(dbc.output_raw):null,minimum_output_raw:verified?String(dbc.minimum_output_raw):null,price_impact_bps:verified?Number(dbc.price_impact_bps):null,pool:dbc?.pool??null,slot:dbc?.slot??null,validation:valuation?.validation??null,http_status:response.status,error:verified?null:valuation?.validation?.failed_checks??data?.error??"DBC_BUY_EVIDENCE_NOT_VERIFIED"};
  } catch(error) { return {verified:false,output_raw:null,minimum_output_raw:null,price_impact_bps:null,pool:null,slot:null,validation:null,http_status:null,error:error instanceof Error?error.message:String(error)}; }
}

async function fetchIndependentNbdReference() {
  try {
    const response = await fetch(`${SUPABASE_URL}/functions/v1/nbd-independent-inventory-evaluator`, {
      headers: { apikey: SUPABASE_ANON_KEY, Accept: "application/json" },
      signal: AbortSignal.timeout(60000),
    });
    const data = await response.json().catch(() => null);
    const market = data?.market_prices?.solana_nbd;
    const price = Number(market?.usd);
    const verified = response.ok && data?.ok === true && market?.ok === true && market?.price_corroboration_gate?.passed === true && Number.isFinite(price) && price > 0;
    return { verified, price_usd: verified ? price : null, price_source: market?.price_source ?? null, gate: market?.price_corroboration_gate ?? null, http_status: response.status, error: verified ? null : data?.error ?? "INDEPENDENT_NBD_REFERENCE_NOT_VERIFIED" };
  } catch (error) {
    return { verified: false, price_usd: null, price_source: null, gate: null, http_status: null, error: error instanceof Error ? error.message : String(error) };
  }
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
  const params = new URLSearchParams({ inputMint, outputMint, amount, taker: TAKER_WALLET, slippageBps: "50" });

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
      quote.slippageBps <= 50 ? quote.slippageBps : null;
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
    const requestId = typeof quote.requestId === "string" ? quote.requestId :
      typeof quote.quoteId === "string" ? quote.quoteId : null;
    const transaction = typeof quote.transaction === "string" ? quote.transaction : "";
    const feePayer = transaction ? transactionFeePayer(transaction) : null;
    const [simulation, marketReference, dbcBuyEvidence] = await Promise.all([
      transaction ? simulateUnsignedOrder(transaction) : Promise.resolve({ ok: false, error: "UNSIGNED_TRANSACTION_NOT_RETURNED", units_consumed: null, logs: [] }),
      outputSymbol === "NBD" ? Promise.resolve({verified:false,price_usd:null,price_source:"not_used_for_Leg_1"}) : fetchIndependentNbdReference(),
      outputSymbol === "NBD" && inputSymbol === "USDC" ? fetchLeg1DbcBuyEvidence(amount) : Promise.resolve({verified:false,output_raw:null,minimum_output_raw:null,price_impact_bps:null,pool:null,slot:null,validation:null,http_status:null,error:"NOT_A_LEG_1_BUY"}),
    ]);
    const providerTradeUsd = outputSymbol === "NBD" ? Number(quote.inUsdValue) : Number(quote.outUsdValue);
    const jupiterOutputRaw = outputSymbol === "NBD" ? String(outAmount) : null;
    const curveOutputRaw = outputSymbol === "NBD" ? dbcBuyEvidence.output_raw : null;
    const curveQuoteDifferenceBps = jupiterOutputRaw && curveOutputRaw && BigInt(curveOutputRaw)>0n
      ? Number((BigInt(jupiterOutputRaw)>BigInt(curveOutputRaw)?BigInt(jupiterOutputRaw)-BigInt(curveOutputRaw):BigInt(curveOutputRaw)-BigInt(jupiterOutputRaw))*10000n/BigInt(curveOutputRaw)) : null;
    const curveQuoteConsistent = outputSymbol === "NBD" && dbcBuyEvidence.verified && curveQuoteDifferenceBps !== null && curveQuoteDifferenceBps <= 50;
    const nbdCurveValueUsd = curveQuoteConsistent ? Number(amount)/1e6 : null;
    const nbdReferenceValueUsd = outputSymbol === "NBD" ? nbdCurveValueUsd : null;
    const referenceDifferenceBps = curveQuoteDifferenceBps;
    const valuationReferenceVerified = outputSymbol === "NBD" ? curveQuoteConsistent : marketReference.verified;
    const validatedOutUsdValue = outUsdValue ?? (outputSymbol === "NBD" && curveQuoteConsistent ? nbdCurveValueUsd : null);
    const quoteStructureVerified = Object.values(structuralChecks).every(Boolean) && thresholdWithinOutput &&
      Boolean(requestId) && transaction.length > 0 && feePayer === TAKER_WALLET &&
      (quote.taker === null || quote.taker === undefined || quote.taker === TAKER_WALLET) &&
      slippageBps !== null && slippageBps <= 50;
    const validation = validateJupiterWalletOrder({
      quote: { ...quote, requestId: requestId ?? "", outUsdValue: validatedOutUsdValue ?? quote.outUsdValue, priceImpact: outputSymbol === "NBD" && dbcBuyEvidence.verified && dbcBuyEvidence.price_impact_bps !== null ? dbcBuyEvidence.price_impact_bps / 100 : quote.priceImpact },
      expectedInputMint: inputMint,
      expectedOutputMint: outputMint,
      expectedInputAmount: amount,
      takerWallet: feePayer === TAKER_WALLET ? feePayer : "",
      expectedTakerWallet: TAKER_WALLET,
      simulationOk: simulation.ok,
      valuationReferenceVerified,
    });
    const priceImpactUsable = outputSymbol === "NBD" ? curveQuoteConsistent && dbcBuyEvidence.price_impact_bps !== null : priceImpactAvailable;
    const quoteValueUsable = validatedOutUsdValue !== null;
    const acceptedForLeg = validation.verified;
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
      request_id: requestId,
      taker_wallet: TAKER_WALLET,
      quote_expires_at: expiresAt,
      quote_received_at: new Date().toISOString(),
      transaction_returned: Boolean(transaction),
      execution_readiness: {
        transaction_returned: Boolean(transaction),
        transaction_fee_payer: feePayer,
        central_wallet_taker_verified: feePayer === TAKER_WALLET && (quote.taker === null || quote.taker === undefined || quote.taker === TAKER_WALLET),
        unsigned_simulation: simulation,
        independent_nbd_reference: {
          verified: valuationReferenceVerified,
          source_price_usd: marketReference.price_usd,
          source: marketReference.price_source,
          provider_trade_value_usd: Number.isFinite(providerTradeUsd) ? providerTradeUsd : null,
          reference_value_usd: nbdReferenceValueUsd,
          difference_bps: referenceDifferenceBps,
          source_gate: marketReference.gate,
          error: marketReference.error,
        },
        ready_for_separate_authorization: validation.verified,
        signing_enabled: false,
        broadcasting_enabled: false,
      },
      quote_validation: {
        structural_valid: quoteStructureVerified,
        slippage_policy_max_bps: 50,
        provider_output_usd_value: outUsdValue,
        independently_valued_output_usd: validatedOutUsdValue,
        accepted_for_leg: acceptedForLeg,
        checks: {
          ...structuralChecks,
          price_impact_usable: priceImpactUsable,
          output_usd_value_positive: quoteValueUsable,
          rtse_slippage_within_50_bps_policy: rtseEvidenceAvailable && slippageBps !== null && slippageBps <= 50,
          minimum_output_below_quote: thresholdConsistentWithSlippage,
          central_wallet_taker_verified: feePayer === TAKER_WALLET && quote.taker === TAKER_WALLET,
          unsigned_simulation_passed: simulation.ok,
          dbc_bonding_curve_reference_verified: outputSymbol === "NBD" ? dbcBuyEvidence.verified : null,
          jupiter_matches_dbc_output_within_50bps: outputSymbol === "NBD" ? curveQuoteConsistent : null,
          dbc_price_impact_bps: outputSymbol === "NBD" ? dbcBuyEvidence.price_impact_bps : null,
          independent_market_reference_required: false,
          valuation_reference_verified: valuationReferenceVerified,
          failed_checks: validation.failedChecks,
        },
        threshold_not_above_output: thresholdWithinOutput,
        threshold_equals_output_no_slippage_buffer: thresholdEqualsOutput,
        price_impact_available: priceImpactAvailable,
        quote_expiry_known: quoteExpiryKnown,
        response_taker: quote.taker ?? null,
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
        taker: quote.taker ?? null,
        quoteId: quote.quoteId ?? null,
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