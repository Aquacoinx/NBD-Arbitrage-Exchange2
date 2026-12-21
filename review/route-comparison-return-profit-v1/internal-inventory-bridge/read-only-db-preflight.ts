/// <reference lib="deno.ns" />
import postgres from "npm:postgres@3.4.5";

const url = Deno.env.get("SUPABASE_READONLY_DATABASE_URL");
if (!url) throw new Error("Missing SUPABASE_READONLY_DATABASE_URL GitHub Actions secret.");

const sql = postgres(url, {
  ssl: "require",
  max: 1,
  prepare: false,
  connect_timeout: 10,
});

try {
  const result = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;

    const [mode] = await tx`
      select
        current_user as role_name,
        current_setting('transaction_read_only') as read_only,
        r.rolsuper,
        r.rolbypassrls,
        r.rolcreaterole,
        r.rolcreatedb,
        r.rolreplication,
        has_database_privilege(current_user, current_database(), 'CREATE') as database_create,
        has_database_privilege(current_user, current_database(), 'TEMP') as database_temp,
        exists (
          select 1
          from pg_auth_members m
          where m.member = r.oid
        ) as has_role_memberships
      from pg_roles r
      where r.rolname = current_user
    `;

    if (!mode || mode.read_only !== "on") {
      throw new Error("Database session is not read-only.");
    }

    if (
      mode.rolsuper ||
      mode.rolbypassrls ||
      mode.rolcreaterole ||
      mode.rolcreatedb ||
      mode.rolreplication ||
      mode.database_create ||
      mode.database_temp ||
      mode.has_role_memberships
    ) {
      throw new Error("Database role is elevated or inherits other roles; use a standalone restricted read-only login.");
    }

    const [schema] = await tx`
      select
        has_schema_privilege(current_user, 'arbitrage', 'USAGE') as can_use,
        has_schema_privilege(current_user, 'arbitrage', 'CREATE') as can_create
    `;

    if (!schema.can_use || schema.can_create) {
      throw new Error("Schema privileges are not read-only.");
    }

    const tables = [
      "arbitrage.inventory",
      "arbitrage.route_token_usd_valuations",
      "arbitrage.inventory_ledger_accounts",
      "arbitrage.inventory_balance_snapshots",
      "arbitrage.inventory_ledger_reservations",
    ];

    const privileges = await tx`
      select
        t.table_name,
        has_table_privilege(current_user, t.table_name, 'SELECT') as can_select,
        has_table_privilege(current_user, t.table_name, 'INSERT') as can_insert,
        has_table_privilege(current_user, t.table_name, 'UPDATE') as can_update,
        has_table_privilege(current_user, t.table_name, 'DELETE') as can_delete,
        has_table_privilege(current_user, t.table_name, 'TRUNCATE') as can_truncate,
        has_table_privilege(current_user, t.table_name, 'REFERENCES') as can_reference,
        has_table_privilege(current_user, t.table_name, 'TRIGGER') as can_trigger
      from unnest(${tables}::text[]) as t(table_name)
    `;

    for (const p of privileges) {
      if (
        !p.can_select ||
        p.can_insert ||
        p.can_update ||
        p.can_delete ||
        p.can_truncate ||
        p.can_reference ||
        p.can_trigger
      ) {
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

    const c = counts[0];

    if (
      c.inventory_rows === 0 ||
      c.valuation_rows === 0 ||
      c.ledger_accounts === 0 ||
      c.balance_snapshots === 0 ||
      c.reservation_rows === 0
    ) {
      throw new Error("Evidence incomplete: required persisted rows are missing. No evidence was created.");
    }

    return {
      role: mode.role_name,
      privileges_verified: true,
      counts: c,
    };
  });

  console.log(JSON.stringify({
    ok: true,
    mode: "read_only_preflight",
    ...result,
  }));
} finally {
  await sql.end({ timeout: 5 });
}
