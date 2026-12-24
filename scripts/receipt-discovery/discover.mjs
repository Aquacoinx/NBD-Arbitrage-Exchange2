#!/usr/bin/env node
/**
 * Read-only treasury receipt discovery.
 * Reads public Solana and Robinhood Chain endpoints only. Never signs, broadcasts,
 * submits swaps, writes to Supabase, or creates accounting rows.
 */
import fs from "node:fs/promises";

const CONFIG = {
  since: Number(process.env.SINCE_UNIX || Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000)),
  solanaRpc: process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
  solanaSecondaryRpc: process.env.SOLANA_SECONDARY_RPC_URL || "https://solana-rpc.publicnode.com",
  robinhoodRpc: process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com",
  blockscout: process.env.ROBINHOOD_EXPLORER_API || "https://robinhoodchain.blockscout.com/api/v2",
  solWallet: "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",
  rhWallet: "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa",
  solTokens: {
    USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
    NBD: { mint: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx", decimals: 6 },
  },
  rhTokens: {
    NBB: { address: "0xfc786a3d29753aea901020c628e57354a1361690", decimals: 18 },
    USDG: { address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", decimals: 6 },
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function requestJson(url, init = {}, attempts = 4) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
      return body ? JSON.parse(body) : null;
    } catch (e) {
      last = e;
      if (i + 1 < attempts) await sleep(500 * (i + 1));
    }
  }
  throw last;
}
async function solRpcAt(endpoint, method, params) {
  const j = await requestJson(endpoint, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, 5);
  if (j?.error) throw new Error(`Solana ${method}: ${j.error.message}`);
  return j.result;
}
async function solRpc(method, params) {
  return solRpcAt(CONFIG.solanaRpc, method, params);
}
async function rhRpc(method, params) {
  const j = await requestJson(CONFIG.robinhoodRpc, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (j?.error) throw new Error(`Robinhood ${method}: ${j.error.message}`);
  return j.result;
}
function rawDelta(pre, post) {
  const a = BigInt(pre ?? "0"), b = BigInt(post ?? "0");
  return (b - a).toString();
}
function formatRaw(raw, decimals) {
  const n = BigInt(raw), neg = n < 0n, abs = neg ? -n : n, base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (neg ? "-" : "") + (abs / base).toString() + (frac ? "." + frac : "");
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

async function scanSolana() {
  const wallet = CONFIG.solWallet;
  const tokenAccounts = [{ address: wallet, label: "owner-wallet" }];
  const accountErrors = [];
  for (const [symbol, token] of Object.entries(CONFIG.solTokens)) {
    try {
      const result = await solRpc("getTokenAccountsByOwner", [wallet, { mint: token.mint }, { encoding: "jsonParsed", commitment: "finalized" }]);
      for (const row of result?.value ?? []) tokenAccounts.push({ address: row.pubkey, label: symbol + "-token-account" });
    } catch (e) { accountErrors.push(`${symbol} token-account discovery: ${e.message}`); }
  }
  const uniqueAccounts = [...new Map(tokenAccounts.map(x => [x.address, x])).values()];
  const signatures = new Map();
  const scanErrors = [...accountErrors];
  for (const account of uniqueAccounts) {
    let before, pages = 0, keepGoing = true;
    while (keepGoing && pages < 10) {
      try {
        const page = await solRpc("getSignaturesForAddress", [account.address, { limit: 1000, ...(before ? { before } : {}), commitment: "finalized" }]);
        if (!Array.isArray(page) || page.length === 0) break;
        for (const item of page) {
          if (item.blockTime && item.blockTime >= CONFIG.since) signatures.set(item.signature, item);
        }
        const oldest = page[page.length - 1];
        before = oldest.signature; pages++;
        if (!oldest.blockTime || oldest.blockTime < CONFIG.since || page.length < 1000) keepGoing = false;
      } catch (e) { scanErrors.push(`${account.label} signature scan: ${e.message}`); keepGoing = false; }
    }
  }
  const sigs = [...signatures.entries()];
  const txs = await mapLimit(sigs, 2, async ([signature, signatureInfo]) => {
    try {
      const tx = await solRpc("getTransaction", [signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
      if (!tx?.meta) return { chain: "solana", signature, block_time: signatureInfo.blockTime, found: false };
      const ownerDeltas = {};
      for (const [symbol, token] of Object.entries(CONFIG.solTokens)) {
        let pre = 0n, post = 0n, decimals = token.decimals;
        for (const b of tx.meta.preTokenBalances ?? []) if (b.owner === wallet && b.mint === token.mint) { pre += BigInt(b.uiTokenAmount?.amount ?? "0"); decimals = b.uiTokenAmount?.decimals ?? decimals; }
        for (const b of tx.meta.postTokenBalances ?? []) if (b.owner === wallet && b.mint === token.mint) { post += BigInt(b.uiTokenAmount?.amount ?? "0"); decimals = b.uiTokenAmount?.decimals ?? decimals; }
        const delta = (post - pre).toString();
        if (delta !== "0") ownerDeltas[symbol] = { mint: token.mint, raw_delta: delta, amount_delta: formatRaw(delta, decimals), decimals };
      }
      const accountKeys = tx.transaction?.message?.accountKeys ?? [];
      const feePayer = typeof accountKeys[0] === "string" ? accountKeys[0] : accountKeys[0]?.pubkey;
      return {
        chain: "solana", signature, slot: tx.slot, block_time: tx.blockTime ?? signatureInfo.blockTime,
        success: tx.meta.err === null, fee_payer: feePayer ?? null, owner_token_deltas: ownerDeltas,
        network_fee_lamports: tx.meta.fee ?? null, transaction_error: tx.meta.err ?? null,
        source: "Solana finalized getTransaction; aggregated pre/post token balances for treasury owner",
      };
    } catch (e) { return { chain: "solana", signature, block_time: signatureInfo.blockTime, error: e.message }; }
  });
  return { wallet, token_accounts_scanned: uniqueAccounts, signatures_found: sigs.length, transactions: txs, errors: scanErrors };
}

async function verifySolanaCandidatesSecondSource(transactions) {
  const candidates = transactions.filter(x => x.success && x.candidate_labels?.length);
  const checked = await mapLimit(candidates, 1, async (candidate) => {
    try {
      const tx = await solRpcAt(CONFIG.solanaSecondaryRpc, "getTransaction", [
        candidate.signature,
        { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 1 },
      ]);
      if (!tx?.meta) return { signature: candidate.signature, second_source_found: false };
      const ownerDeltas = {};
      for (const [symbol, token] of Object.entries(CONFIG.solTokens)) {
        let pre = 0n, post = 0n, decimals = token.decimals;
        for (const b of tx.meta.preTokenBalances ?? []) if (b.owner === CONFIG.solWallet && b.mint === token.mint) { pre += BigInt(b.uiTokenAmount?.amount ?? "0"); decimals = b.uiTokenAmount?.decimals ?? decimals; }
        for (const b of tx.meta.postTokenBalances ?? []) if (b.owner === CONFIG.solWallet && b.mint === token.mint) { post += BigInt(b.uiTokenAmount?.amount ?? "0"); decimals = b.uiTokenAmount?.decimals ?? decimals; }
        const delta = (post - pre).toString();
        if (delta !== "0") ownerDeltas[symbol] = { mint: token.mint, raw_delta: delta, amount_delta: formatRaw(delta, decimals), decimals };
      }
      const sameDeltas = JSON.stringify(Object.fromEntries(Object.entries(ownerDeltas).sort())) === JSON.stringify(Object.fromEntries(Object.entries(candidate.owner_token_deltas ?? {}).sort()));
      const sameFee = Number(tx.meta.fee) === Number(candidate.network_fee_lamports);
      const sameSuccess = (tx.meta.err === null) === candidate.success;
      return {
        signature: candidate.signature, second_source_found: true,
        second_source: "PublicNode Solana mainnet RPC getTransaction finalized",
        slot: tx.slot, success: tx.meta.err === null, network_fee_lamports: tx.meta.fee,
        owner_token_deltas: ownerDeltas,
        cross_source_match: sameDeltas && sameFee && sameSuccess,
        checks: { token_balance_deltas_match: sameDeltas, network_fee_match: sameFee, success_status_match: sameSuccess },
      };
    } catch (e) {
      return { signature: candidate.signature, second_source_found: false, error: e.message };
    }
  });
  return {
    endpoint: CONFIG.solanaSecondaryRpc,
    independent_provider: "PublicNode",
    candidates_checked: candidates.length,
    matched: checked.filter(x => x.cross_source_match === true).length,
    mismatched: checked.filter(x => x.cross_source_match === false).length,
    unavailable: checked.filter(x => x.second_source_found === false).length,
    receipts: checked,
  };
}

async function pagedExplorer(path) {
  const all = []; let params = {};
  for (let page = 0; page < 20; page++) {
    const url = new URL(CONFIG.blockscout + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const data = await requestJson(url.toString());
    all.push(...(data?.items ?? []));
    if (!data?.next_page_params) break;
    params = data.next_page_params;
  }
  return all;
}
async function scanRobinhood() {
  const wallet = CONFIG.rhWallet.toLowerCase();
  const errors = [];
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const walletTopic = "0x" + wallet.slice(2).padStart(64, "0");
  const providers = [
    { name: "Triport public Robinhood RPC", url: "https://triport.io/public/robinhood" },
    { name: "Eira Nodes Robinhood RPC", url: "https://rpc.eiranodes.dev" },
    { name: "Robinhood official public RPC", url: CONFIG.robinhoodRpc },
  ];
  let provider = null;
  let nextRpcSlot = 0;
  async function call(url, method, params) {
    const slot = Math.max(Date.now(), nextRpcSlot);
    nextRpcSlot = slot + 350;
    await sleep(Math.max(0, slot - Date.now()));
    const j = await requestJson(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }, 3);
    if (j?.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  }
  for (const candidate of providers) {
    try {
      const chainId = await call(candidate.url, "eth_chainId", []);
      if (String(chainId).toLowerCase() !== "0x1237") throw new Error(`wrong chain id ${chainId}`);
      await call(candidate.url, "eth_blockNumber", []);
      provider = candidate;
      break;
    } catch (e) { errors.push(`${candidate.name} unavailable: ${e.message}`); }
  }
  if (!provider) return {
    wallet, chain_id: 4663, explorer_transactions_indexed: 0, explorer_token_transfers_indexed: 0,
    receipts: [], indexed_transfers: [], errors,
    direct_rpc: { status: "BLOCKED", reason: "No alternative endpoint passed eth_chainId=4663 and eth_blockNumber checks." },
  };

  const headHex = await call(provider.url, "eth_blockNumber", []);
  const head = Number(BigInt(headHex));
  async function blockAt(n) { return call(provider.url, "eth_getBlockByNumber", ["0x" + n.toString(16), false]); }
  let lo = 0, hi = head;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const b = await blockAt(mid);
    if (!b?.timestamp) throw new Error(`Missing timestamp at block ${mid}`);
    if (Number(BigInt(b.timestamp)) < CONFIG.since) lo = mid + 1; else hi = mid;
  }
  const fromBlock = lo;
  const allLogs = [];
  const logErrors = [];
  async function queryRange(token, directionTopic, from, to) {
    try {
      const logs = await call(provider.url, "eth_getLogs", [{
        fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16),
        address: token.address,
        topics: directionTopic === "out"
          ? [transferTopic, walletTopic]
          : [transferTopic, null, walletTopic],
      }]);
      allLogs.push(...(logs ?? []));
    } catch (e) {
      const retryableRangeLimit = /too many results|query timeout|range.*too large|block range/i.test(e.message);
      if (retryableRangeLimit && from < to && (to - from) > 1) {
        const mid = Math.floor((from + to) / 2);
        await queryRange(token, directionTopic, from, mid);
        await queryRange(token, directionTopic, mid + 1, to);
      } else logErrors.push(`${token.address} ${directionTopic} blocks ${from}-${to}: ${e.message}`);
    }
  }
  // Keep every request bounded and retry by bisecting if the endpoint enforces tighter limits.
  const rangeSize = 100000;
  for (const token of Object.values(CONFIG.rhTokens)) {
    for (const direction of ["in", "out"]) {
      for (let from = fromBlock; from <= head; from += rangeSize) {
        await queryRange(token, direction, from, Math.min(head, from + rangeSize - 1));
      }
    }
  }
  const uniqueLogs = [...new Map(allLogs.map(x => [`${x.transactionHash}:${x.logIndex}`, x])).values()];
  const hashes = [...new Set(uniqueLogs.map(x => x.transactionHash).filter(Boolean))];
  const receipts = await mapLimit(hashes, 3, async (hash) => {
    try {
      const [receipt, tx] = await Promise.all([
        call(provider.url, "eth_getTransactionReceipt", [hash]),
        call(provider.url, "eth_getTransactionByHash", [hash]),
      ]);
      if (!receipt || !tx) return { chain: "robinhood", hash, found: false };
      const block = await call(provider.url, "eth_getBlockByNumber", [receipt.blockNumber, false]);
      const tokenDeltas = {};
      for (const [symbol, token] of Object.entries(CONFIG.rhTokens)) {
        let incoming = 0n, outgoing = 0n;
        for (const log of receipt.logs ?? []) {
          if (String(log.address).toLowerCase() !== token.address) continue;
          if (String(log.topics?.[0]).toLowerCase() !== transferTopic) continue;
          const from = "0x" + String(log.topics?.[1] ?? "").slice(-40).toLowerCase();
          const to = "0x" + String(log.topics?.[2] ?? "").slice(-40).toLowerCase();
          const value = BigInt(log.data ?? "0x0");
          if (from === wallet) outgoing += value;
          if (to === wallet) incoming += value;
        }
        const delta = incoming - outgoing;
        if (delta !== 0n) tokenDeltas[symbol] = {
          contract: token.address, raw_delta: delta.toString(),
          amount_delta: formatRaw(delta.toString(), token.decimals), decimals: token.decimals,
          incoming_raw: incoming.toString(), outgoing_raw: outgoing.toString(),
        };
      }
      const gasUsed = BigInt(receipt.gasUsed ?? "0x0");
      const gasPrice = BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? "0x0");
      return {
        chain: "robinhood", hash, block_number: Number(BigInt(receipt.blockNumber)),
        block_time: block?.timestamp ? Number(BigInt(block.timestamp)) : null,
        success: receipt.status === "0x1", from: tx.from, to: tx.to,
        treasury_token_deltas: tokenDeltas, gas_used: gasUsed.toString(),
        effective_gas_price_wei: gasPrice.toString(),
        network_fee_wei: (gasUsed * gasPrice).toString(),
        source: `${provider.name} eth_getLogs + exact transaction receipt and block JSON-RPC`,
      };
    } catch (e) { return { chain: "robinhood", hash, error: e.message }; }
  });
  const indexedTransfers = uniqueLogs.map(x => ({
    hash: x.transactionHash, block_number: Number(BigInt(x.blockNumber)),
    token: x.address, log_index: Number(BigInt(x.logIndex)),
    from: "0x" + String(x.topics?.[1] ?? "").slice(-40).toLowerCase(),
    to: "0x" + String(x.topics?.[2] ?? "").slice(-40).toLowerCase(),
    value_raw: BigInt(x.data ?? "0x0").toString(),
    indexer_source: `${provider.name} eth_getLogs Transfer event; transaction receipt independently fetched by exact hash`,
  }));
  return {
    wallet, chain_id: 4663, explorer_transactions_indexed: 0,
    explorer_token_transfers_indexed: indexedTransfers.length, receipts,
    indexed_transfers: indexedTransfers, errors: [...errors, ...logErrors],
    direct_rpc: {
      status: "QUERIED", provider: provider.name, endpoint: provider.url,
      chain_id_verified: "0x1237", from_block: fromBlock, head_block: head,
      transfer_logs: uniqueLogs.length, unique_transaction_hashes: hashes.length,
      tokens_scanned: Object.entries(CONFIG.rhTokens).map(([symbol, t]) => ({ symbol, contract: t.address })),
    },
  };
}

function classifySolana(tx) {
  if (!tx.success) return [];
  const d = tx.owner_token_deltas ?? {};
  const out = [];
  if (d.USDC?.raw_delta < "0" && d.NBD?.raw_delta > "0") out.push("USDC→NBD same-transaction candidate");
  if (d.NBD?.raw_delta < "0") out.push("NBD treasury outflow candidate (cross-chain destination not inferred)");
  if (d.NBD?.raw_delta > "0" && !d.USDC) out.push("NBD treasury inflow candidate");
  return out;
}
function classifyRobinhood(tx) {
  if (!tx.success) return [];
  const d = tx.treasury_token_deltas ?? {};
  const out = [];
  if (d.NBB?.raw_delta < "0" && d.USDG?.raw_delta > "0") out.push("NBB→USDG same-transaction candidate");
  if (d.USDG?.raw_delta < "0" && d.NBB?.raw_delta > "0") out.push("USDG→NBB same-transaction candidate");
  if (d.NBB?.raw_delta < "0") out.push("NBB treasury outflow candidate (cross-chain destination not inferred)");
  if (d.NBB?.raw_delta > "0" && !d.USDG) out.push("NBB treasury inflow candidate");
  return out;
}
function iso(sec) { return sec ? new Date(sec * 1000).toISOString() : null; }

const [solana, robinhood] = await Promise.all([scanSolana(), scanRobinhood()]);
for (const tx of solana.transactions) tx.candidate_labels = classifySolana(tx);
solana.secondary_source_verification = await verifySolanaCandidatesSecondSource(solana.transactions);
for (const tx of robinhood.receipts) tx.candidate_labels = classifyRobinhood(tx);
const report = {
  report_type: "read-only treasury receipt discovery",
  generated_at: new Date().toISOString(), since_unix: CONFIG.since, since_utc: iso(CONFIG.since),
  read_only: true, database_accessed: false, database_write: false,
  signing_enabled: false, broadcasting_enabled: false, swaps_submitted: false, funds_moved: false,
  treasury: { solana: CONFIG.solWallet, robinhood_chain_4663: CONFIG.rhWallet },
  token_contracts: { solana: CONFIG.solTokens, robinhood: CONFIG.rhTokens },
  solana, robinhood,
  cross_chain_linkage: {
    status: "UNPROVEN",
    rule: "Do not pair Solana and Robinhood transactions by approximate amount or timestamp alone. Require a Relay/bridge message identifier or independently verified source-to-destination linkage.",
  },
  fee_evidence: {
    solana: "Actual network fee in finalized transaction metadata where receipt found.",
    robinhood: "Actual gasUsed × effectiveGasPrice from RPC receipt where available.",
    provider_fees: "Not inferred from gas or token deltas; require provider/contract fee evidence linked to exact transaction hash.",
  },
  six_leg_status: [
    { leg: 1, route: "USDC→NBD", status: "candidate scan only; no accounting write" },
    { leg: 2, route: "NBD→NBB", status: "cross-chain linkage requires bridge/Relay proof" },
    { leg: 3, route: "NBB→USDG", status: "candidate scan only; same-tx delta if present" },
    { leg: 4, route: "USDG→NBB", status: "candidate scan only; same-tx delta if present" },
    { leg: 5, route: "NBB→NBD", status: "cross-chain linkage requires bridge/Relay proof" },
    { leg: 6, route: "NBD→USDC", status: "candidate scan only; no accounting write" },
  ],
};
await fs.mkdir("artifacts/receipt-discovery", { recursive: true });
await fs.writeFile("artifacts/receipt-discovery/report.json", JSON.stringify(report, null, 2));
const lines = [
  "# Read-only treasury receipt discovery",
  "",
  `Generated: ${report.generated_at}`,
  `Coverage starts: ${report.since_utc}`,
  "",
  "## Safety",
  "Read-only chain queries only. No database access or writes, signing, broadcasting, swaps, transfers or payouts.",
  "",
  "## Coverage",
  `- Solana signatures discovered: ${solana.signatures_found}`,
  `- Solana token accounts scanned: ${solana.token_accounts_scanned.length}`,
  `- Solana second-source receipt matches: ${solana.secondary_source_verification.matched}/${solana.secondary_source_verification.candidates_checked}`,
  `- Robinhood explorer transactions indexed: ${robinhood.explorer_transactions_indexed}`,
  `- Robinhood explorer token transfers indexed: ${robinhood.explorer_token_transfers_indexed}`,
  "",
  "## Solana transaction candidates",
  ...solana.transactions.filter(x => x.candidate_labels?.length || x.error).map(x => `- ${x.signature}: ${x.candidate_labels?.join("; ") || x.error} | ${iso(x.block_time)}`),
  "",
  "## Independent Solana receipt verification",
  ...solana.secondary_source_verification.receipts.map(x => `- ${x.signature}: ${x.cross_source_match === true ? "MATCH" : x.error || "NOT VERIFIED"} | fee ${x.network_fee_lamports ?? "n/a"} lamports`),
  "",
  "## Robinhood transaction candidates",
  ...robinhood.receipts.filter(x => x.candidate_labels?.length || x.error).map(x => `- ${x.hash}: ${x.candidate_labels?.join("; ") || x.error} | ${iso(x.block_time)}`),
  "",
  "## Errors / incomplete sources",
  ...[...solana.errors, ...robinhood.errors].map(x => `- ${x}`),
  "",
  "## Cross-chain proof",
  "No cross-chain source/destination pair is asserted without a Relay/bridge identifier or independently verifiable linkage.",
  "",
  "Full transaction-level evidence is in report.json.",
];
await fs.writeFile("artifacts/receipt-discovery/report.md", lines.join("\n"));
console.log(JSON.stringify({
  report: "artifacts/receipt-discovery/report.json",
  summary: "artifacts/receipt-discovery/report.md",
  solana_signatures: solana.signatures_found,
  robinhood_receipts: robinhood.receipts.length,
  solana_errors: solana.errors,
  robinhood_errors: robinhood.errors,
  read_only: true,
}, null, 2));
