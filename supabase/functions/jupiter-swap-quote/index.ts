import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Connection, PublicKey, Transaction } from "npm:@solana/web3.js@1.98.4";
import BN from "npm:bn.js@5.2.1";
import { DynamicBondingCurveClient, SwapMode } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";
import {
  calculateLeg1DbcPriceImpactBps,
  validateLeg1DbcEvidence,
  LEG1_DBC_POOL,
  LEG1_NBD_MINT,
  LEG1_USDC_MINT,
} from "../_shared/leg1-dbc-evidence.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const CENTRAL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const DBC_PROGRAM = "dbcij3LWUppWqq96dh6gJWwBifmcgFLSB5D4DuSMaqN";

const TOKENS = {
  USDC: LEG1_USDC_MINT,
  NBD: LEG1_NBD_MINT,
} as const;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

async function rpc(method: string, params: unknown[]) {
  const response = await fetch(SOLANA_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(25000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.error) {
    throw new Error(body?.error?.message ?? `SOLANA_${method}_FAILED`);
  }
  return body?.result;
}

function formatRaw(value: bigint, decimals: number) {
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

async function buildAndSimulateDbcExactIn(
  amountRaw: string,
  direction: "USDC_TO_NBD" | "NBD_TO_USDC",
) {
  const connection = new Connection(SOLANA_RPC, "confirmed");
  const client = new DynamicBondingCurveClient(connection, "confirmed");
  const poolKey = new PublicKey(LEG1_DBC_POOL);
  const owner = new PublicKey(CENTRAL_WALLET);
  const swapBaseForQuote = direction === "NBD_TO_USDC";

  const poolAccount = await connection.getAccountInfo(poolKey, "confirmed");
  if (!poolAccount || poolAccount.owner.toBase58() !== DBC_PROGRAM) {
    throw new Error("DBC_POOL_PROGRAM_OWNER_MISMATCH");
  }
  const state = await client.state.getPoolWithKind(poolKey);
  if (!state?.virtualPool) throw new Error("DBC_POOL_STATE_NOT_FOUND");
  const virtualPool = state.virtualPool;
  const configState = await client.state.getPoolConfigWithKind(virtualPool.poolState.config);
  if (!configState?.poolConfig) throw new Error("DBC_POOL_CONFIG_NOT_FOUND");
  const config = configState.poolConfig;

  const baseMint = new PublicKey(virtualPool.poolState.baseMint).toBase58();
  const quoteMint = new PublicKey(config.quoteMint).toBase58();
  if (baseMint !== TOKENS.NBD || quoteMint !== TOKENS.USDC) {
    throw new Error("DBC_POOL_TOKEN_IDENTITY_MISMATCH");
  }

  const activationType = Number(config.activationType);
  if (activationType !== 0 && activationType !== 1) {
    throw new Error("DBC_ACTIVATION_TYPE_UNSUPPORTED");
  }
  const slot = await connection.getSlot("confirmed");
  const blockTime = activationType === 1 ? await connection.getBlockTime(slot) : null;
  if (activationType === 1 && (!Number.isSafeInteger(blockTime) || Number(blockTime) <= 0)) {
    throw new Error("DBC_CURRENT_BLOCK_TIME_UNAVAILABLE");
  }
  const currentPoint = activationType === 1 ? Number(blockTime) : slot;
  const activationPoint = Number(virtualPool.poolState.activationPoint);
  if (!Number.isSafeInteger(activationPoint) || activationPoint <= 0 || currentPoint < activationPoint) {
    throw new Error("DBC_POOL_NOT_ACTIVE_AT_CONFIRMED_CURRENT_POINT");
  }
  const observedAt = new Date().toISOString();

  const [baseMintInfo, quoteMintInfo] = await Promise.all([
    connection.getParsedAccountInfo(new PublicKey(baseMint), "confirmed"),
    connection.getParsedAccountInfo(new PublicKey(quoteMint), "confirmed"),
  ]);
  const baseDecimals = Number((baseMintInfo.value?.data as any)?.parsed?.info?.decimals);
  const quoteDecimals = Number((quoteMintInfo.value?.data as any)?.parsed?.info?.decimals);
  if (baseDecimals !== 6 || quoteDecimals !== 6) {
    throw new Error("DBC_ONCHAIN_TOKEN_DECIMALS_MISMATCH");
  }

  const preTradeSqrtPrice = String((virtualPool.poolState as any).sqrtPrice ?? "");
  if (!/^[1-9][0-9]*$/.test(preTradeSqrtPrice)) {
    throw new Error("DBC_PRE_TRADE_SQRT_PRICE_UNAVAILABLE");
  }

  const quote: any = client.pool.swapQuote2({
    virtualPool,
    config,
    swapBaseForQuote,
    swapMode: SwapMode.ExactIn,
    amountIn: new BN(amountRaw),
    slippageBps: 50,
    hasReferral: false,
    currentPoint: new BN(currentPoint),
  });
  const outputAmount = quote?.outputAmount;
  const minimumAmountOut = quote?.minimumAmountOut;
  const nextSqrtPrice = quote?.nextSqrtPrice;
  if (outputAmount == null || minimumAmountOut == null || nextSqrtPrice == null) {
    throw new Error("DBC_EXACT_IN_QUOTE_FIELDS_MISSING");
  }
  const outputRaw = BigInt(outputAmount.toString());
  const minimumOutputRaw = BigInt(minimumAmountOut.toString());
  if (outputRaw <= 0n || minimumOutputRaw <= 0n || minimumOutputRaw >= outputRaw) {
    throw new Error("DBC_MINIMUM_OUTPUT_PROTECTION_INVALID");
  }
  const amountLeft = BigInt(quote.amountLeft?.toString?.() ?? "0");
  if (amountLeft !== 0n) throw new Error("DBC_EXACT_IN_INPUT_NOT_FULLY_FILLED");

  const inputMint = direction === "USDC_TO_NBD" ? TOKENS.USDC : TOKENS.NBD;
  const outputMint = direction === "USDC_TO_NBD" ? TOKENS.NBD : TOKENS.USDC;
  const priceImpactBps = calculateLeg1DbcPriceImpactBps({
    direction,
    pre_trade_sqrt_price: preTradeSqrtPrice,
    post_trade_sqrt_price: nextSqrtPrice.toString(),
  });

  const built = await client.pool.swap2({
    pool: poolKey,
    owner,
    payer: owner,
    amountIn: new BN(amountRaw),
    minimumAmountOut,
    swapBaseForQuote,
    swapMode: SwapMode.ExactIn,
    referralTokenAccount: null,
  });
  if (!Array.isArray(built?.instructions) || built.instructions.length === 0) {
    throw new Error("DBC_UNSIGNED_SWAP_INSTRUCTIONS_MISSING");
  }
  const latest = await connection.getLatestBlockhash("confirmed");
  const transaction = new Transaction({
    feePayer: owner,
    recentBlockhash: latest.blockhash,
  }).add(...built.instructions);
  const serialized = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  let binary = "";
  for (const byte of serialized) binary += String.fromCharCode(byte);
  const simulationResult = await rpc("simulateTransaction", [
    btoa(binary),
    {
      encoding: "base64",
      commitment: "confirmed",
      sigVerify: false,
      replaceRecentBlockhash: true,
      innerInstructions: false,
    },
  ]);
  const simulation = {
    ok: simulationResult?.value?.err === null,
    error: simulationResult?.value?.err ?? null,
    units_consumed: simulationResult?.value?.unitsConsumed ?? null,
    logs: simulationResult?.value?.logs ?? [],
    signature_verification: false,
  };

  const evidence = {
    direction,
    pool_address: LEG1_DBC_POOL,
    base_mint: baseMint,
    quote_mint: quoteMint,
    input_mint: inputMint,
    output_mint: outputMint,
    input_raw: amountRaw,
    output_raw: outputRaw.toString(),
    minimum_output_raw: minimumOutputRaw.toString(),
    input_decimals: 6,
    output_decimals: 6,
    price_impact_bps: priceImpactBps,
    price_impact_source: "pre_trade_vs_post_trade_sqrt_price_curve_movement",
    trading_fee_raw: quote.tradingFee?.toString?.() ?? "",
    protocol_fee_raw: quote.protocolFee?.toString?.() ?? "",
    referral_fee_raw: quote.referralFee?.toString?.() ?? "",
    observed_at: observedAt,
    slot,
    current_point: currentPoint,
    activation_type: activationType,
    simulation_ok: simulation.ok,
    unsigned_transaction_built: true,
    sdk_quote_succeeded: true,
  };
  const validation = validateLeg1DbcEvidence(evidence, {
    direction,
    input_raw: amountRaw,
    max_age_seconds: 60,
    max_slippage_bps: 50,
  });
  const feeCollectionMode = Number(config.collectFeeMode);
  return {
    provider: "Meteora Dynamic Bonding Curve SDK 2.0.1",
    direction,
    pool: LEG1_DBC_POOL,
    base_mint: baseMint,
    quote_mint: quoteMint,
    input_mint: inputMint,
    output_mint: outputMint,
    mode: "ExactIn",
    input_raw: amountRaw,
    output_raw: outputRaw.toString(),
    minimum_output_raw: minimumOutputRaw.toString(),
    input_amount: formatRaw(BigInt(amountRaw), 6),
    output_amount: formatRaw(outputRaw, 6),
    minimum_output_amount: formatRaw(minimumOutputRaw, 6),
    input_decimals: 6,
    output_decimals: 6,
    price_impact_bps: priceImpactBps,
    price_impact_source: evidence.price_impact_source,
    pre_trade_sqrt_price: preTradeSqrtPrice,
    next_sqrt_price: nextSqrtPrice.toString(),
    fee_accounting: {
      trading_fee_raw: evidence.trading_fee_raw,
      protocol_fee_raw: evidence.protocol_fee_raw,
      referral_fee_raw: evidence.referral_fee_raw,
      fee_collection_mode: feeCollectionMode,
      fee_token_mint: feeCollectionMode === 0 ? quoteMint : outputMint,
      included_fee_input_amount: quote.includedFeeInputAmount?.toString?.() ?? null,
      excluded_fee_input_amount: quote.excludedFeeInputAmount?.toString?.() ?? null,
      amount_left_raw: amountLeft.toString(),
    },
    state: {
      slot,
      observed_at: observedAt,
      activation_type: activationType,
      current_point: currentPoint,
      activation_point: String(virtualPool.poolState.activationPoint),
      active: currentPoint >= Number(virtualPool.poolState.activationPoint),
    },
    unsigned_transaction_built: true,
    transaction_instruction_count: built.instructions.length,
    simulation,
    validation,
    verified: validation.verified,
    execution_enabled: false,
    signing_enabled: false,
    broadcasting_enabled: false,
  };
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
    const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY },
      signal: AbortSignal.timeout(15000),
    });
    if (!userResponse.ok) return respond(401, { ok: false, error: "INVALID_SESSION" });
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
  const amountRaw = String(body.amount_raw ?? "");
  const allowedDirection =
    (inputSymbol === "USDC" && outputSymbol === "NBD") ||
    (inputSymbol === "NBD" && outputSymbol === "USDC");
  if (!allowedDirection) {
    return respond(400, { ok: false, error: "UNSUPPORTED_PAIR", supported_pairs: ["USDC/NBD", "NBD/USDC"] });
  }
  if (!/^[1-9][0-9]{0,37}$/.test(amountRaw)) {
    return respond(400, { ok: false, error: "INVALID_RAW_AMOUNT" });
  }

  const direction = inputSymbol === "USDC" ? "USDC_TO_NBD" : "NBD_TO_USDC";
  try {
    const dbc = await buildAndSimulateDbcExactIn(amountRaw, direction);
    const verified = dbc.verified === true;
    return respond(200, {
      ok: verified,
      read_only: true,
      execution_enabled: false,
      provider: dbc.provider,
      direction,
      input: { symbol: inputSymbol, mint: TOKENS[inputSymbol as keyof typeof TOKENS], amount_raw: amountRaw },
      output: {
        symbol: outputSymbol,
        mint: TOKENS[outputSymbol as keyof typeof TOKENS],
        amount_raw: dbc.output_raw,
        minimum_output_raw: dbc.minimum_output_raw,
      },
      fee_accounting: dbc.fee_accounting,
      price_impact_bps: dbc.price_impact_bps,
      pool_state: dbc.state,
      quote: dbc,
      quote_validation: {
        accepted_for_leg: verified,
        checks: dbc.validation,
      },
      execution_readiness: {
        unsigned_simulation: dbc.simulation,
        transaction_returned: false,
        unsigned_transaction_built: dbc.unsigned_transaction_built,
        transaction_instruction_count: dbc.transaction_instruction_count,
        central_wallet_payer: CENTRAL_WALLET,
        ready_for_separate_authorization: false,
        signing_enabled: false,
        broadcasting_enabled: false,
      },
      note: "Meteora DBC launch pool is the sole USDC/NBD route and valuation source. Unsigned exact-input simulation only; no transaction is signed, submitted, or executed.",
    });
  } catch (error) {
    return respond(502, {
      ok: false,
      read_only: true,
      execution_enabled: false,
      provider: "Meteora Dynamic Bonding Curve SDK 2.0.1",
      error: "DBC_EXACT_IN_ROUTE_FAILED",
      message: error instanceof Error ? error.message : "Unknown DBC error",
      signing_enabled: false,
      broadcasting_enabled: false,
    });
  }
});
