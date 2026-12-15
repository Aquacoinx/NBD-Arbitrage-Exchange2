 
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (data: unknown, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

export async function POST(request: Request) {
  try {
    const token = request.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "");

    const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
    const secretKey = process.env.SUPABASE_SECRET_KEY;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!token) {
      return reply({ error: "Please sign in." }, 401);
    }

    if (!url || !secretKey || !anonKey) {
      return reply(
        { error: "Server configuration incomplete." },
        500
      );
    }

    // Validate the user's login session.
    const auth = await fetch(`${url}/auth/v1/user`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
      },
      cache: "no-store",
    });

    if (!auth.ok) {
      return reply(
        { error: "Session expired. Please sign in again." },
        401
      );
    }

    const user = await auth.json();

    if (!user?.id) {
      return reply({ error: "Unable to verify account." }, 401);
    }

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
      return reply(
        { error: "Trade limit is $10 during development." },
        400
      );
    }

    if (
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length < 12 ||
      idempotencyKey.length > 128
    ) {
      return reply(
        { error: "A unique request key is required." },
        400
      );
    }

    // Submit the request to the database queue.
    const result = await fetch(
      `${url}/rest/v1/rpc/enqueue_arbitrage_trade`,
      {
        method: "POST",
        headers: {
          apikey: secretKey,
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
          diagnostic: {
            http_status: result.status,
            code: data.code || null,
          },
        },
        502
      );
    }

    return reply({
      success: true,
      message: "Your request entered the arbitrage queue.",
      trade: data,
    });
  } catch {
    return reply({ error: "Unexpected server error." }, 500);
  }
}
