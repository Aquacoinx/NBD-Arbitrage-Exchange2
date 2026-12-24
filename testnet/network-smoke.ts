const runtime = (globalThis as unknown as { Deno: { env: { get(name: string): string | undefined } } }).Deno;
const RH_RPC = runtime.env.get("RH_TESTNET_RPC_URL") ?? "https://rpc.testnet.chain.robinhood.com";
const SOLANA_RPC = runtime.env.get("SOLANA_DEVNET_RPC_URL") ?? "https://api.devnet.solana.com";

async function jsonRpc(url: string, method: string, params: unknown[] = []) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("RPC_HTTP_" + response.status + ":" + method);
  const body = await response.json();
  if (body.error) throw new Error("RPC_ERROR:" + method + ":" + String(body.error.message ?? "unknown"));
  return body.result;
}

const rhChainId = String(await jsonRpc(RH_RPC, "eth_chainId")).toLowerCase();
if (rhChainId !== "0xb626" && BigInt(rhChainId) !== BigInt(46630)) {
  throw new Error("WRONG_ROBINHOOD_TESTNET_CHAIN:" + rhChainId);
}
const rhBlock = await jsonRpc(RH_RPC, "eth_getBlockByNumber", ["latest", false]);
if (!rhBlock?.number || !rhBlock?.hash) throw new Error("ROBINHOOD_TESTNET_LATEST_BLOCK_UNAVAILABLE");

const solanaHealth = await jsonRpc(SOLANA_RPC, "getHealth");
if (solanaHealth !== "ok") throw new Error("SOLANA_DEVNET_NOT_HEALTHY:" + String(solanaHealth));
const solanaVersion = await jsonRpc(SOLANA_RPC, "getVersion");
if (!solanaVersion?.["solana-core"]) throw new Error("SOLANA_DEVNET_VERSION_UNAVAILABLE");

console.log(JSON.stringify({
  read_only: true,
  robinhood: { chain_id: rhChainId, latest_block: rhBlock.number, rpc: RH_RPC },
  solana: { health: solanaHealth, core_version: solanaVersion["solana-core"], rpc: SOLANA_RPC },
  signing_enabled: false,
  broadcasting_enabled: false,
  funds_moved: false,
}, null, 2));

export {};
