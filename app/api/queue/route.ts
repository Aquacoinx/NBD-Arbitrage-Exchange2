
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (data: unknown, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

export async function POST(request: Request) {
  const token = request.headers
    .get("authorization")
    ?.replace(/^Bearer\s+/i, "");

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!token || !url || !key) {
    return reply({ error: "Authentication or server configuration missing." }, 401);
  }

  // Validate the user's Supabase session.
  const auth = await fetch(`${url}/auth/v1/user`, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
    },
    cache: "no-store",
  });

  if (!auth.ok) {
    return reply({ error: "Please sign in again." }, 401);
  }

  const user = await auth.json();

  let body: any;
  try {
    body = await request.json();
  } catch {
    return reply({ error: "Invalid request." }, 400);
  }

  const { direction, idempotencyKey } = body;
  const amount = Number(body.amountUsd);
  const walletId =
    typeof body.walletId === "string" ? body.walletId : null;

  if (
    !["solana_to_robinhood", "robinhood_to_solana"].includes(direction)
  ) {
    return reply({ error: "Invalid arbitrage direction." }, 400);
  }

  if (!Number.isFinite(amount) || amount <= 0 || amount > 10) {
    return reply({ error: "Trade limit is $10 during development." }, 400);
  }

  if (
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length < 12 ||
    idempotencyKey.length > 128
  ) {
    return reply({ error: "A unique request key is required." }, 400);
  }

  const result = await fetch(
    `${url}/rest/v1/rpc/enqueue_arbitrage_trade`,
    {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_user_id: user.id,
        p_direction: direction,
        p_amount_usd: amount,
        p_idempotency_key: idempotencyKey,
        p_wallet_id: walletId,
      }),
      cache: "no-store",
    }
  );

  const data = await result.json().catch(() => ({}));

  if (!result.ok) {
    return reply(
      {
        error: data.message || "Unable to enter the trade queue.",
      },
      400
    );
  }

  return reply({
    success: true,
    message: "Your request entered the arbitrage queue.",
    trade: data,
  });
}
