 
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const token = request.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "");

    if (!token) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in." },
        { status: 401 }
      );
    }

    const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!url || !serviceKey || !anonKey) {
      return NextResponse.json(
        { error: "Server configuration incomplete." },
        { status: 500 }
      );
    }

    // Validate the user's session with the public project key.
    const authResponse = await fetch(`${url}/auth/v1/user`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
      },
      cache: "no-store",
    });

    if (!authResponse.ok) {
      return NextResponse.json(
        { error: "Session expired. Please sign out and sign in again." },
        { status: 401 }
      );
    }

    const user = await authResponse.json();

    if (!user?.id) {
      return NextResponse.json(
        { error: "Unable to verify account." },
        { status: 401 }
      );
    }

    // Use service role only for the protected server-side queue RPC.
    const queueResponse = await fetch(
      `${url}/rest/v1/rpc/get_my_arbitrage_queue`,
      {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_user_id: user.id,
        }),
        cache: "no-store",
      }
    );

    const result = await queueResponse.json().catch(() => null);

    if (!queueResponse.ok) {
      return NextResponse.json(
        { error: "Unable to retrieve queue status.", details: result },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      queue: result,
    });
  } catch {
    return NextResponse.json(
      { error: "Unexpected server error." },
      { status: 500 }
    );
  }
}
