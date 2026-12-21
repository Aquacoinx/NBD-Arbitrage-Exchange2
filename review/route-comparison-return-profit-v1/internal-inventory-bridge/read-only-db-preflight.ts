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
        exists (
          select 1 from pg_auth_members m where m.member = r.oid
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
        has_table_privilege(current_user, t.table_name, 'TRIGGER') as can_trigger,
        has_any_column_privilege(current_user, t.table_name, 'INSERT') as any_column_insert,
        has_any_column_privilege(current_user, t.table_name, 'UPDATE') as any_column_update,
        has_any_column_privilege(current_user, t.table_name, 'REFERENCES') as any_column_reference
      from unnest(${tables}::text[]) as t(table_name)
    `;

    for (const p of privileges) {
      if (
        !p.can_select ||
        p.can_insert || p.can_update || p.can_delete || p.can_truncate ||
        p.can_reference || p.can_trigger ||
        p.any_column_insert || p.any_column_update || p.any_column_reference
      ) {
        throw new Error("Read-only privilege check failed for " + p.table_name);
      }
    }

    const [rls] = await tx`
      select count(*)::int as protected_tables
      from unnest(${tables}::text[]) as t(table_name)
      join pg_class c on c.oid = to_regclass(t.table_name)
      join pg_namespace n on n.oid = c.relnamespace
      where c.relrowsecurity
        and exists (
          select 1 from pg_policies p
          where p.schemaname = n.nspname
            and p.tablename = c.relname
            and p.policyname = 'nbd_candidate_reader_select_' || c.relname
            and p.cmd = 'SELECT'
        )
    `;
    if (rls.protected_tables !== tables.length) {
      throw new Error("Row-level security SELECT policies are missing from one or more evidence tables.");
    }

    const [counts] = await tx`
      select
        (select count(*)::int from arbitrage.inventory) as inventory_rows,
        (select count(*)::int from arbitrage.route_token_usd_valuations) as valuation_rows,
        (select count(*)::int from arbitrage.inventory_ledger_accounts) as ledger_accounts,
        (select count(*)::int from arbitrage.inventory_balance_snapshots) as balance_snapshots,
        (select count(*)::int from arbitrage.inventory_ledger_reservations) as reservation_rows,
        (select count(*)::int from arbitrage.inventory_ledger_reservations
          where status in ('reserved', 'pending')) as active_reservations,
        (select count(*)::int from arbitrage.inventory_ledger_accounts
          where chain = 'solana' and asset_symbol = 'NBD'
            and reconciliation_status = 'matched' and spendable_enabled and pending_raw = 0) as matched_nbd_accounts,
        (select count(*)::int from arbitrage.inventory_ledger_accounts
          where chain = 'robinhood' and asset_symbol = 'NBB'
            and reconciliation_status = 'matched' and spendable_enabled and pending_raw = 0) as matched_nbb_accounts,
        (select count(*)::int from arbitrage.inventory_balance_snapshots
          where finality_confirmed
            and reconciliation_status = 'matched'
            and observed_at >= now() - interval '10 minutes') as fresh_finalized_matched_snapshots,
        (select count(*)::int from arbitrage.route_token_usd_valuations
          where chain_id = 792703809 and token_symbol = 'NBD'
            and status = 'verified' and observed_at >= now() - interval '5 minutes'
            and expires_at > now()) as fresh_verified_nbd_valuations,
        (select count(*)::int from arbitrage.route_token_usd_valuations
          where chain_id = 4663 and token_symbol = 'NBB'
            and status = 'verified' and observed_at >= now() - interval '5 minutes'
            and expires_at > now()) as fresh_verified_nbb_valuations
    `;

    return {
      role: mode.role_name,
      privileges_verified: true,
      counts,
      evidence_readiness: {
        nbd_ledger_ready: counts.matched_nbd_accounts > 0,
        nbb_ledger_ready: counts.matched_nbb_accounts > 0,
        finalized_snapshots_ready: counts.fresh_finalized_matched_snapshots >= 2,
        market_valuations_ready:
          counts.fresh_verified_nbd_valuations > 0 && counts.fresh_verified_nbb_valuations > 0,
        reservations_are_optional_when_no_cycle_is_active: true,
        candidate_evidence_ready:
          counts.matched_nbd_accounts > 0 &&
          counts.matched_nbb_accounts > 0 &&
          counts.fresh_finalized_matched_snapshots >= 2 &&
          counts.fresh_verified_nbd_valuations > 0 && counts.fresh_verified_nbb_valuations > 0,
      },
    };
  });

  console.log(JSON.stringify({
    ok: true,
    mode: "read_only_access_preflight",
    ...result,
  }));
} finally {
  await sql.end({ timeout: 5 });
}
