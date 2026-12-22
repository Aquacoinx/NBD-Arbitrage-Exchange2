/// <reference lib="deno.ns" />
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, decodeFunctionResult, parseAbi, type Address, type Hex } from "npm:viem@2.21.54";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";
import { PONS_V2_CURVE_TRADE_ABI } from "../_shared/pons-v2-curve-events.ts";

const RPC = "https://rpc.mainnet.chain.robinhood.com";
const NBB: Address = "0xfc786a3d29753aea901020c628e57354a1361690";
const USDG: Address = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const WALLET: Address = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const CURVE_RESERVE_SELECTOR = "0x4f1f58fd";
const CURVE_FEE_BPS_SELECTOR = "0x24a9d853";
const CREATOR_TAX_BPS_SELECTOR = "0xc1bb8901";
const PONS_V2_FACTORY: Address = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";
const LAUNCH_SWEPT_TOPIC = "0xcdb72f157fd3666758a6ce201387ffb52038c7562e4fff352828da1096c4b6b4";
const POOL_GRADUATED_TOPIC = "0x0a44ef75df69c534f43cd6c1aa3ef8983065fe5fe79ef9e79f6494e6f258c259";
const GRADUATION_LOCKED_TOPIC = "0xa0a18f5bf205becee8b268d7cf69addab8548ae8ef361791464cf0e0e17c1361";
const LAUNCH_FORCE_SWEPT_TOPIC = "0x52c1a28345695afc7f6b7629133124dec5d61ee745affd65e4fd2a776bc05840";
const LAUNCH_GRADUATION_RESCUED_TOPIC = "0x7017304fdd491394686dce984eac721f0be1a22228346210f16694772bde44ca";
const curveTradeAbi = parseAbi([...PONS_V2_CURVE_TRADE_ABI]);
const erc20Abi = parseAbi([
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function decimals() view returns(uint8)",
]);
const H = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: H });

async function rpc(method: string, params: unknown[]) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const json: any = await response.json().catch(() => ({}));
  if (!response.ok || json.error) throw new Error(JSON.stringify({ method, status: response.status, error: json.error ?? null }));
  return json.result;
}
async function call(to: Address, data: Hex): Promise<Hex> {
  return await rpc("eth_call", [{ to, data }, "latest"]) as Hex;
}
async function readUint(to: Address, data: Hex): Promise<bigint> {
  const raw = await call(to, data);
  return BigInt(raw || "0x0");
}
function word(value: string) {
  return value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}
function amountRaw(value: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error("Invalid decimal amount.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error("Amount has too many decimal places.");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
}
function fmt(value: bigint, decimals: number) {
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const fraction = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}
function min(a: bigint, b: bigint) { return a < b ? a : b; }

async function resolveNbbCurve(req: Request) {
  const base = Deno.env.get("SUPABASE_URL");
  if (!base) throw new Error("SUPABASE_URL_UNAVAILABLE");
  const url = new URL(base + "/functions/v1/pons-v2-token-curve-resolver");
  url.searchParams.set("token_address", NBB);
  const response = await fetch(url, {
    headers: forwardedAdminHeaders(req),
    signal: AbortSignal.timeout(20000),
  });
  const data: any = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true) throw new Error("PONS_V2_CURVE_RESOLUTION_FAILED:" + JSON.stringify({ status: response.status, data }));
  const launch = (data.decoded_factory_events ?? []).find((event: any) => event.event_name === "TokenLaunched");
  const fields = Object.fromEntries((launch?.fields ?? []).map((field: any) => [field.name, field.value]));
  const curve = String(data.curve_address ?? fields.curve ?? "");
  const token = String(data.token_address_requested ?? fields.token ?? "");
  const pairToken = String(data.pair_token ?? fields.pairToken ?? "");
  const graduationThreshold = BigInt(String(fields.graduationThreshold ?? "0"));
  if (data.resolution_status !== "RESOLVED_FROM_VERIFIED_ABI_AND_RECEIPT") throw new Error("PONS_V2_CURVE_NOT_RESOLVED_FROM_VERIFIED_FACTORY_RECEIPT");
  if (token.toLowerCase() !== NBB.toLowerCase() || pairToken.toLowerCase() !== USDG.toLowerCase()) throw new Error("PONS_V2_TOKEN_OR_PAIR_TOKEN_MISMATCH");
  if (!/^0x[0-9a-fA-F]{40}$/.test(curve) || graduationThreshold <= 0n) throw new Error("PONS_V2_CURVE_OR_GRADUATION_THRESHOLD_INVALID");
  return { curve: curve as Address, pairToken: pairToken as Address, graduationThreshold, launchTxHash: data.factory_launch_transaction_hash ?? data.tx_hash ?? null, resolverVersion: data.version };
}

