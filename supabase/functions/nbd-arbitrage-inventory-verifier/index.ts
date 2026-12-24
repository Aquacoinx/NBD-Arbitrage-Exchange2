import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SOLANA_RPC = "https://api.mainnet-beta.solana.com";
const ROBINHOOD_RPC = "https://rpc.mainnet.chain.robinhood.com";

const WALLETS = {
  solana: "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",
  robinhood: "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa",
};

const ASSETS = [
  { chain: "solana", token_symbol: "NBD", token_address: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx", wallet: WALLETS.solana },
  { chain: "solana", token_symbol: "USDC", token_address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", wallet: WALLETS.solana },
  { chain: "robinhood", token_symbol: "NBB", token_address: "0xfc786a3d29753aea901020c628e57354a1361690", wallet: WALLETS.robinhood },
  { chain: "robinhood", token_symbol: "USDG", token_address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", wallet: WALLETS.robinhood },
];

const headers = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "no-store",
};

async function solRpc(method: string, params: unknown[]) {
  const r = await fetch(SOLANA_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const b = await r.json();
  if (!r.ok || b.error) throw new Error("Solana RPC " + method + ": " + (b.error?.message ?? r.status));
  return b.result;
}

async function evmRpc(method: string, params: unknown[]) {
  const r = await fetch(ROBINHOOD_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000),
  });
  const b = await r.json();
  if (!r.ok || b.error) throw new Error("Robinhood RPC " + method + ": " + (b.error?.message ?? r.status));
  return b.result;
}

function formatUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const fraction = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

async function solanaBalance(asset: typeof ASSETS[number], slot: number) {
  const [supply, accounts] = await Promise.all([
    solRpc("getTokenSupply", [asset.token_address, { commitment: "confirmed" }])
      .catch((e) => { throw new Error(asset.token_symbol + " mint " + asset.token_address + " getTokenSupply failed: " + (e instanceof Error ? e.message : String(e))); }),
    solRpc("getTokenAccountsByOwner", [
      asset.wallet,
      { mint: asset.token_address },
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]).catch((e) => { throw new Error(asset.token_symbol + " mint " + asset.token_address + " getTokenAccountsByOwner failed: " + (e instanceof Error ? e.message : String(e))); }),
  ]);
  const decimals = Number(supply.value.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("Invalid SPL token decimals for " + asset.token_symbol);
  let raw = 0n;
  for (const item of accounts.value ?? []) {
    const parsed = item.account?.data?.parsed?.info?.tokenAmount;
    if (parsed?.amount) raw += BigInt(parsed.amount);
  }
  return {
    chain: asset.chain, token_symbol: asset.token_symbol, token_address: asset.token_address,
    wallet_address: asset.wallet, available_amount: formatUnits(raw, decimals),
    verification_status: "verified", observed_at: new Date().toISOString(),
    block_number: String(slot), token_decimals: decimals, balance_source: "solana_mainnet_confirmed_rpc",
  };
}

async function robinhoodBalance(asset: typeof ASSETS[number], blockNumber: string) {
  const walletWord = asset.wallet.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const [balanceRaw, decimalsRaw] = await Promise.all([
    evmRpc("eth_call", [{ to: asset.token_address, data: "0x70a08231" + walletWord }, blockNumber]),
    evmRpc("eth_call", [{ to: asset.token_address, data: "0x313ce567" }, blockNumber]),
  ]);
  const decimals = Number(BigInt(decimalsRaw));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("Invalid ERC-20 decimals for " + asset.token_symbol);
  const raw = BigInt(balanceRaw);
  return {
    chain: asset.chain, token_symbol: asset.token_symbol, token_address: asset.token_address.toLowerCase(),
    wallet_address: asset.wallet, available_amount: formatUnits(raw, decimals),
    verification_status: "verified", observed_at: new Date().toISOString(),
    block_number: BigInt(blockNumber).toString(), token_decimals: decimals,
    balance_source: "robinhood_chain_confirmed_rpc",
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET") return new Response(JSON.stringify({ ok: false, error: "GET required" }), { status: 405, headers });
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("Missing Supabase function credentials.");

    const [slot, blockNumber, chainId] = await Promise.all([
      solRpc("getSlot", [{ commitment: "confirmed" }]),
      evmRpc("eth_blockNumber", []),
      evmRpc("eth_chainId", []),
    ]);
    if (Number(BigInt(chainId)) !== 4663) throw new Error("Robinhood RPC chain ID mismatch: expected 4663.");

    const rows = await Promise.all([
      solanaBalance(ASSETS[0], Number(slot)),
      solanaBalance(ASSETS[1], Number(slot)),
      robinhoodBalance(ASSETS[2], blockNumber),
      robinhoodBalance(ASSETS[3], blockNumber),
    ]);

    const response = await fetch(
      SUPABASE_URL + "/rest/v1/inventory?on_conflict=chain,token_address",
      {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: "Bearer " + SERVICE_KEY,
          "Content-Type": "application/json",
          "Accept-Profile": "arbitrage",
          "Content-Profile": "arbitrage",
          Prefer: "resolution=merge-duplicates,return=representation",
        },
        body: JSON.stringify(rows),
        signal: AbortSignal.timeout(20000),
      },
    );
    const saved = await response.json().catch(() => null);
    if (!response.ok) throw new Error("Inventory database upsert failed (" + response.status + "): " + JSON.stringify(saved));

    return new Response(JSON.stringify({
      ok: true, read_only: true, trading_enabled: false,
      wallet_addresses: WALLETS,
      verified_asset_count: rows.length,
      assets: rows.map((r) => ({
        chain: r.chain, token_symbol: r.token_symbol, wallet_address: r.wallet_address,
        balance: r.available_amount, decimals: r.token_decimals,
        verification_status: r.verification_status, block_number: r.block_number,
        observed_at: r.observed_at, balance_source: r.balance_source,
      })),
      database_rows_saved: Array.isArray(saved) ? saved.length : null,
      checked_at: new Date().toISOString(),
    }), { headers });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false, read_only: true, trading_enabled: false,
      error: error instanceof Error ? error.message : "Unknown inventory verification error",
      checked_at: new Date().toISOString(),
    }), { status: 200, headers });
  }
});