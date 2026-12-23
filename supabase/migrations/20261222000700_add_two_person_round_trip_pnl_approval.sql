create table if not exists arbitrage.nbd_nbb_round_trip_admin_registry (
  user_id uuid primary key references auth.users(id) on delete restrict,
  reviewer_role text not null unique check (reviewer_role in ('project_admin','independent_reviewer')),
  is_active boolean not null default false,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  activated_by uuid references auth.users(id) on delete restrict,
  check ((is_active = false) or (activated_at is not null and activated_by is not null))
);

create table if not exists arbitrage.nbd_nbb_round_trip_reviews (
  id bigint generated always as identity primary key,
  round_trip_id uuid not null references arbitrage.nbd_nbb_round_trips(id) on delete restrict,
  reviewer_user_id uuid not null references auth.users(id) on delete restrict,
  reviewer_role text not null check (reviewer_role in ('project_admin','independent_reviewer')),
  decision text not null check (decision in ('approve','reject')),
  evidence_digest text not null check (evidence_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  unique(round_trip_id, reviewer_user_id),
  unique(round_trip_id, reviewer_role)
);

create index if not exists nbd_nbb_round_trip_reviews_trip_idx
  on arbitrage.nbd_nbb_round_trip_reviews(round_trip_id, created_at);

create or replace function arbitrage.prevent_nbd_nbb_round_trip_review_mutation()
returns trigger language plpgsql set search_path = pg_catalog, arbitrage
as $$ begin raise exception 'NBD_NBB_ROUND_TRIP_REVIEWS_ARE_APPEND_ONLY'; end; $$;

drop trigger if exists nbd_nbb_round_trip_reviews_immutable on arbitrage.nbd_nbb_round_trip_reviews;
create trigger nbd_nbb_round_trip_reviews_immutable
before update or delete on arbitrage.nbd_nbb_round_trip_reviews
for each row execute function arbitrage.prevent_nbd_nbb_round_trip_review_mutation();

alter table arbitrage.nbd_nbb_round_trips
  add column if not exists net_pnl_evidence_digest text,
  add column if not exists net_pnl_verified_at timestamptz;

alter table arbitrage.nbd_nbb_round_trip_admin_registry enable row level security;
alter table arbitrage.nbd_nbb_round_trip_reviews enable row level security;
revoke all on arbitrage.nbd_nbb_round_trip_admin_registry from public, anon, authenticated;
revoke all on arbitrage.nbd_nbb_round_trip_reviews from public, anon, authenticated;
grant select, insert, update on arbitrage.nbd_nbb_round_trip_admin_registry to service_role;
grant select, insert on arbitrage.nbd_nbb_round_trip_reviews to service_role;
grant usage, select on sequence arbitrage.nbd_nbb_round_trip_reviews_id_seq to service_role;

alter table arbitrage.nbd_nbb_round_trip_events
  drop constraint if exists nbd_nbb_round_trip_events_event_type_check;
alter table arbitrage.nbd_nbb_round_trip_events
  add constraint nbd_nbb_round_trip_events_event_type_check
  check (event_type in (
    'round_trip_created','forward_quote_observed','forward_settlement_verified',
    'return_opportunity_observed','return_quote_observed','return_settlement_verified',
    'round_trip_valuation_verified','valuation_candidate_observed','valuation_evidence_rejected',
    'cost_evidence_observed','cost_evidence_verified','net_pnl_verified',
    'central_wallet_balance_verified','participant_payout_authorized','participant_payout_verified',
    'creator_fee_deposit_verified','treasury_reconciled','blocked'
  ));
