alter table arbitrage.nbd_nbb_round_trips
  add column if not exists initial_valuation_verified boolean not null default false,
  add column if not exists final_valuation_verified boolean not null default false,
  add column if not exists settlement_evidence_verified boolean not null default false,
  add column if not exists verified_costs_complete boolean not null default false,
  add column if not exists net_pnl_verified boolean not null default false;

alter table arbitrage.nbd_nbb_round_trips
  drop constraint if exists nbd_nbb_round_trip_valued_requires_verified_evidence;
alter table arbitrage.nbd_nbb_round_trips
  add constraint nbd_nbb_round_trip_valued_requires_verified_evidence
  check (
    status not in ('valued','payout_eligible','payout_pending','paid')
    or (
      initial_valuation_verified
      and final_valuation_verified
      and settlement_evidence_verified
      and verified_costs_complete
      and net_pnl_verified
    )
  );
