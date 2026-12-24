import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Connection, PublicKey } from "npm:@solana/web3.js@1.98.4";
import { DynamicBondingCurveClient } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";

const PROJECT_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const JUPITER_KEY = Deno.env.get("JUPITER_API_KEY") ?? "";
const RPC = "https://api.mainnet-beta.solana.com";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const POOL = "3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const TAKER = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const TEST_SIZES_USDC = [1, 2, 3, 4, 5];
// User-defined fees are deducted from wallet funds available to trade and proceeds received.
const TRANSACTION_FEES = { solana_pct: 2, robinhood_usdg_pct: 4 };
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json"
};
const keyString = (v: any) => typeof v === "string" ? v : v?.toBase58?.() ?? String(v ?? "");
const positive = (v: any) => Number.isFinite(Number(v)) && Number(v) > 0;

// Read-only simulation of Jupiter's unsigned order. The RPC never receives a send request.
async function simulateUnsignedOrder(transaction: string) {
  try {
    const response = await fetch(RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "nbd-read-only-simulation",
        method: "simulateTransaction",
        params: [transaction, {
          encoding: "base64",
          commitment: "confirmed",
          sigVerify: false,
          replaceRecentBlockhash: true,
          innerInstructions: false
        }]
      })
    });
    const data: any = await response.json().catch(() => ({}));
    if (!response.ok) return {
      attempted: true, ok: false, http_status: response.status,
      error: data?.error?.message ?? "Solana simulation RPC request failed",
      units_consumed: null, logs: []
    };
    if (data?.error) return {
      attempted: true, ok: false, http_status: response.status,
      error: data.error.message ?? "Solana simulation RPC returned an error",
      rpc_error_code: data.error.code ?? null, units_consumed: null, logs: []
    };
    const value = data?.result?.value;
    if (!value) return {
      attempted: true, ok: false, http_status: response.status,
      error: "Solana simulation returned no result value",
      units_consumed: null, logs: []
    };
    return {
      attempted: true,
      ok: value.err === null,
      http_status: response.status,
      error: value.err,
      units_consumed: value.unitsConsumed ?? null,
      logs: Array.isArray(value.logs) ? value.logs.slice(0, 8).map((line: string) => String(line).slice(0, 240)) : [],
      context_slot: data?.result?.context?.slot ?? null,
      signature_verification_performed: false,
      recent_blockhash_replaced: true,
      note: "Unsigned transaction simulated against confirmed chain state only; no signature verification, signing, broadcast, or swap submission."
    };
  } catch (error) {
    return {
      attempted: true, ok: false,
      error: error instanceof Error ? error.message : "Unknown simulation error",
      units_consumed: null, logs: []
    };
  }
}

