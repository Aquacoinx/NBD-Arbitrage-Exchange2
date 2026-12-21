import postgres from "npm:postgres@3.4.5";

const url = Deno.env.get("SUPABASE_READONLY_DATABASE_URL");
if (!url) throw new Error("Missing SUPABASE_READONLY_DATABASE_URL GitHub Actions secret.");

const sql = postgres(url, { ssl: "require", max: 1, prepare: false, connect_timeout: 10 });
try {
  const result = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;
    const [mode] = await tx`select current_user as role_name, current_setting('transaction_read_only') as read_only`;
    if (mode.read_only !== "on") throw new Error("Database session is not read-only.");
    const tables = [
      "arbitrage.inventory",
      "arbitrage.route_token_usd_valuations",
      "arbitrage.inventory_ledger_accounts",
      "arbitrage.inventory_balance_snapshots",
      "arbitrage.inventory_ledger_reservations",
    ];
    const privileges = await tx`
      select table_name,
        has_table_privilege(current_user, table_name, 'SELECT') as can_select,
        has_table_privilege(current_user, table_name, 'INSERT') as can_insert,
        has_table_privilege(current_user, table_name, 'UPDATE') as can_update,
        has_table_privilege(current_user, table_name, 'DELETE') as can_delete
      from unnest(${tables}::text[]) as table_name
    `;
    for (const p of privileges) {
      if (!p.can_select || p.can_insert || p.can_update || p.can_delete) {
        throw new Error("Read-only privilege check failed for " + p.table_name);
      }
    }
    const counts = await tx`
      select
        (select count(*)::int from arbitrage.inventory) as inventory_rows,
        (select count(*)::int from arbitrage.route_token_usd_valuations) as valuation_rows,
        (select count(*)::int from arbitrage.inventory_ledger_accounts) as ledger_accounts,
        (select count(*)::int from arbitrage.inventory_balance_snapshots) as balance_snapshots,
        (select count(*)::int from arbitrage.inventory_ledger_reservations) as reservation_rows
    `;
    return { role: mode.role_name, privileges_verified: true, counts: counts[0] };
  });
  console.log(JSON.stringify({ ok: true, mode: "read_only_preflight", ...result }));
  const c = result.counts;
  if (c.inventory_rows === 0 || c.valuation_rows === 0 ||
      c.ledger_accounts === 0 || c.balance_snapshots === 0 || c.reservation_rows === 0) {
    throw new Error("Evidence incomplete: required persisted inventory, price, ledger, balance-snapshot, and reservation rows must all exist. No evidence was created.");
  }
} finally {
  await sql.end({ timeout: 5 });
}
