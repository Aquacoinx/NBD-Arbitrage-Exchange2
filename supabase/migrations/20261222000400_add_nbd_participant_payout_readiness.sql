alter table arbitrage.nbd_nbb_round_trips
  add column if not exists participant_payout_asset text not null default 'NBD',
  add column if not exists participant_payout_nbd_amount numeric(38,18) check (participant_payout_nbd_amount is null or participant_payout_nbd_amount >= 0),
  add column if not exists participant_payout_destination text,
  add column if not exists central_wallet_available_nbd numeric(38,18) check (central_wallet_available_nbd is null or central_wallet_available_nbd >= 0);

alter table arbitrage.nbd_nbb_round_trips
  drop constraint if exists nbd_nbb_round_trip_payout_asset_check;
alter table arbitrage.nbd_nbb_round_trips
  add constraint nbd_nbb_round_trip_payout_asset_check
  check (participant_payout_asset = 'NBD');