async function getJupiterQuote(inputMint: string, outputMint: string, amount: string) {
  const url = new URL("https://api.jup.ag/swap/v2/order");
  url.searchParams.set("inputMint", inputMint);
  url.searchParams.set("outputMint", outputMint);
  url.searchParams.set("amount", amount);
  url.searchParams.set("taker", TAKER);
  // Keep transactions at v0 so the configured web3.js-compatible diagnostic path is deterministic.
  url.searchParams.set("maxSupportedTransactionVersion", "0");
  const h: Record<string, string> = {};
  if (JUPITER_KEY) h["x-api-key"] = JUPITER_KEY;
  const response = await fetch(url, { headers: h, signal: AbortSignal.timeout(12000) });
  const body: any = await response.json().catch(() => ({}));
  if (!response.ok) return { ok: false, http_status: response.status, error: body?.errorMessage ?? body?.message ?? "Jupiter quote request failed" };
  const unsignedOrderReady = typeof body?.transaction === "string" && body.transaction.length > 0 && typeof body?.requestId === "string" && body.requestId.length > 0;
  const simulation = unsignedOrderReady ? await simulateUnsignedOrder(body.transaction) : null;
  const valid = positive(body?.outAmount) && typeof body?.router === "string" && body.router.length > 0 && unsignedOrderReady;
  return {
    ok: valid,
    router: body?.router ?? null,
    in_amount: body?.inAmount ?? amount,
    out_amount: body?.outAmount ?? null,
    price_impact_pct: body?.priceImpactPct ?? null,
    fee_bps: body?.feeBps ?? null,
    transaction_created: unsignedOrderReady,
    wallet_order_constructed: unsignedOrderReady,
    read_only_simulation: simulation,
    request_id_present: typeof body?.requestId === "string" && body.requestId.length > 0,
    transaction_version: body?.transactionVersion ?? null,
    last_valid_block_height: body?.lastValidBlockHeight ?? null,
    expires_at: body?.expireAt ?? null,
    error_code: body?.errorCode ?? null,
    error: valid ? null : (body?.errorMessage ?? body?.error ?? "Jupiter did not return a wallet-bound unsigned transaction")
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST required" }), { status: 405, headers });
  try {
    if (!PROJECT_URL || !SERVICE_KEY) throw new Error("Missing Supabase function credentials.");
    const connection = new Connection(RPC, "confirmed");
    const dbc = new DynamicBondingCurveClient(connection, "confirmed");
    const poolResult: any = await dbc.state.getPoolWithKind(POOL);
    if (!poolResult?.virtualPool?.poolState) throw new Error("Meteora DBC pool could not be decoded.");
    const pool = poolResult.virtualPool;
    const ps = pool.poolState;
    const configAddress = keyString(ps.config);
    const configResult: any = await dbc.state.getPoolConfigWithKind(configAddress);
    const config = configResult?.poolConfig;
    if (!config) throw new Error("Meteora pool configuration could not be decoded.");
    const baseMint = keyString(ps.baseMint);
    const quoteMint = keyString(config.quoteMint);
    const baseVault = keyString(ps.baseVault);
    const quoteVault = keyString(ps.quoteVault);

    const [baseParsed, quoteParsed, baseBalance, quoteBalance] = await Promise.all([
      connection.getParsedAccountInfo(new PublicKey(baseVault), "confirmed"),
      connection.getParsedAccountInfo(new PublicKey(quoteVault), "confirmed"),
      connection.getTokenAccountBalance(new PublicKey(baseVault), "confirmed"),
      connection.getTokenAccountBalance(new PublicKey(quoteVault), "confirmed")
    ]);
    const parsedMint = (account: any) => account?.value?.data?.parsed?.info?.mint ?? null;
    const baseVaultMint = parsedMint(baseParsed);
    const quoteVaultMint = parsedMint(quoteParsed);
    const exactBase = baseMint === NBD && baseVaultMint === NBD;
    const exactQuote = quoteMint === USDC && quoteVaultMint === USDC;
    const baseUi = Number(baseBalance.value.uiAmountString ?? 0);
    const quoteUi = Number(quoteBalance.value.uiAmountString ?? 0);
    const quoteReserveRaw = ps.quoteReserve?.toString?.() ?? null;
    const baseReserveRaw = ps.baseReserve?.toString?.() ?? null;
    const isMigrated = Number(ps.isMigrated ?? 0) === 1;
    let curveProgress: number | null = null;
    let migrationThresholdRaw: string | null = null;
    let curveStateError: string | null = null;
    try {
      const progress: any = await dbc.state.getPoolQuoteTokenCurveProgress(POOL);
      curveProgress = Number.isFinite(Number(progress)) ? Number(progress) : null;
    } catch (e) {
      curveStateError = "Curve progress unavailable: " + (e instanceof Error ? e.message : String(e));
    }
    try {
      const threshold: any = await dbc.state.getPoolMigrationQuoteThreshold(POOL);
      migrationThresholdRaw = threshold?.toString?.() ?? (threshold == null ? null : String(threshold));
    } catch (e) {
      curveStateError = [curveStateError, "Migration threshold unavailable: " + (e instanceof Error ? e.message : String(e))].filter(Boolean).join("; ");
    }
    const migrationThresholdUsdc = migrationThresholdRaw && positive(migrationThresholdRaw)
      ? Number(migrationThresholdRaw) / 1_000_000
      : null;
    const curveQuoteReserveUsdc = quoteReserveRaw && positive(quoteReserveRaw)
      ? Number(quoteReserveRaw) / 1_000_000
      : null;
    const curveProgressPct = curveProgress === null ? null : Math.max(0, Math.min(1, curveProgress)) * 100;
    const poolLifecycle = isMigrated ? "migrated_to_damm_check_successor_pool"
      : "active_dbc_bonding_curve";
    const poolIdentityVerified = exactBase && exactQuote && positive(baseUi) && positive(quoteUi);

    const marketHeaders = {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      "Accept-Profile": "arbitrage",
      "Content-Profile": "arbitrage"
    };
    const marketResponse = await fetch(
      PROJECT_URL + "/rest/v1/markets?select=market_id,chain,base_token_address,quote_token_address,enabled,verification_status&market_id=eq.solana_nbd_usdc",
      { headers: marketHeaders }
    );
    if (!marketResponse.ok) throw new Error("Market registry read failed: " + marketResponse.status);
    const markets = await marketResponse.json();
    const market = markets[0];
    if (!market) throw new Error("Solana market registry row not found.");
    const registryMatches = market.base_token_address === NBD && market.quote_token_address === USDC;

    let buyBaseline: any = null;
    let sellBaseline: any = null;
    const depthQuotes: any[] = [];
    let quoteError: string | null = null;

    if (poolIdentityVerified && registryMatches) {
      // Keep the wallet-bound baseline diagnostic order small; current USDC balance is refreshed independently.
      // This is a route diagnostic only; it is not one of the qualifying $5-$100 trade sizes.
      buyBaseline = await getJupiterQuote(USDC, NBD, "500000");
      await new Promise(resolve => setTimeout(resolve, 1100));
      sellBaseline = await getJupiterQuote(NBD, USDC, "100000000000");
      // Read the taker's actual NBD token inventory so sell-side depth can be tested
      // independently of whether a new USDC-funded buy is affordable.
      const ownerTokenAccounts = await connection.getParsedTokenAccountsByOwner(
        new PublicKey(TAKER), { mint: new PublicKey(NBD) }, "confirmed"
      );
      const walletNbdRaw = ownerTokenAccounts.value.reduce((sum: bigint, item: any) => {
        const raw = item.account.data.parsed.info.tokenAmount.amount;
        return sum + BigInt(raw);
      }, 0n).toString();
      if (!buyBaseline.ok || !sellBaseline.ok) {
        quoteError = "Baseline two-way wallet-order check failed; inspect per-side errors. Independent wallet-inventory sell tests still run when possible.";
      }
      // Run the configured notional tests whenever the baseline route responds; insufficient taker
      // inventory should be reported per size, not hide the whole depth diagnostic.
      if (buyBaseline.router || sellBaseline.router) {
        for (const size of TEST_SIZES_USDC) {
          await new Promise(resolve => setTimeout(resolve, 1100));
          const solanaFeeRate = TRANSACTION_FEES.solana_pct / 100;
          const buyFeeUsdc = size * solanaFeeRate;
          const buyAmountAfterFeeUsdc = size - buyFeeUsdc;
          const buy = await getJupiterQuote(USDC, NBD, String(Math.floor(buyAmountAfterFeeUsdc * 1_000_000)));
          // Independent sell-side test: scale the 0.5-USDC baseline NBD output to
          // the requested notional, then cap it at the wallet's verified NBD balance.
          // This is a wallet-inventory capacity diagnostic, not a matched buy/sell cycle.
          const scaledSellRaw = buyBaseline?.ok && positive(buyBaseline.out_amount)
            ? BigInt(Math.floor(Number(buyBaseline.out_amount) * (size / 0.5))).toString()
            : "0";
          const walletNbdRawBig = BigInt(walletNbdRaw);
          const independentSellRaw = (BigInt(scaledSellRaw) < walletNbdRawBig
            ? BigInt(scaledSellRaw) : walletNbdRawBig).toString();
          let walletInventorySell: any = { ok: false, error: "No verified NBD wallet inventory available for independent sell test.", transaction_created: false };
          if (BigInt(independentSellRaw) > 0n) {
            await new Promise(resolve => setTimeout(resolve, 1100));
            walletInventorySell = await getJupiterQuote(NBD, USDC, independentSellRaw);
          }
          let sell: any = { ok: false, error: "Skipped because the matching buy quote failed.", transaction_created: false };
          if (buy.ok && positive(buy.out_amount)) {
            await new Promise(resolve => setTimeout(resolve, 1100));
            // Matched quote-only round trip: sell the exact raw NBD amount returned by this buy.
            sell = await getJupiterQuote(NBD, USDC, String(buy.out_amount));
          }
          const buyOutputNbd = buy.ok ? Number(buy.out_amount) / 1_000_000 : null;
          const sellOutputUsdc = sell.ok ? Number(sell.out_amount) / 1_000_000 : null;
          const sellFeeUsdc = sellOutputUsdc !== null ? sellOutputUsdc * solanaFeeRate : null;
          const netRoundTripUsdcOut = sellOutputUsdc !== null ? sellOutputUsdc - (sellFeeUsdc ?? 0) : null;
          const roundTripPnlUsdc = netRoundTripUsdcOut !== null ? netRoundTripUsdcOut - size : null;
          const roundTripReturnPct = roundTripPnlUsdc !== null && size > 0 ? (roundTripPnlUsdc / size) * 100 : null;
          depthQuotes.push({
            size_usdc: size,
            fee_model: { solana_transaction_fee_pct: TRANSACTION_FEES.solana_pct, robinhood_usdg_transaction_fee_pct: TRANSACTION_FEES.robinhood_usdg_pct },
            solana_buy_fee_usdc: buyFeeUsdc,
            usdc_used_for_buy_after_solana_fee: buyAmountAfterFeeUsdc,
            buy_usdc_to_nbd: buy,
            sell_exact_buy_output_nbd_to_usdc: sell,
            wallet_inventory_sell_nbd_to_usdc: walletInventorySell,
            wallet_inventory_sell_amount_raw: independentSellRaw,
            wallet_inventory_sell_amount_nbd: Number(independentSellRaw) / 1_000_000,
            wallet_inventory_sell_is_capped_by_balance: BigInt(scaledSellRaw) > walletNbdRawBig,
            verified_wallet_nbd_balance_raw: walletNbdRaw,
            exact_nbd_amount_sold: buyOutputNbd,
            buy_effective_nbd_per_usdc: buyOutputNbd && size > 0 ? buyOutputNbd / size : null,
            round_trip_usdc_out_before_solana_sell_fee: sellOutputUsdc,
            solana_sell_fee_usdc: sellFeeUsdc,
            net_round_trip_usdc_out_after_transaction_fees: netRoundTripUsdcOut,
            round_trip_pnl_usdc_after_transaction_fees: roundTripPnlUsdc,
            round_trip_return_pct_after_transaction_fees: roundTripReturnPct,
            round_trip_profitable_after_transaction_fees: roundTripPnlUsdc !== null ? roundTripPnlUsdc > 0 : null,
            both_directions_quoted: !!(buy.ok && sell.ok),
            both_wallet_orders_constructed: !!(buy.wallet_order_constructed && sell.wallet_order_constructed)
          });
        }
      }
    }

    const twoWayRouteVerified = !!(buyBaseline?.ok && sellBaseline?.ok && buyBaseline?.wallet_order_constructed && sellBaseline?.wallet_order_constructed);
    let indicativePrice: number | null = null;
    if (twoWayRouteVerified) {
      const nbdOutForOneUsdc = Number(buyBaseline.out_amount) / 1_000_000;
      const usdcOutFor100kNbd = Number(sellBaseline.out_amount) / 1_000_000;
      const buyPrice = nbdOutForOneUsdc > 0 ? 1 / nbdOutForOneUsdc : 0;
      const sellPrice = usdcOutFor100kNbd / 100_000;
      if (positive(buyPrice) && positive(sellPrice)) indicativePrice = (buyPrice + sellPrice) / 2;
    }

    const depthComplete = depthQuotes.length === TEST_SIZES_USDC.length;
    const depthPassCount = depthQuotes.filter(q =>
      q.both_directions_quoted && q.both_wallet_orders_constructed &&
      q.buy_usdc_to_nbd?.read_only_simulation?.attempted === true &&
      q.buy_usdc_to_nbd?.read_only_simulation?.ok === true &&
      q.sell_exact_buy_output_nbd_to_usdc?.read_only_simulation?.attempted === true &&
      q.sell_exact_buy_output_nbd_to_usdc?.read_only_simulation?.ok === true
    ).length;
    for (const q of depthQuotes) {
      q.both_unsigned_simulations_passed =
        q.buy_usdc_to_nbd?.read_only_simulation?.attempted === true &&
        q.buy_usdc_to_nbd?.read_only_simulation?.ok === true &&
        q.sell_exact_buy_output_nbd_to_usdc?.read_only_simulation?.attempted === true &&
        q.sell_exact_buy_output_nbd_to_usdc?.read_only_simulation?.ok === true;
    }
    const depthStatus = !depthComplete ? "not_completed" :
      depthPassCount === TEST_SIZES_USDC.length ? "all_test_sizes_returned_two_way_quotes_and_simulations_passed" :
      depthPassCount > 0 ? "some_test_sizes_returned_two_way_quotes_and_simulations_passed" : "no_test_sizes_returned_two_way_quotes_and_simulations_passed";

    let snapshotsSaved = 0;
    if (poolIdentityVerified && registryMatches && twoWayRouteVerified && positive(indicativePrice)) {
      const snapshot = {
        market_id: "solana_nbd_usdc",
        price_usd: indicativePrice,
        liquidity_usd: null,
        volume_24h_usd: 0,
        source: "meteora_dbc_verified_quote_mints_jupiter_baseline_and_depth_quotes",
        observed_at: new Date().toISOString()
      };
      const saved = await fetch(PROJECT_URL + "/rest/v1/price_snapshots", {
        method: "POST",
        headers: { ...marketHeaders, Prefer: "return=minimal" },
        body: JSON.stringify(snapshot)
      });
      if (!saved.ok) throw new Error("Snapshot insert failed: " + saved.status + " " + (await saved.text()).slice(0, 180));
      snapshotsSaved = 1;
    }

    return new Response(JSON.stringify({
      ok: true,
      mode: "meteora_jupiter_wallet_bound_orders_with_independent_inventory_sell_depth_and_exact_amount_round_trip_quotes",
      trading_enabled: false,
      market_enabled: false,
      snapshots_saved: snapshotsSaved,
      result: {
        pool_address: POOL,
        config_address: configAddress,
        pool_kind: poolResult.isTransferHookPool ? "transfer_hook" : "standard_dbc",
        base_mint: baseMint,
        quote_mint_from_pool_config: quoteMint,
        base_vault: baseVault,
        quote_vault: quoteVault,
        base_vault_mint: baseVaultMint,
        quote_vault_mint: quoteVaultMint,
        base_vault_balance: baseBalance.value.uiAmountString,
        quote_vault_balance_usdc: quoteBalance.value.uiAmountString,
        base_reserve_raw: baseReserveRaw,
        quote_reserve_raw: quoteReserveRaw,
        lifecycle: {
          is_migrated: isMigrated,
          state: poolLifecycle,
          migration_option: config.migrationOption ?? null,
          quote_reserve_usdc_curve_accounting: curveQuoteReserveUsdc,
          migration_quote_threshold_usdc: migrationThresholdUsdc,
          quote_curve_progress: curveProgress,
          quote_curve_progress_pct: curveProgressPct,
          diagnostic_error: curveStateError,
          liquidity_interpretation: isMigrated
            ? "DBC pool migrated; successor DAMM pool and its positions/reserves must be measured separately."
            : "Active bonding curve. Curve reserves and token vault balances are not independently withdrawable LP liquidity or total pool TVL."
        },
        pool_identity_verified: poolIdentityVerified,
        market_registry_matches: registryMatches,
        jupiter: {
          taker_wallet: TAKER,
          wallet_specific_unsigned_orders_ready: twoWayRouteVerified,
          executable_wallet_route_verified: false,
          executable_verification_note: "Unsigned wallet-bound Jupiter orders are constructed, but no transaction has been simulated, signed, or submitted. This is not yet classified as an executable route.",
          buy_wallet_fundable_baseline_usdc: 0.5,
          buy_wallet_fundable_baseline: buyBaseline,
          sell_100000_nbd_to_usdc: sellBaseline,
          two_way_quote_verified: twoWayRouteVerified,
          error: quoteError,
          trade_size_tests: depthQuotes,
          transaction_fee_assumptions: TRANSACTION_FEES,
        trade_size_test_status: depthStatus,
          trade_sizes_tested_usdc: TEST_SIZES_USDC,
          successful_two_way_test_sizes: depthPassCount,
          note: "Solana 2% is deducted from buy input and sell proceeds. Robinhood/USDG 4% is recorded for future Robinhood-side calculations; no Robinhood route is verified yet. Quotes are not executed trades and exclude any additional fixed network fees."
        },
        indicative_mid_price_usd: indicativePrice,
        liquidity_usd: null,
        liquidity_status: isMigrated ? "successor_damm_pool_measurement_required" : "active_dbc_curve_not_withdrawable_liquidity",
        status: !poolIdentityVerified ? "pool_identity_or_vault_check_failed" :
          !registryMatches ? "market_registry_mismatch" :
          !twoWayRouteVerified ? "pool_verified_jupiter_two_way_route_unverified" :
          !positive(indicativePrice) ? "quotes_returned_but_price_calculation_failed" :
          "pool_and_jupiter_two_way_quotes_verified_depth_tests_" + depthStatus,
        reason: "Wallet-bound unsigned Jupiter orders are constructed for the configured public taker wallet. Unsigned orders are simulated read-only; no signing, submission, or live trade execution occurs. Market remains disabled."
      }
    }), { headers });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      mode: "meteora_config_jupiter_two_way_and_trade_size_depth_quotes",
      trading_enabled: false,
      market_enabled: false,
      snapshots_saved: 0,
      error: error instanceof Error ? error.message : "Unknown error"
    }), { status: 200, headers });
  }
});