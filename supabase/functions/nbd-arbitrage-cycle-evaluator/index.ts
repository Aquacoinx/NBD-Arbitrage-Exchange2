import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { SOLANA_USDC_MINT, MIN_NET_PROFIT_BPS, MAX_NET_PROFIT_BPS } from "../_shared/leg1-configuration.ts";

const URL = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "no-store"
};

async function requestJson(path: string, method = "GET", body?: unknown) {
  const response = await fetch(URL + path, {
    method,
    headers: {
      apikey: KEY,
      Authorization: "Bearer " + KEY,
      "Content-Type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(55000)
  });
  const data = await response.json().catch(() => null);
  return { http_status: response.status, http_ok: response.ok, data };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "GET") return new Response(JSON.stringify({
    ok: false, error: "GET required", read_only: true, trading_enabled: false
  }), { status: 405, headers: H });

  try {
    if (!URL || !KEY) throw new Error("Missing Supabase function credentials.");

    const readiness = await requestJson("/functions/v1/nbd-arbitrage-readiness");
    const ready = readiness.data ?? {};
    const checks = ready.checks ?? {};
    const inventoryChecks = Array.isArray(checks.inventory_checks) ? checks.inventory_checks : [];
    const asset = (chain: string, address: string) =>
      inventoryChecks.find((x: any) =>
        x.chain === chain && String(x.token_address).toLowerCase() === address.toLowerCase()
      ) ?? null;

    const solNbd = asset("solana", "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx");
    const solUsdc = asset("solana", "SOLANA_USDC_MINT");
    const rhNbb = asset("robinhood", "0xfc786a3d29753aea901020c628e57354a1361690");
    const rhUsdg = asset("robinhood", "0x5fc5360d0400a0fd4f2af552add042d716f1d168");

    const solana = await requestJson("/functions/v1/nbd-arbitrage-market-feed", "POST", {});
    const robinhood = await requestJson("/functions/v1/robinhood-pons-token-check");

    const solResult = solana.data?.result ?? {};
    const jupiter = solResult.jupiter ?? {};
    const rhMonitor = robinhood.data?.robinhood_route_monitor ?? {};
    const rhQuotes = robinhood.data?.robinhood_curve_quotes ?? {};
    const rhWallet = rhQuotes.wallet_preflight ?? {};

    const executableSolana = checks.solana_executable_route_ready === true;
    const executableRobinhood = checks.robinhood_real_liquidity_and_routes_ready === true;

    const directions = [
      {
        id: "buy_solana_nbd_sell_robinhood_nbb",
        buy: "Buy NBD with USDC on Solana",
        sell: "Sell NBB for USDG on Robinhood Chain",
        required_inventory: {
          solana_usdc: solUsdc,
          robinhood_nbb: rhNbb
        }
      },
      {
        id: "buy_robinhood_nbb_sell_solana_nbd",
        buy: "Buy NBB with USDG on Robinhood Chain",
        sell: "Sell NBD for USDC on Solana",
        required_inventory: {
          robinhood_usdg: rhUsdg,
          solana_nbd: solNbd
        }
      }
    ].map((d: any) => {
      const missing = Object.entries(d.required_inventory)
        .filter(([, v]: [string, any]) => !v?.ready)
        .map(([k, v]: [string, any]) => ({
          asset: k,
          present: v?.present ?? false,
          onchain_verified: v?.onchain_verified ?? false,
          wallet_address_present: v?.wallet_address_present ?? false,
          fresh_within_60_seconds: v?.fresh_within_60_seconds ?? false,
          unreserved_balance_positive: v?.unreserved_balance_positive ?? false
        }));
      const routesReady = executableSolana && executableRobinhood;
      const canEvaluate = routesReady && missing.length === 0;
      return {
        id: d.id,
        buy: d.buy,
        sell: d.sell,
        status: canEvaluate ? "routes_and_inventory_ready_quotes_required" : "blocked",
        net_return_percent: null,
        qualifying_opportunity: false,
        missing_inventory: missing,
        route_requirements: {
          solana_wallet_executable_route_verified: executableSolana,
          robinhood_real_liquidity_and_executable_route_verified: executableRobinhood
        },
        reason: canEvaluate
          ? "Prerequisites are ready, but a fresh same-notional executable quote pair is still required before calculating net return."
          : "This direction is blocked by the specific missing inventory or executable-route checks shown above."
      };
    });

    const depthTests = Array.isArray(jupiter.trade_size_tests) ? jupiter.trade_size_tests : [];
    const independentSellSuccessCount = depthTests.filter((q: any) =>
      q.wallet_inventory_sell_nbd_to_usdc?.ok === true &&
      q.wallet_inventory_sell_nbd_to_usdc?.transaction_created === true
    ).length;
    const independentSellFailureCount = depthTests.length - independentSellSuccessCount;
    const solanaOrderCandidates = [
      jupiter.buy_wallet_fundable_baseline,
      jupiter.sell_100000_nbd_to_usdc,
      ...depthTests.flatMap((q: any) => [
        q.buy_usdc_to_nbd,
        q.sell_exact_buy_output_nbd_to_usdc,
        q.wallet_inventory_sell_nbd_to_usdc
      ])
    ].filter((x: any) => x?.transaction_created === true);
    const simulatedSolanaOrders = solanaOrderCandidates.filter((x: any) =>
      x.read_only_simulation?.attempted === true
    );
    const simulationSuccessCount = simulatedSolanaOrders.filter((x: any) =>
      x.read_only_simulation?.ok === true
    ).length;
    const simulationFailureCount = simulatedSolanaOrders.length - simulationSuccessCount;
    const blockers: string[] = [];
    if (!readiness.http_ok || ready.ok !== true) blockers.push("Readiness endpoint did not return a successful response.");
    if (!solana.http_ok || solana.data?.ok !== true) blockers.push("Solana market feed failed.");
    if (!robinhood.http_ok || robinhood.data?.ok !== true) blockers.push("Robinhood market check failed.");
    if (!executableSolana) blockers.push(checks.solana_wallet_order_ready === true
      ? simulationSuccessCount === solanaOrderCandidates.length && solanaOrderCandidates.length > 0
        ? "Solana unsigned Jupiter orders passed read-only simulation, but signature verification and a fresh matched same-notional buy/sell cycle remain unverified."
        : "Solana wallet-bound unsigned Jupiter orders are constructed, but read-only transaction simulation is incomplete or failed."
      : "Solana wallet-specific orders are not verified; no executable route is available.");
    if (!executableRobinhood) {
      blockers.push("Robinhood does not yet have a verified executable two-way route.");
      if (rhMonitor.active_curve_available === true && rhMonitor.active_curve_is_valid_pre_graduation_venue === true) blockers.push("Robinhood's active Pons bonding curve is recognised as a valid pre-graduation venue; graduation is not required merely to trade on the curve.");
      if (Number(rhQuotes.indicative_sell_quotes_unfundable_count ?? 0) > 0) { const funded = Number(rhQuotes.indicative_sell_quotes_fundable_count ?? 0); const tested = Array.isArray(rhQuotes.sizes_tested_usdg) ? rhQuotes.sizes_tested_usdg : []; blockers.push("Pons real USDG reserve supports only " + funded + " of " + tested.length + " indicative sell-size checks (" + tested.join(", ") + " USDG tested). Larger indicative payouts exceed real reserve; this does not invalidate smaller sizes, but none are executable until exact wallet-specific transaction calls and simulations pass. Virtual reserves remain excluded from payout capacity and profitability."); } else if (Number(rhQuotes.real_quote_payout_capacity_usdg ?? 0) <= 0) blockers.push("Pons has no verified real USDG payout capacity. Virtual reserves are excluded; exact wallet-specific transaction calls and simulations are still required.");
      for (const item of (rhWallet.buy_blockers ?? [])) blockers.push("Robinhood buy-side wallet blocker: " + item + ".");
      for (const item of (rhWallet.sell_blockers ?? [])) blockers.push("Robinhood sell-side wallet blocker: " + item + ".");
    }
    for (const d of directions) {
      for (const item of d.missing_inventory) {
        const msg = d.id + " requires positive, fresh, verified, wallet-linked unreserved inventory for " + item.asset + ".";
        blockers.push(msg);
      }
    }

    const bothDirectionsReady = directions.every((d: any) => d.status === "routes_and_inventory_ready_quotes_required");
    const response = {
      ok: true,
      evaluator: "nbd_cross_chain_read_only_cycle_evaluator",
      evaluator_version: 13,
      read_only: true,
      trading_enabled: false,
      opportunity_signals_enabled: false,
      cross_chain_cycle_ready: bothDirectionsReady && executableSolana && executableRobinhood,
      evaluation_status: bothDirectionsReady && executableSolana && executableRobinhood
        ? "executable_quotes_required_before_profit_calculation"
        : "blocked_no_profit_calculation",
      profit_rules: {
        minimum_net_return_percent: MIN_NET_PROFIT_BPS / 100,
        maximum_normal_qualification_percent: MAX_NET_PROFIT_BPS / 100,
        below_minimum: "not_qualifying",
        above_normal_range: "manual_review",
        fees_included: true
      },
      fee_model: {
        solana_user_fee_percent: 2,
        robinhood_user_fee_percent: 4,
        additional_costs: ["network gas", "route fees", "price impact", "slippage"],
        quote_requirement: "Both legs must be fresh, wallet-compatible, executable quotes for the same tested USD notional."
      },
      directions,
      route_evidence: {
        solana: {
          http_status: solana.http_status,
          two_way_quotes_present: jupiter.two_way_quote_verified === true,
          wallet_transaction_submitted: false,
          unsigned_order_transactions_created: checks.solana_wallet_order_ready === true,
          wallet_bound_unsigned_orders_constructed: checks.solana_wallet_order_ready === true,
          wallet_order_simulation: {
            constructed_unsigned_orders_count: solanaOrderCandidates.length,
            simulation_attempted_count: simulatedSolanaOrders.length,
            simulation_success_count: simulationSuccessCount,
            simulation_failure_count: simulationFailureCount,
            all_constructed_orders_simulated_successfully:
              solanaOrderCandidates.length > 0 &&
              simulatedSolanaOrders.length === solanaOrderCandidates.length &&
              simulationSuccessCount === solanaOrderCandidates.length,
            limitation: "Simulation uses sigVerify=false and a replaced recent blockhash. It does not verify wallet signatures, prove future execution, or submit a transaction."
          },
          taker_wallet: "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",
          executable_wallet_route_verified: executableSolana,
          pool_lifecycle: solResult.lifecycle?.state ?? null,
          quote_only_status: solResult.status ?? solana.data?.error ?? "unavailable",
          jupiter_baseline_buy: jupiter.buy_wallet_fundable_baseline ? {
            notional_usdc: jupiter.buy_wallet_fundable_baseline_usdc ?? null,
            ok: jupiter.buy_wallet_fundable_baseline.ok ?? false,
            http_status: jupiter.buy_wallet_fundable_baseline.http_status ?? null,
            router: jupiter.buy_wallet_fundable_baseline.router ?? null,
            error_code: jupiter.buy_wallet_fundable_baseline.error_code ?? null,
            error: jupiter.buy_wallet_fundable_baseline.error ?? null,
            transaction_created: jupiter.buy_wallet_fundable_baseline.transaction_created ?? false,
            read_only_simulation: jupiter.buy_wallet_fundable_baseline.read_only_simulation ?? null
          } : null,
          jupiter_baseline_sell: jupiter.sell_100000_nbd_to_usdc ? {
            ok: jupiter.sell_100000_nbd_to_usdc.ok ?? false,
            http_status: jupiter.sell_100000_nbd_to_usdc.http_status ?? null,
            router: jupiter.sell_100000_nbd_to_usdc.router ?? null,
            error_code: jupiter.sell_100000_nbd_to_usdc.error_code ?? null,
            error: jupiter.sell_100000_nbd_to_usdc.error ?? null,
            transaction_created: jupiter.sell_100000_nbd_to_usdc.transaction_created ?? false,
            read_only_simulation: jupiter.sell_100000_nbd_to_usdc.read_only_simulation ?? null
          } : null,
          jupiter_depth_diagnostics: Array.isArray(jupiter.trade_size_tests)
            ? jupiter.trade_size_tests.map((q: any) => ({
                size_usdc: q.size_usdc ?? null,
                buy: {
                  ok: q.buy_usdc_to_nbd?.ok ?? false,
                  http_status: q.buy_usdc_to_nbd?.http_status ?? null,
                  error_code: q.buy_usdc_to_nbd?.error_code ?? null,
                  error: q.buy_usdc_to_nbd?.error ?? null,
                  transaction_created: q.buy_usdc_to_nbd?.transaction_created ?? false,
                  read_only_simulation: q.buy_usdc_to_nbd?.read_only_simulation ?? null
                },
                sell: {
                  ok: q.sell_exact_buy_output_nbd_to_usdc?.ok ?? false,
                  http_status: q.sell_exact_buy_output_nbd_to_usdc?.http_status ?? null,
                  error_code: q.sell_exact_buy_output_nbd_to_usdc?.error_code ?? null,
                  error: q.sell_exact_buy_output_nbd_to_usdc?.error ?? null,
                  transaction_created: q.sell_exact_buy_output_nbd_to_usdc?.transaction_created ?? false,
                  read_only_simulation: q.sell_exact_buy_output_nbd_to_usdc?.read_only_simulation ?? null
                },
                independent_wallet_inventory_sell: {
                  ok: q.wallet_inventory_sell_nbd_to_usdc?.ok ?? false,
                  http_status: q.wallet_inventory_sell_nbd_to_usdc?.http_status ?? null,
                  error_code: q.wallet_inventory_sell_nbd_to_usdc?.error_code ?? null,
                  error: q.wallet_inventory_sell_nbd_to_usdc?.error ?? null,
                  transaction_created: q.wallet_inventory_sell_nbd_to_usdc?.transaction_created ?? false,
                  read_only_simulation: q.wallet_inventory_sell_nbd_to_usdc?.read_only_simulation ?? null,
                  amount_nbd: q.wallet_inventory_sell_amount_nbd ?? null,
                  amount_was_capped_by_wallet_balance: q.wallet_inventory_sell_is_capped_by_balance ?? false,
                  verified_wallet_nbd_balance_raw: q.verified_wallet_nbd_balance_raw ?? null
                },
                both_wallet_orders_constructed: q.both_wallet_orders_constructed ?? false
              }))
            : [],
          jupiter_trade_size_test_status: jupiter.trade_size_test_status ?? null,
          independent_wallet_sell_test: {
            tested_sizes_count: depthTests.length,
            wallet_order_construction_success_count: independentSellSuccessCount,
            failed_count: independentSellFailureCount,
            status: depthTests.length > 0 && independentSellSuccessCount === depthTests.length
              ? "all_independent_wallet_sell_orders_constructed_unsigned"
              : independentSellSuccessCount > 0
                ? "some_independent_wallet_sell_orders_constructed_unsigned"
                : "no_independent_wallet_sell_orders_constructed",
            important_limit: "Independent sell orders use existing NBD inventory and are not matched buy/sell cycles. Their unsigned transactions are read-only simulated when a simulation result is present; they are not wallet-signature verified, signed, broadcast, or submitted."
          }
        },
        robinhood: {
          http_status: robinhood.http_status,
          launch_phase: rhMonitor.launch_phase ?? null,
          phase_label: rhMonitor.phase_label ?? null,
          active_curve_available: rhMonitor.active_curve_available === true,
          active_curve_is_valid_pre_graduation_venue: rhMonitor.active_curve_is_valid_pre_graduation_venue === true,
          graduated_v4_pool_registered: rhMonitor.pool_registered === true,
          real_liquidity_verified: rhMonitor.real_liquidity_verified === true,
          executable_two_way_route_verified: rhMonitor.executable_route_verified === true,
          real_usdg_reserve: rhQuotes.real_quote_reserve_usdg ?? null,
          real_quote_payout_capacity_usdg: rhQuotes.real_quote_payout_capacity_usdg ?? null,
          real_quote_reserve_sufficient: rhQuotes.real_quote_reserve_sufficient ?? null,
          tracked_usdg: rhQuotes.tracked_quote_usdg ?? null,
          tracked_quote_payout_capacity_usdg: rhQuotes.tracked_quote_payout_capacity_usdg ?? null,
          indicative_sell_quotes_fundable_count: rhQuotes.indicative_sell_quotes_fundable_count ?? null,
          indicative_sell_quotes_unfundable_count: rhQuotes.indicative_sell_quotes_unfundable_count ?? null,
          wallet_preflight: rhWallet,
          curve_quote_status: rhQuotes.status ?? null,
          sell_quote_fundable_from_real_reserve_count: Array.isArray(rhQuotes.quotes) ? rhQuotes.quotes.filter((q: any) => q.sell_quote_fundable_from_real_reserve === true).length : null,
          sell_quote_unfundable_from_real_reserve_count: Array.isArray(rhQuotes.quotes) ? rhQuotes.quotes.filter((q: any) => q.sell_quote_fundable_from_real_reserve === false).length : null,
          virtual_reserves_suppressed: rhQuotes.virtual_reserves_suppressed === true,
          virtual_reserves_used_for_payout_capacity: rhQuotes.virtual_reserves_used_for_payout_capacity === true,
          virtual_reserves_used_for_profitability: rhQuotes.virtual_reserves_used_for_profitability === true
        }
      },
      readiness: {
        http_status: readiness.http_status,
        cross_chain_cycle_ready: ready.cross_chain_cycle_ready === true,
        inventory_freshness_ok: inventoryChecks.length === 4 && inventoryChecks.every((x: any) => x.fresh_within_60_seconds === true),
        inventory_checks: inventoryChecks
      },
      blockers: [...new Set(blockers)],
      safety: {
        automatic_trading_enabled: false,
        public_trading_enabled: false,
        wallet_signing_enabled: false,
        token_approvals_enabled: false,
        swaps_enabled: false
      },
      next_required_action: !executableRobinhood
        ? "Keep Robinhood trading disabled and do not add more funds. The wallet already has USDG and NBB, but both curve allowances are zero. First verify the exact Pons V2 buy/sell calldata and simulate exact-amount approvals plus small-size trades against live state; do not sign or broadcast anything. The curve supports only the smaller indicative sell sizes at the latest reserve snapshot, and graduation is not required while the active curve remains tradeable."
        : !executableSolana
          ? "Review the read-only Solana simulation results, then obtain a fresh matched same-notional buy/sell test once the wallet has sufficient USDC. No transaction will be signed or submitted."
          : "Resolve the direction-specific inventory blockers, then obtain fresh same-notional executable quotes before calculating net returns.",
      checked_at: new Date().toISOString()
    };
    return new Response(JSON.stringify(response), { headers: H });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      evaluator: "nbd_cross_chain_read_only_cycle_evaluator",
      evaluator_version: 11,
      read_only: true,
      trading_enabled: false,
      opportunity_signals_enabled: false,
      error: error instanceof Error ? error.message : "Unknown evaluator error",
      checked_at: new Date().toISOString()
    }), { status: 200, headers: H });
  }
});