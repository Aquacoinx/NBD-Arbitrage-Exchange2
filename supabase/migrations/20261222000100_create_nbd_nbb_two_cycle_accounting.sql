-- Dedicated two-cycle NBD <-> NBB round-trip accounting.
-- This deliberately does not reuse the legacy six-leg USDC/USDG accounting tables.
create table if not exists arbitrage.nbd_nbb_round_trips (
  id uuid primary key default gen_random_uuid(),
  round_trip_key text not null unique,
  queue_id uuid unique references arbitrage.trade_queue(id) on delete restrict,
  participant_user_id uuid references auth.users(id) on delete restrict,
  status text not null default 'planned'
    check (status in (
      'planned','forward_quoted','forward_settled','waiting_for_return',
      'return_quoted','return_settled','valued','payout_eligible',
      'payout_pending','paid','blocked','cancelled'
    )),
  initial_nbd_amount numeric(38,18) not null check (initial_nbd_amount > 0),
  initial_value_usdc numeric(38,18) not null check (initial_value_usdc > 0),
  initial_valuation_source text not null,
  initial_valuation_snapshot jsonb not null default '{}'::jsonb,
  forward_nbb_amount numeric(38,18) check (forward_nbb_amount is null or forward_nbb_amount > 0),
  forward_quote_provider text,
  forward_quote_reference text,
  forward_quote_snapshot jsonb not null default '{}'::jsonb,
  forward_quote_at timestamptz,
  forward_quote_expires_at timestamptz,
  forward_source_tx_hash text,
  forward_destination_tx_hash text,
  forward_settlement_evidence jsonb not null default '{}'::jsonb,
  forward_settled_at timestamptz,
  return_nbd_amount numeric(38,18) check (return_nbd_amount is null or return_nbd_amount > 0),
  return_quote_provider text,
  return_quote_reference text,
  return_quote_snapshot jsonb not null default '{}'::jsonb,
  return_quote_at timestamptz,
  return_quote_expires_at timestamptz,
  return_source_tx_hash text,
  return_destination_tx_hash text,
  return_settlement_evidence jsonb not null default '{}'::jsonb,
  return_settled_at timestamptz,
  final_nbd_value_usdc numeric(38,18) check (final_nbd_value_usdc is null or final_nbd_value_usdc >= 0),
  final_valuation_source text,
  final_valuation_snapshot jsonb not null default '{}'::jsonb,
  final_valued_at timestamptz,
  verified_cost_usdc numeric(38,18) not null default 0 check (verified_cost_usdc >= 0),
  net_pnl_usdc numeric(38,18),
  net_return_bps integer,
  target_return_bps integer not null default 200 check (target_return_bps between 200 and 500),
  participant_payout_usdc numeric(38,18) check (participant_payout_usdc is null or participant_payout_usdc >= 0),
  payout_status text not null default 'not_eligible'
    check (payout_status in (
      'not_eligible','eligible_pending_wallet_check','wallet_funds_verified',
      'transfer_pending','paid','blocked'
    )),
  central_wallet_available_usdc numeric(38,18) check (central_wallet_available_usdc is null or central_wallet_available_usdc >= 0),
  central_wallet_snapshot jsonb not null default '{}'::jsonb,
  central_wallet_verified_at timestamptz,
  payout_tx_hash text,
  payout_verified_at timestamptz,
  treasury_reconciliation_status text not null default 'not_started'
    check (treasury_reconciliation_status in ('not_started','pending','reconciled','blocked')),
  creator_fee_treasury_reference text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (status <> 'paid' and payout_status <> 'paid')
    or (payout_status = 'paid' and payout_tx_hash is not null and payout_verified_at is not null)
  ),
  check (
    status not in ('return_settled','valued','payout_eligible','payout_pending','paid')
    or (forward_settled_at is not null and return_settled_at is not null)
  ),
  check (
    status not in ('valued','payout_eligible','payout_pending','paid')
    or (final_valued_at is not null and final_nbd_value_usdc is not null and net_pnl_usdc is not null and net_return_bps is not null)
  )
);

create index if not exists nbd_nbb_round_trips_status_created_idx
  on arbitrage.nbd_nbb_round_trips(status, created_at desc);
create index if not exists nbd_nbb_round_trips_participant_idx
  on arbitrage.nbd_nbb_round_trips(participant_user_id, created_at desc);

create table if not exists arbitrage.nbd_nbb_round_trip_events (
  id bigint generated always as identity primary key,
  round_trip_id uuid not null references arbitrage.nbd_nbb_round_trips(id) on delete restrict,
  event_type text not null check (event_type in (
    'round_trip_created','forward_quote_observed','forward_settlement_verified',
    'return_opportunity_observed','return_quote_observed','return_settlement_verified',
    'round_trip_valuation_verified','central_wallet_balance_verified',
    'participant_payout_authorized','participant_payout_verified',
    'creator_fee_deposit_verified','treasury_reconciled','blocked'
  )),
  evidence jsonb not null default '{}'::jsonb,
  evidence_digest text,
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists nbd_nbb_round_trip_events_trip_idx
  on arbitrage.nbd_nbb_round_trip_events(round_trip_id, observed_at);

create or replace function arbitrage.prevent_nbd_nbb_round_trip_event_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog, arbitrage
as $$
begin
  raise exception 'NBD_NBB_ROUND_TRIP_EVENTS_ARE_APPEND_ONLY';
end;
$$;

drop trigger if exists nbd_nbb_round_trip_events_immutable on arbitrage.nbd_nbb_round_trip_events;
create trigger nbd_nbb_round_trip_events_immutable
before update or delete on arbitrage.nbd_nbb_round_trip_events
for each row execute function arbitrage.prevent_nbd_nbb_round_trip_event_mutation();

alter table arbitrage.nbd_nbb_round_trips enable row level security;
alter table arbitrage.nbd_nbb_round_trip_events enable row level security;
revoke all on arbitrage.nbd_nbb_round_trips from public, anon, authenticated;
revoke all on arbitrage.nbd_nbb_round_trip_events from public, anon, authenticated;
grant select, insert, update on arbitrage.nbd_nbb_round_trips to service_role;
grant select, insert on arbitrage.nbd_nbb_round_trip_events to service_role;
grant usage, select on sequence arbitrage.nbd_nbb_round_trip_events_id_seq to service_role;