async function simulateBuy(curve: Address, amount: bigint) {
  const data = encodeFunctionData({
    abi: curveTradeAbi,
    functionName: "buy",
    args: [amount, 0n, WALLET],
  });
  const result = await rpc("eth_call", [{ from: WALLET, to: curve, data }, "latest"]) as Hex;
  const output = decodeFunctionResult({ abi: PONS_V2_CURVE_TRADE_ABI, functionName: "buy", data: result }) as bigint;
  const gas = await rpc("eth_estimateGas", [{ from: WALLET, to: curve, data }]) as Hex;
  return { output, gas: BigInt(gas) };
}
async function simulateSell(curve: Address, amount: bigint) {
  const data = encodeFunctionData({
    abi: PONS_V2_CURVE_TRADE_ABI,
    functionName: "sell",
    args: [amount, 0n, WALLET],
  });
  const result = await rpc("eth_call", [{ from: WALLET, to: curve, data }, "latest"]) as Hex;
  const output = decodeFunctionResult({ abi: PONS_V2_CURVE_TRADE_ABI, functionName: "sell", data: result }) as bigint;
  const gas = await rpc("eth_estimateGas", [{ from: WALLET, to: curve, data }]) as Hex;
  return { output, gas: BigInt(gas) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "GET") return reply({ ok: false, error: "GET_ONLY", read_only: true }, 405);
  const authFailure = await adminAuthFailure(req);
  if (authFailure) return authFailure;

  try {
    const url = new URL(req.url);
    const requestedUsdg = url.searchParams.get("usdg_amount") ?? "0.3";
    const requestedNbb = url.searchParams.get("nbb_amount") ?? "100000";
    const [chainIdHex, blockHex, nbbDecimalsRaw, usdgDecimalsRaw] = await Promise.all([
      rpc("eth_chainId", []),
      rpc("eth_blockNumber", []),
      call(NBB, encodeFunctionData({ abi: erc20Abi, functionName: "decimals" })),
      call(USDG, encodeFunctionData({ abi: erc20Abi, functionName: "decimals" })),
    ]);
    const chainId = Number(BigInt(chainIdHex as string));
    const nbbDecimals = Number(decodeFunctionResult({ abi: erc20Abi, functionName: "decimals", data: nbbDecimalsRaw as Hex }));
    const usdgDecimals = Number(decodeFunctionResult({ abi: erc20Abi, functionName: "decimals", data: usdgDecimalsRaw as Hex }));
    if (chainId !== 4663) throw new Error("WRONG_CHAIN_EXPECTED_4663");
    if (nbbDecimals !== 18 || usdgDecimals !== 6) throw new Error("TOKEN_DECIMALS_MISMATCH");

    const resolved = await resolveNbbCurve(req);
    const curve = resolved.curve;
    const curveCode = String(await rpc("eth_getCode", [curve, "latest"]));
    if (curveCode === "0x") throw new Error("RESOLVED_CURVE_HAS_NO_RUNTIME_CODE");
    if (!resolved.launchTxHash) throw new Error("PONS_V2_LAUNCH_TRANSACTION_HASH_MISSING");
    const launchReceipt: any = await rpc("eth_getTransactionReceipt", [resolved.launchTxHash]);
    if (!launchReceipt?.blockNumber) throw new Error("PONS_V2_LAUNCH_RECEIPT_BLOCK_MISSING");
    const launchBlock = BigInt(launchReceipt.blockNumber);
    const graduationLogs: any[] = await rpc("eth_getLogs", [{
      address: PONS_V2_FACTORY,
      fromBlock: "0x" + launchBlock.toString(16),
      toBlock: "latest",
      topics: [[LAUNCH_SWEPT_TOPIC, POOL_GRADUATED_TOPIC, GRADUATION_LOCKED_TOPIC, LAUNCH_FORCE_SWEPT_TOPIC, LAUNCH_GRADUATION_RESCUED_TOPIC], "0x" + word(NBB)],
    }]);
    const graduationEvents = graduationLogs.map((log) => {
      const topic = String(log.topics?.[0] ?? "").toLowerCase();
      const event = topic === POOL_GRADUATED_TOPIC ? "PoolGraduated"
        : topic === LAUNCH_SWEPT_TOPIC ? "LaunchSwept"
        : topic === GRADUATION_LOCKED_TOPIC ? "GraduationTokensPermanentlyLocked"
        : topic === LAUNCH_FORCE_SWEPT_TOPIC ? "LaunchForceSwept"
        : topic === LAUNCH_GRADUATION_RESCUED_TOPIC ? "LaunchGraduationRescued" : "UNKNOWN";
      return { event, transaction_hash: log.transactionHash, block_number: log.blockNumber, log_index: log.logIndex };
    });
    const isGraduated = graduationEvents.some((event) => event.event === "PoolGraduated" || event.event === "GraduationTokensPermanentlyLocked");
    const isSwept = graduationEvents.some((event) => event.event === "LaunchSwept" || event.event === "LaunchForceSwept");
    const isRescued = graduationEvents.some((event) => event.event === "LaunchGraduationRescued");
    const lifecycleStatus = isGraduated ? "GRADUATED"
      : isRescued ? "RESCUED_NEEDS_REVIEW"
      : isSwept ? "SWEPT_AWAITING_POOL" : "ACTIVE_PRE_GRADUATION";

    const [nbbBalance, usdgBalance, nbbAllowance, usdgAllowance, reserve, feeBps, creatorTaxBps, gasPrice] = await Promise.all([
      readUint(NBB, encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [WALLET] })),
      readUint(USDG, encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [WALLET] })),
      readUint(NBB, encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [WALLET, curve] })),
      readUint(USDG, encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [WALLET, curve] })),
      readUint(curve, CURVE_RESERVE_SELECTOR as Hex),
      readUint(curve, CURVE_FEE_BPS_SELECTOR as Hex),
      readUint(curve, CREATOR_TAX_BPS_SELECTOR as Hex),
      rpc("eth_gasPrice", []),
    ]);
    const graduationStatus = lifecycleStatus === "ACTIVE_PRE_GRADUATION" && reserve >= resolved.graduationThreshold
      ? "GRADUATION_PENDING" : lifecycleStatus;
    const curveActive = graduationStatus === "ACTIVE_PRE_GRADUATION";
    const requestedUsdgRaw = amountRaw(requestedUsdg, usdgDecimals);
    const requestedNbbRaw = amountRaw(requestedNbb, nbbDecimals);
    if (requestedUsdgRaw <= 0n || requestedNbbRaw <= 0n) throw new Error("QUOTE_AMOUNTS_MUST_BE_POSITIVE");
    const buyInput = min(requestedUsdgRaw, min(usdgBalance, usdgAllowance));
    const sellInput = min(requestedNbbRaw, min(nbbBalance, nbbAllowance));
    let buy: any = { ok: false, error: "CURVE_NOT_ACTIVE_OR_USDG_BALANCE_ALLOWANCE_ZERO" };
    let sell: any = { ok: false, error: "CURVE_NOT_ACTIVE_OR_NBB_BALANCE_ALLOWANCE_ZERO" };
    if (curveActive && buyInput > 0n) {
      try {
        const quote = await simulateBuy(curve, buyInput);
        buy = {
          ok: true, input_raw: buyInput.toString(), output_raw: quote.output.toString(),
          output_nbb: fmt(quote.output, nbbDecimals), gas_estimate: quote.gas.toString(),
          estimated_gas_fee_wei: (quote.gas * BigInt(gasPrice as string)).toString(),
          estimated_gas_usd: null, gas_usd_valuation_status: "NOT_VALUED_NO_HISTORICAL_ETH_PRICE",
        };
      } catch (error) {
        buy = { ok: false, input_raw: buyInput.toString(), error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (curveActive && sellInput > 0n) {
      try {
        const quote = await simulateSell(curve, sellInput);
        sell = {
          ok: true, input_raw: sellInput.toString(), output_raw: quote.output.toString(),
          output_usdg: fmt(quote.output, usdgDecimals), gas_estimate: quote.gas.toString(),
          estimated_gas_fee_wei: (quote.gas * BigInt(gasPrice as string)).toString(),
          estimated_gas_usd: null, gas_usd_valuation_status: "NOT_VALUED_NO_HISTORICAL_ETH_PRICE",
        };
      } catch (error) {
        sell = { ok: false, input_raw: sellInput.toString(), error: error instanceof Error ? error.message : String(error) };
      }
    }
    return reply({
      ok: true,
      provider: "pons_v2_bonding_curve",
      version: 1,
      read_only: true,
      chain_id: chainId,
      observed_block: String(BigInt(blockHex as string)),
      wallet: WALLET,
      token: NBB,
      quote_asset: USDG,
      curve_address: curve,
      curve_resolution: { launch_tx_hash: resolved.launchTxHash, resolver_version: resolved.resolverVersion, verified_from_factory_receipt: true },
      graduation_evidence: { factory: PONS_V2_FACTORY, launch_block: launchBlock.toString(), history_scanned_through_block: String(BigInt(blockHex as string)), history_complete: true, events: graduationEvents },
      curve_state: {
        quote_reserve_raw: reserve.toString(),
        quote_reserve_usdg: fmt(reserve, usdgDecimals),
        graduation_threshold_raw: resolved.graduationThreshold.toString(),
        graduation_threshold_usdg: fmt(resolved.graduationThreshold, usdgDecimals),
        is_graduated: isGraduated,
        is_active: curveActive,
        graduation_status: graduationStatus,
        next_venue: isGraduated ? "UNISWAP_V4_PONS_V2_HOOK" : curveActive ? "PONS_V2_BONDING_CURVE" : "NO_TRADE_VENUE_CONFIRMED",
      },
      balances: {
        nbb: fmt(nbbBalance, nbbDecimals),
        usdg: fmt(usdgBalance, usdgDecimals),
        nbb_allowance: fmt(nbbAllowance, nbbDecimals),
        usdg_allowance: fmt(usdgAllowance, usdgDecimals),
        nbb_sell_input: fmt(sellInput, nbbDecimals),
        usdg_buy_input: fmt(buyInput, usdgDecimals),
      },
      contract_fee_bps: Number(feeBps),
      creator_tax_bps: Number(creatorTaxBps),
      current_gas_price_wei: BigInt(gasPrice as string).toString(),
      quotes: { usdg_to_nbb: buy, nbb_to_usdg: sell },
      quote_available: curveActive && buy.ok && sell.ok,
      quote_output_includes_curve_fees_and_creator_tax: true,
      transaction_built: false,
      approval_requested: false,
      approvals_enabled: false,
      swaps_enabled: false,
      transfers_enabled: false,
      payouts_enabled: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      trading_enabled: false,
      ledger_write: false,
      funds_moved: false,
      note: "Read-only eth_call and eth_estimateGas against the token-specific Pons V2 bonding curve. The quote output is already net of curve fee/tax; do not deduct the same charges twice. This is not an execution guarantee or profitability proof.",
    });
  } catch (error) {
    return reply({ ok: false, provider: "pons_v2_bonding_curve", read_only: true, error: error instanceof Error ? error.message : String(error), trading_enabled: false, approvals_enabled: false, swaps_enabled: false, transfers_enabled: false, payouts_enabled: false, funds_moved: false }, 200);
  }
});
