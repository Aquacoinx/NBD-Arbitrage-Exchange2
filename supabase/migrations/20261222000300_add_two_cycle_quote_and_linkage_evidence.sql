alter table arbitrage.nbd_nbb_round_trips
  add column if not exists forward_quoted_nbb_amount numeric(38,18) check (forward_quoted_nbb_amount is null or forward_quoted_nbb_amount > 0),
  add column if not exists return_quoted_nbd_amount numeric(38,18) check (return_quoted_nbd_amount is null or return_quoted_nbd_amount > 0),
  add column if not exists forward_relay_request_id text,
  add column if not exists return_relay_request_id text,
  add column if not exists forward_linkage_verified boolean not null default false,
  add column if not exists return_linkage_verified boolean not null default false;

alter table arbitrage.nbd_nbb_round_trips
  drop constraint if exists nbd_nbb_round_trip_settlement_linkage_consistency;
alter table arbitrage.nbd_nbb_round_trips
  add constraint nbd_nbb_round_trip_settlement_linkage_consistency
  check (
    not settlement_evidence_verified
    or (
      forward_linkage_verified
      and return_linkage_verified
      and forward_settled_at is not null
      and return_settled_at is not null
      and forward_nbb_amount is not null
      and return_nbd_amount is not null
    )
  );
