do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'nbd_candidate_reader') then
    create role nbd_candidate_reader
      login noinherit nosuperuser nobypassrls nocreaterole nocreatedb noreplication;
  end if;
end
$$;

alter role nbd_candidate_reader
  login noinherit nosuperuser nobypassrls nocreaterole nocreatedb noreplication;

revoke all on schema arbitrage from nbd_candidate_reader;
grant usage on schema arbitrage to nbd_candidate_reader;

revoke all on table
  arbitrage.inventory,
  arbitrage.route_token_usd_valuations,
  arbitrage.inventory_ledger_accounts,
  arbitrage.inventory_balance_snapshots,
  arbitrage.inventory_ledger_reservations
from nbd_candidate_reader;

grant select on table
  arbitrage.inventory,
  arbitrage.route_token_usd_valuations,
  arbitrage.inventory_ledger_accounts,
  arbitrage.inventory_balance_snapshots,
  arbitrage.inventory_ledger_reservations
to nbd_candidate_reader;

revoke insert, update, delete, truncate, references, trigger on table
  arbitrage.inventory,
  arbitrage.route_token_usd_valuations,
  arbitrage.inventory_ledger_accounts,
  arbitrage.inventory_balance_snapshots,
  arbitrage.inventory_ledger_reservations
from nbd_candidate_reader;

do $$
declare
  t text;
  p text;
begin
  foreach t in array array[
    'inventory',
    'route_token_usd_valuations',
    'inventory_ledger_accounts',
    'inventory_balance_snapshots',
    'inventory_ledger_reservations'
  ]
  loop
    p := 'nbd_candidate_reader_select_' || t;
    if not exists (
      select 1 from pg_policies
      where schemaname = 'arbitrage'
        and tablename = t
        and policyname = p
    ) then
      execute format(
        'create policy %I on arbitrage.%I for select to nbd_candidate_reader using (true)',
        p, t
      );
    end if;
  end loop;
end
$$;

do $$
begin
  execute format('grant connect on database %I to nbd_candidate_reader', current_database());
end
$$;

comment on role nbd_candidate_reader is
  'Dedicated non-inheriting SELECT-only login for isolated NBD inventory evaluator validation; no BYPASSRLS or write grants.';
