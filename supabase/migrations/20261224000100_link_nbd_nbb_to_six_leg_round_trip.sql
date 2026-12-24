-- Bind each NBD/NBB settlement record to exactly one existing six-leg accounting round trip.
-- Both round_trip_key columns are already UNIQUE; the FK therefore cannot resolve ambiguously.
-- A missing parent intentionally blocks settlement/P&L finalization rather than allowing orphan evidence.
alter table arbitrage.nbd_nbb_round_trips
  add constraint nbd_nbb_round_trips_accounting_round_trip_key_fkey
  foreign key (round_trip_key)
  references arbitrage.round_trip_accounting(round_trip_key)
  on update restrict
  on delete restrict
  not valid;

alter table arbitrage.nbd_nbb_round_trips
  validate constraint nbd_nbb_round_trips_accounting_round_trip_key_fkey;

comment on constraint nbd_nbb_round_trips_accounting_round_trip_key_fkey
  on arbitrage.nbd_nbb_round_trips is
  'One-to-one linkage to the six-leg accounting round trip using unique round_trip_key; settlement and P&L must verify both records.';
