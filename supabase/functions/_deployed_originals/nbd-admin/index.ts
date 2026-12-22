import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-password",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  const expected = Deno.env.get("NBD_ADMIN_PASSWORD");
  if (!expected || req.headers.get("x-admin-password") !== expected) {
    return reply({ error: "Incorrect admin password or admin secret is not configured." }, 401);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");
  let key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!key && secretKeysRaw) {
    try {
      const secretKeys = JSON.parse(secretKeysRaw);
      key = secretKeys.default || Object.values(secretKeys)[0] || "";
    } catch { /* handled below */ }
  }
  if (!url || !key) return reply({ error: "Admin database service is not configured." }, 500);

  const db = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const body = await req.json();

    if (body.action === "list") {
      const { data, error } = await db
        .from("nbd_entries")
        .select("id,network,wallet_address,tx_hash,username,status,buy_amount_usdc,token_amount,usd_value,verification_note,submitted_at,verified_at")
        .eq("network", "solana")
        .order("submitted_at", { ascending: false })
        .limit(300);
      if (error) throw error;
      return reply({ entries: data ?? [] });
    }

    if (body.action === "review") {
      const id = String(body.entry_id ?? "");
      const status = body.status;
      const note = String(body.note ?? "").trim().slice(0, 500);

      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        return reply({ error: "Invalid entry ID." }, 400);
      }
      if (status !== "approved" && status !== "rejected") {
        return reply({ error: "Invalid review decision." }, 400);
      }
      if (!note) return reply({ error: "A review note is required." }, 400);

      const { data: current, error: readError } = await db
        .from("nbd_entries")
        .select("id,network,status,buy_amount_usdc,token_amount,usd_value")
        .eq("id", id)
        .eq("network", "solana")
        .maybeSingle();

      if (readError) throw readError;
      if (!current) return reply({ error: "Solana entry not found." }, 404);
      if (current.status !== "pending") return reply({ error: "This entry has already been reviewed." }, 409);

      if (status === "approved") {
        const usdc = Number(current.buy_amount_usdc ?? 0);
        const tokens = Number(current.token_amount ?? 0);
        if (!Number.isFinite(usdc) || usdc < 10 || !Number.isFinite(tokens) || tokens <= 0) {
          return reply({ error: "Cannot approve yet: transaction verification must record at least $10 USDC spent and NBD tokens received." }, 409);
        }
      }

      const update: Record<string, unknown> = {
        status,
        verification_note: note,
        verified_at: new Date().toISOString(),
      };
      if (status === "approved") update.usd_value = Number(current.buy_amount_usdc);

      const { data, error } = await db
        .from("nbd_entries")
        .update(update)
        .eq("id", id)
        .eq("network", "solana")
        .eq("status", "pending")
        .select("id,status,verification_note,verified_at,buy_amount_usdc,token_amount,usd_value")
        .maybeSingle();

      if (error) throw error;
      if (!data) return reply({ error: "Entry changed. Refresh and try again." }, 409);
      return reply({ success: true, entry: data });
    }

    return reply({ error: "Unknown admin action." }, 400);
  } catch (error) {
    console.error("NBD admin error:", error);
    return reply({ error: "Could not complete request. Check the function logs." }, 500);
  }
});