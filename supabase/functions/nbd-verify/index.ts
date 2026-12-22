import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-password",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: cors });

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const RPC = "https://api.mainnet-beta.solana.com";

function sumOwned(balances: any[] | null, wallet: string, mint: string) {
  let raw = 0n;
  let decimals: number | null = null;
  for (const b of balances ?? []) {
    if (b.owner !== wallet || b.mint !== mint) continue;
    raw += BigInt(b.uiTokenAmount?.amount ?? "0");
    decimals = Number(b.uiTokenAmount?.decimals ?? 0);
  }
  return { raw, decimals };
}
function ui(raw: bigint, decimals: number) {
  return Number(raw) / (10 ** decimals);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  const adminPassword = Deno.env.get("NBD_ADMIN_PASSWORD");
  if (!adminPassword || req.headers.get("x-admin-password") !== adminPassword) {
    return json(401, { error: "Unauthorized" });
  }

  try {
    const body = await req.json();
    const signature = String(body.signature ?? "").trim();
    const wallet = String(body.wallet ?? "").trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(signature)) {
      return json(400, { error: "Invalid Solana transaction signature." });
    }
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) {
      return json(400, { error: "Invalid Solana wallet address." });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");
    const secretKey = secretKeysRaw ? JSON.parse(secretKeysRaw).default : Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !secretKey) throw new Error("Supabase server credentials are not configured.");
    const db = createClient(supabaseUrl, secretKey, { auth: { persistSession: false } });

    const { data: existingEntry, error: entryLookupError } = await db
      .from("nbd_entries").select("id, wallet_address, status, tx_hash")
      .eq("tx_hash", signature).maybeSingle();
    if (entryLookupError) throw entryLookupError;
    if (existingEntry && existingEntry.wallet_address !== wallet) {
      return json(409, { error: "This transaction signature is already registered to another wallet." });
    }

    const rpcResponse = await fetch(RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "getTransaction",
        params: [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]
      }),
    });
    if (!rpcResponse.ok) return json(502, { error: "Solana RPC is temporarily unavailable. Try again." });
    const rpc = await rpcResponse.json();
    if (rpc.error) return json(502, { error: "Solana RPC error.", detail: rpc.error.message });
    const tx = rpc.result;
    if (!tx) return json(404, { error: "Transaction not found or not yet confirmed on Solana mainnet." });
    if (!tx.meta || tx.meta.err !== null) {
      return json(422, { error: "Transaction failed or has no confirmed execution metadata." });
    }

    const keys = tx.transaction?.message?.accountKeys ?? [];
    const signer = keys.some((k: any) => (typeof k === "string" ? k : k.pubkey) === wallet &&
      (typeof k === "string" || k.signer === true));
    if (!signer) return json(422, { error: "The submitted wallet did not sign this transaction." });

    const preUsdc = sumOwned(tx.meta.preTokenBalances, wallet, USDC);
    const postUsdc = sumOwned(tx.meta.postTokenBalances, wallet, USDC);
    const preNbd = sumOwned(tx.meta.preTokenBalances, wallet, NBD);
    const postNbd = sumOwned(tx.meta.postTokenBalances, wallet, NBD);

    if (preUsdc.decimals === null && postUsdc.decimals === null) {
      return json(422, { error: "Could not identify USDC token accounts owned by this wallet in the transaction." });
    }
    if (preNbd.decimals === null && postNbd.decimals === null) {
      return json(422, { error: "Could not identify NBD token accounts owned by this wallet in the transaction." });
    }

    const usdcDecimals = postUsdc.decimals ?? preUsdc.decimals!;
    const nbdDecimals = postNbd.decimals ?? preNbd.decimals!;
    const usdcDelta = postUsdc.raw - preUsdc.raw;
    const nbdDelta = postNbd.raw - preNbd.raw;
    const spent = usdcDelta < 0n ? ui(-usdcDelta, usdcDecimals) : 0;
    const received = nbdDelta > 0n ? ui(nbdDelta, nbdDecimals) : 0;

    if (spent < 10) return json(422, { error: "This transaction does not show at least 10 USDC spent by the submitted wallet.", usdcSpent: spent });
    if (received <= 0) return json(422, { error: "This transaction does not show NBD tokens received by the submitted wallet.", usdcSpent: spent });

    const note = "Solana mainnet verified: successful signed transaction; wallet-owned USDC decrease and NBD increase confirmed. Awaiting admin approval.";
    const blockTime = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null;

    const { data: priorLog, error: logLookupError } = await db
      .from("nbd_verification_logs").select("id, buyer_wallet, status")
      .eq("tx_hash", signature).maybeSingle();
    if (logLookupError) throw logLookupError;
    if (priorLog && priorLog.buyer_wallet !== wallet) {
      return json(409, { error: "This transaction has already been verified for a different wallet." });
    }

    if (existingEntry) {
      const { error: updateError } = await db.from("nbd_entries").update({
        buy_amount_usdc: spent, token_amount: received, usd_value: spent,
        verification_note: note
      }).eq("id", existingEntry.id).eq("status", "pending");
      if (updateError) throw updateError;
    }

    const logData = {
      entry_id: existingEntry?.id ?? null,
      tx_hash: signature, network: "solana", buyer_wallet: wallet,
      token_mint: NBD, usdc_mint: USDC, usdc_spent: spent,
      token_received: received, slot: tx.slot ?? null, block_time: blockTime,
      status: "verified_pending_approval", verification_note: note,
      checked_at: new Date().toISOString()
    };
    if (priorLog) {
      const { error } = await db.from("nbd_verification_logs").update(logData).eq("id", priorLog.id);
      if (error) throw error;
    } else {
      const { error } = await db.from("nbd_verification_logs").insert(logData);
      if (error) throw error;
    }

    return json(200, {
      verified: true, approved: false, status: existingEntry ? "pending_admin_approval" : "verified_waiting_for_entry",
      wallet, usdcSpent: Number(spent.toFixed(6)), nbdReceived: Number(received.toFixed(6)),
      slot: tx.slot, blockTime
    });
  } catch (error) {
    console.error("nbd-verify error", error);
    return json(500, { error: error instanceof Error ? error.message : "Verification failed." });
  }
});