import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "npm:viem@2.21.54";

const CURVE = "0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const RPC = "https://rpc.mainnet.chain.robinhood.com";
const ABI = parseAbi([
  "function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)",
  "function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns(uint256 tokensOut)"
]);
const ERC20 = parseAbi([
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)"
]);
const PONS_FEES = parseAbi([
  "function feeBps() view returns(uint256)",
  "function creatorTaxBps() view returns(uint256)"
]);
const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });

async function rpc(method: string, params: unknown[]) {
  const response = await fetch(RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error) throw new Error(JSON.stringify({ method, http_status: response.status, rpc_error: body.error ?? null }));
  return body.result;
}
async function readToken(token: string, method: "balanceOf" | "allowance") {
  const data = method === "balanceOf"
    ? encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [WALLET] })
    : encodeFunctionData({ abi: ERC20, functionName: "allowance", args: [WALLET, CURVE] });
  const result = String(await rpc("eth_call", [{ to: token, data }, "latest"]));
  return BigInt(decodeFunctionResult({ abi: ERC20, functionName: method, data: result as `0x${string}` }));
}
function floorBps(raw: string, bps: number) {
  return (BigInt(raw) * BigInt(10000 - bps) / 10000n).toString();
}
function validRaw(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value);
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: HEADERS });
  if (req.method !== "GET") return reply({ ok: false, error: "GET only", read_only: true }, 405);
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceKey) throw new Error("Required server configuration unavailable.");

    const url = new URL(req.url);
    const probeUrl = new URL(supabaseUrl + "/functions/v1/round-cycle-pons-exact-amount-quote-probe");
    probeUrl.searchParams.set("nbb_amount", url.searchParams.get("nbb_amount") ?? "1000");
    probeUrl.searchParams.set("link_usdg_from_nbb", "true");
    const probeResponse = await fetch(probeUrl, {
      method: "GET",
      headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey, Accept: "application/json" },
      signal: AbortSignal.timeout(60000)
    });
    const probe = await probeResponse.json().catch(() => null);
    if (!probeResponse.ok || probe?.ok !== true || probe?.identity_verified !== true ||
        probe?.chain_id !== 4663 || String(probe?.curve ?? "").toLowerCase() !== CURVE.toLowerCase() || probe?.handoff?.exact_match !== true) {
      return reply({
        ok: false, status: "BLOCKED_UPSTREAM_PONS_QUOTE_PROBE",
        upstream_http_status: probeResponse.status, upstream_quotes: probe?.quotes ?? null,
        read_only: true, execution_authorized: false, funds_moved: false
      });
    }

    const sell = probe.quotes?.nbb_to_usdg;
    const buy = probe.quotes?.usdg_to_nbb;
    if (!sell?.quote_found || !buy?.quote_found ||
        sell.input_asset?.toLowerCase() !== NBB || sell.output_asset?.toLowerCase() !== USDG ||
        buy.input_asset?.toLowerCase() !== USDG || buy.output_asset?.toLowerCase() !== NBB ||
        !validRaw(sell.input_amount_raw) || !validRaw(sell.output_amount_raw) ||
        !validRaw(buy.input_amount_raw) || !validRaw(buy.output_amount_raw) || buy.input_amount_raw !== sell.output_amount_raw) {
      return reply({ ok: false, status: "BLOCKED_PONS_QUOTE_IDENTITY_OR_AMOUNT", sell, buy, read_only: true, execution_authorized: false, funds_moved: false });
    }

    const [chain, block, gasPrice, nbbBalance, nbbAllowance, usdgBalance, usdgAllowance, feeBaseRaw, feeCreatorRaw] = await Promise.all([
      rpc("eth_chainId", []), rpc("eth_blockNumber", []), rpc("eth_gasPrice", []),
      readToken(NBB, "balanceOf"), readToken(NBB, "allowance"),
      readToken(USDG, "balanceOf"), readToken(USDG, "allowance"),
      rpc("eth_call", [{ to: CURVE, data: encodeFunctionData({ abi: PONS_FEES, functionName: "feeBps" }) }, "latest"]),
      rpc("eth_call", [{ to: CURVE, data: encodeFunctionData({ abi: PONS_FEES, functionName: "creatorTaxBps" }) }, "latest"])
    ]);
    if (Number(BigInt(chain)) !== 4663) throw new Error("Robinhood chain identity mismatch.");
    const feeBaseBps = Number(BigInt(String(feeBaseRaw)));
    const feeCreatorBps = Number(BigInt(String(feeCreatorRaw)));
    const feeTotalBps = feeBaseBps + feeCreatorBps;
    if (!Number.isInteger(feeBaseBps) || !Number.isInteger(feeCreatorBps) ||
        feeBaseBps < 0 || feeCreatorBps < 0 || feeTotalBps > 10000) {
      throw new Error("PonsFamily on-chain fee getters returned an invalid fee schedule.");
    }

    const sellInput = BigInt(sell.input_amount_raw), buyInput = BigInt(buy.input_amount_raw);
    const balances = {
      nbb_balance_raw: nbbBalance.toString(), nbb_allowance_raw: nbbAllowance.toString(),
      usdg_balance_raw: usdgBalance.toString(), usdg_allowance_raw: usdgAllowance.toString()
    };
    if (nbbBalance < sellInput || nbbAllowance < sellInput || usdgBalance < buyInput || usdgAllowance < buyInput) {
      return reply({
        ok: false, status: "BLOCKED_PONS_BALANCE_OR_ALLOWANCE", balances_and_allowances: balances,
        required: { nbb_raw: sellInput.toString(), usdg_raw: buyInput.toString() },
        read_only: true, execution_authorized: false, funds_moved: false
      });
    }

    const slippageBps = 50;
    const sellMinimum = floorBps(sell.output_amount_raw, slippageBps);
    const buyMinimum = floorBps(buy.output_amount_raw, slippageBps);
    const sellData = encodeFunctionData({ abi: ABI, functionName: "sell", args: [sellInput, BigInt(sellMinimum), WALLET] });
    const buyData = encodeFunctionData({ abi: ABI, functionName: "buy", args: [buyInput, BigInt(buyMinimum), WALLET] });
    const [sellGas, buyGas, sellCall, buyCall] = await Promise.all([
      rpc("eth_estimateGas", [{ from: WALLET, to: CURVE, data: sellData }]),
      rpc("eth_estimateGas", [{ from: WALLET, to: CURVE, data: buyData }]),
      rpc("eth_call", [{ from: WALLET, to: CURVE, data: sellData }, "latest"]),
      rpc("eth_call", [{ from: WALLET, to: CURVE, data: buyData }, "latest"])
    ]);
    const sellProtectedOutput = BigInt(decodeFunctionResult({ abi: ABI, functionName: "sell", data: String(sellCall) as `0x${string}` }));
    const buyProtectedOutput = BigInt(decodeFunctionResult({ abi: ABI, functionName: "buy", data: String(buyCall) as `0x${string}` }));
    if (sellProtectedOutput < BigInt(sellMinimum) || buyProtectedOutput < BigInt(buyMinimum)) {
      throw new Error("Protected Pons simulation returned less than its required minimum output.");
    }

    const sellGasBig = BigInt(sellGas), buyGasBig = BigInt(buyGas), gasPriceBig = BigInt(gasPrice);
    return reply({
      ok: true, validator: "round_cycle_pons_execution_preflight", version: 2,
      status: "READ_ONLY_PONS_CURVE_QUOTES_PASSED_ALL_IN_COSTS_UNVERIFIED",
      chain_id: 4663, curve: CURVE, wallet: WALLET,
      market_price_source: "PonsFamily launchpad curve only",
      pons_fee_schedule: {
        verified: true, base_fee_bps: feeBaseBps, creator_tax_bps: feeCreatorBps, total_fee_bps: feeTotalBps,
        source: "PonsFamily on-chain feeBps()/creatorTaxBps() getters",
        fees_already_included_in_quote_output: true,
        additional_fee_deduction_required: false
      },
      quote_probe_block: String(BigInt(probe.observed_block)), observed_block: String(BigInt(block)),
      slippage_tolerance_bps: slippageBps, balances_and_allowances: balances,
      usdg_handoff: { leg3_output_raw: sell.output_amount_raw, leg4_input_raw: buy.input_amount_raw, exact_match: buy.input_amount_raw === sell.output_amount_raw },
      sell: {
        input_nbb_raw: sellInput.toString(), quoted_usdg_raw: sell.output_amount_raw,
        protected_usdg_raw: sellProtectedOutput.toString(), min_usdg_out_raw: sellMinimum,
        gas_estimate: sellGasBig.toString(), min_output_call_passed: true
      },
      buy: {
        input_usdg_raw: buyInput.toString(), quoted_nbb_raw: buy.output_amount_raw,
        protected_nbb_raw: buyProtectedOutput.toString(), min_nbb_out_raw: buyMinimum,
        gas_estimate: buyGasBig.toString(), min_output_call_passed: true
      },
      gas_price_wei: gasPriceBig.toString(),
      estimated_total_pons_gas_units: (sellGasBig + buyGasBig).toString(),
      estimated_total_pons_gas_cost_wei: ((sellGasBig + buyGasBig) * gasPriceBig).toString(),
      gas_cost_usd: null, all_in_costs_confirmed: false, executable_route_confirmed: false,
      market_price_source: "PonsFamily launchpad curve only",
      independent_nbb_or_usdg_market_reference_required: false,
      fee_breakdown_verified: true,
      unresolved: [
        "Gas token USD conversion is not yet verified; do not assume USDG parity or use external NBB/USDG market prices.",
        "Pons curve state can change before execution; the quote must be refreshed at execution time.",
        "Relay and Jupiter fees, cross-chain settlement and refund costs remain unconfirmed.",
        "The final participant NBD bonus must be sized separately using an exact-size Meteora DBC NBD-to-USDC quote."
      ],
      read_only: true, pons_curve_quotes_verified: true, execution_ready: false, execution_authorized: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false,
      approvals_enabled: false, swaps_enabled: false, funds_moved: false, checked_at: new Date().toISOString()
    });
  } catch (error) {
    return reply({
      ok: false, validator: "round_cycle_pons_execution_preflight", version: 2,
      status: "BLOCKED_PONS_EXECUTION_PREFLIGHT",
      error: error instanceof Error ? error.message : String(error),
      read_only: true, execution_ready: false, execution_authorized: false,
      trading_enabled: false, signing_enabled: false, broadcasting_enabled: false,
      approvals_enabled: false, swaps_enabled: false, funds_moved: false, checked_at: new Date().toISOString()
    });
  }
});
