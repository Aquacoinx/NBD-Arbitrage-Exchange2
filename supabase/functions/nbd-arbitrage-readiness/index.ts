import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { SOLANA_USDC_MINT, MIN_NET_PROFIT_BPS, MAX_NET_PROFIT_BPS, isValidNetProfitTargetBps } from "../_shared/leg1-configuration.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

async function readJson(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(25000) });
  const body = await response.json().catch(() => null);
  return { http_ok: response.ok, status: response.status, body };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET") return new Response(JSON.stringify({ ok: false, error: "GET required" }), { status: 405, headers });

  try {
    if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("Missing Supabase function credentials.");
    const dbHeaders = {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      "Accept-Profile": "arbitrage",
      "Content-Profile": "arbitrage",
    };

    // Refresh all four on-chain balances internally so the readiness test does not
    // depend on the user manually running two dashboard tests within 60 seconds.
    const inventoryRefresh = await readJson(SUPABASE_URL + "/functions/v1/nbd-arbitrage-inventory-verifier", {
      method: "GET",
      headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY },
    });
    const inventoryResult = await readJson(SUPABASE_URL + "/rest/v1/inventory?select=chain,token_symbol,token_address,available_amount,reserved_amount,wallet_address,verification_status,observed_at,block_number,token_decimals,balance_source", { headers: dbHeaders });
    const inventoryCheckedAt = Date.now();

    const [solana, robinhood, settingsResult, marketsResult] = await Promise.all([
      readJson(SUPABASE_URL + "/functions/v1/nbd-arbitrage-market-feed", {
        method: "POST",
        headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + SERVICE_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      readJson(SUPABASE_URL + "/functions/v1/robinhood-pons-token-check", { method: "GET", headers: { apikey: SERVICE_KEY } }),
      readJson(SUPABASE_URL + "/rest/v1/exchange_settings?select=minimum_net_profit_bps,automatic_trading_enabled,public_trading_enabled&singleton=eq.true", { headers: dbHeaders }),
      readJson(SUPABASE_URL + "/rest/v1/markets?select=market_id,chain,base_symbol,quote_symbol,enabled,verification_status,pool_address,last_verified_at&order=market_id.asc", { headers: dbHeaders }),
    ]);

    const sol = solana.body?.result ?? {};
    const jup = sol.jupiter ?? {};
    const rh = robinhood.body?.robinhood_route_monitor ?? {};
    const curve = robinhood.body?.robinhood_curve_quotes ?? {};
    const settings = Array.isArray(settingsResult.body) ? settingsResult.body[0] : null;
    const markets = Array.isArray(marketsResult.body) ? marketsResult.body : [];
    const inventory = Array.isArray(inventoryResult.body) ? inventoryResult.body : [];

    const solanaQuotesReady = !!(
      solana.http_ok && sol.pool_identity_verified === true &&
      sol.market_registry_matches === true && jup.two_way_quote_verified === true &&
      Array.isArray(jup.trade_size_tests) &&
      jup.trade_size_tests.some((q: any) => q?.both_directions_quoted === true)
    );
    const solanaWalletOrderReady = jup.wallet_specific_unsigned_orders_ready === true;
    const solanaExecutableReady = false; // Unsigned orders are not simulated or executed; keep executable status false.
    const robinhoodExecutableReady = !!(
      robinhood.http_ok && rh.real_liquidity_verified === true &&
      rh.two_way_quote_verified === true && rh.executable_route_verified === true
    );

    const requiredAssets = [
      { chain: "solana", address: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx" },
      { chain: "solana", address: "SOLANA_USDC_MINT" },
      { chain: "robinhood", address: "0xfc786a3d29753aea901020c628e57354a1361690" },
      { chain: "robinhood", address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168" },
    ];
    const now = Date.now();
    const maxAgeMs = 60_000;
    const inventoryChecks = requiredAssets.map((asset) => {
      const row = inventory.find((x: any) =>
        x.chain === asset.chain && String(x.token_address).toLowerCase() === asset.address.toLowerCase()
      );
      const observedAt = row?.observed_at ? Date.parse(row.observed_at) : NaN;
      const fresh = Number.isFinite(observedAt) && inventoryCheckedAt - observedAt >= 0 && inventoryCheckedAt - observedAt <= maxAgeMs;
      const verified = !!row &&
        row.verification_status === "verified" &&
        typeof row.wallet_address === "string" && row.wallet_address.length > 0 &&
        typeof row.balance_source === "string" && row.balance_source.length > 0 &&
        Number.isFinite(Number(row.available_amount)) &&
        Number.isFinite(Number(row.reserved_amount)) &&
        Number(row.available_amount) > Number(row.reserved_amount) &&
        fresh;
      return {
        chain: asset.chain,
        token_address: asset.address,
        present: !!row,
        onchain_verified: row?.verification_status === "verified",
        fresh_within_60_seconds: fresh,
        wallet_address_present: !!row?.wallet_address,
        unreserved_balance_positive: !!row && Number(row.available_amount) > Number(row.reserved_amount),
        ready: verified,
      };
    });
    const inventoryReady = inventoryChecks.every((x) => x.ready);
    const thresholdReady = isValidNetProfitTargetBps(Number(settings?.minimum_net_profit_bps));

    const blockers: string[] = [];
    if (!solanaQuotesReady) blockers.push("Solana NBD/USDC two-way quote checks are not verified.");
    if (!solanaWalletOrderReady) blockers.push("Solana wallet-bound unsigned Jupiter orders are not yet constructed for both directions.");
    if (!solanaExecutableReady) blockers.push("Solana unsigned wallet orders have not been simulated or otherwise verified as executable; no signing or submission is permitted.");
    if (!robinhoodExecutableReady) blockers.push("Robinhood NBB/USDG real liquidity and executable two-way routes are not verified.");
    if (!inventoryReady) blockers.push("All four asset balances must be independently verified on-chain, linked to wallet addresses, and refreshed within 60 seconds.");
    if (!thresholdReady) blockers.push("Backend minimum net-profit threshold is below 10% or unavailable.");
    if (settings?.automatic_trading_enabled !== false) blockers.push("Automatic trading safety setting is not confirmed disabled.");
    if (settings?.public_trading_enabled !== false) blockers.push("Public trading safety setting is not confirmed disabled.");

    return new Response(JSON.stringify({
      ok: true,
      read_only: true,
      trading_enabled: false,
      opportunity_signals_enabled: false,
      cross_chain_cycle_ready: blockers.length === 0,
      profit_target: {
        minimum_net_profit_bps: settings?.minimum_net_profit_bps ?? null,
        minimum_percent: MIN_NET_PROFIT_BPS / 100,
        maximum_percent_for_normal_qualification: MAX_NET_PROFIT_BPS / 100,
      },
      safety: {
        automatic_trading_enabled: settings?.automatic_trading_enabled ?? null,
        public_trading_enabled: settings?.public_trading_enabled ?? null,
      },
      markets: markets.map((m: any) => ({
        market_id: m.market_id,
        chain: m.chain,
        pair: m.base_symbol + "/" + m.quote_symbol,
        enabled: m.enabled,
        verification_status: m.verification_status,
        pool_address_present: !!m.pool_address,
        last_verified_at: m.last_verified_at,
      })),
      checks: {
        solana_two_way_quotes_ready: solanaQuotesReady,
        solana_wallet_order_ready: solanaWalletOrderReady,
        solana_executable_route_ready: solanaExecutableReady,
        robinhood_real_liquidity_and_routes_ready: robinhoodExecutableReady,
        four_asset_onchain_inventory_ready: inventoryReady,
        inventory_checks: inventoryChecks,
        inventory_record_count: inventory.length,
        inventory_refresh_http_status: inventoryRefresh.status,
        inventory_refresh_ok: inventoryRefresh.http_ok && inventoryRefresh.body?.ok === true,
        inventory_checked_at: new Date(inventoryCheckedAt).toISOString(),
        inventory_max_age_seconds: 60,
        profit_threshold_at_least_10_percent: thresholdReady,
      },
      diagnostics: {
        solana_http_status: solana.status,
        solana_status: sol.status ?? solana.body?.error ?? "unavailable",
        solana_depth_status: jup.trade_size_test_status ?? null,
        solana_wallet_order_status: jup.wallet_specific_unsigned_orders_ready === true ? "both_wallet_bound_unsigned_orders_constructed" : "wallet_bound_orders_not_verified",
        robinhood_http_status: robinhood.status,
        robinhood_status: rh.status ?? robinhood.body?.error ?? "unavailable",
        robinhood_reason: rh.reason ?? curve.reason ?? null,
        robinhood_real_usdg_reserve: curve.real_quote_reserve_usdg ?? null,
        robinhood_virtual_reserves_suppressed: curve.virtual_reserve_quotes_suppressed ?? false,
      },
      blockers,
      next_required_action: blockers.length
        ? "Resolve the listed executable-route, liquidity, on-chain inventory, or configuration blockers. No arbitrage signal is permitted."
        : "Prerequisites verified. The read-only cross-chain quote calculator may now evaluate both directions.",
      checked_at: new Date().toISOString(),
    }), { headers });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      read_only: true,
      trading_enabled: false,
      cross_chain_cycle_ready: false,
      error: error instanceof Error ? error.message : "Unknown readiness check error",
    }), { status: 200, headers });
  }
});