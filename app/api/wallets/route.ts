
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (data: unknown, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

async function authenticate(request: Request) {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const secretKey = process.env.SUPABASE_SECRET_KEY;

  if (!token) return { error: "Please sign in.", status: 401 as const };
  if (!url || !anonKey || !secretKey) {
    return { error: "Server configuration incomplete.", status: 500 as const };
  }

  const auth = await fetch(`${url}/auth/v1/user`, {
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`,
    },
    cache: "no-store",
  });

  if (!auth.ok) {
    return { error: "Session expired. Please sign in again.", status: 401 as const };
  }

  const user = await auth.json();
  if (!user?.id) {
    return { error: "Unable to verify account.", status: 401 as const };
  }

  return { userId: user.id as string, url, secretKey };
}

async function callRpc(
  url: string,
  secretKey: string,
  name: string,
  body: object
) {
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: secretKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      data?.message || data?.hint || "Wallet request failed."
    );
  }

  return data;
}

export async function GET(request: Request) {
  try {
    const auth = await authenticate(request);
    if ("error" in auth) {
      return reply({ error: auth.error }, auth.status);
    }

    const wallets = await callRpc(
      auth.url,
      auth.secretKey,
      "list_arbitrage_wallets",
      { p_user_id: auth.userId }
    );

    return reply({
      wallets: Array.isArray(wallets) ? wallets : [],
    });
  } catch (error) {
    return reply({
      error: error instanceof Error ? error.message : "Unable to load wallets.",
    }, 502);
  }
}

export async function POST(request: Request) {
  try {
    const auth = await authenticate(request);
    if ("error" in auth) {
      return reply({ error: auth.error }, auth.status);
    }

    let body: any;
    try {
      body = await request.json();
    } catch {
      return reply({ error: "Invalid request body." }, 400);
    }

    const chain = body?.chain;
    const walletAddress =
      typeof body?.walletAddress === "string"
        ? body.walletAddress.trim()
        : "";

    if (!["solana", "robinhood"].includes(chain)) {
      return reply({ error: "Choose Solana or Robinhood Chain." }, 400);
    }

    if (
      chain === "solana" &&
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress)
    ) {
      return reply({ error: "Enter a valid Solana wallet address." }, 400);
    }

    if (
      chain === "robinhood" &&
      !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)
    ) {
      return reply({
        error: "Enter a valid Robinhood Chain address.",
      }, 400);
    }

    const wallet = await callRpc(
      auth.url,
      auth.secretKey,
      "register_arbitrage_wallet",
      {
        p_user_id: auth.userId,
        p_chain: chain,
        p_wallet_address: walletAddress,
      }
    );

    return reply({ success: true, wallet });
  } catch (error) {
    return reply({
      error: error instanceof Error
        ? error.message
        : "Unable to register wallet.",
    }, 502);
  }
}
