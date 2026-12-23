alter table arbitrage.nbd_nbb_round_trip_events
  drop constraint if exists nbd_nbb_round_trip_events_event_type_check;
alter table arbitrage.nbd_nbb_round_trip_events
  add constraint nbd_nbb_round_trip_events_event_type_check
  check (event_type in (
    'round_trip_created','forward_quote_observed','forward_settlement_verified',
    'return_opportunity_observed','return_quote_observed','return_settlement_verified',
    'round_trip_valuation_verified','valuation_candidate_observed','valuation_evidence_rejected',
    'cost_evidence_observed','cost_evidence_verified','central_wallet_balance_verified',
    'participant_payout_authorized','participant_payout_verified',
    'creator_fee_deposit_verified','treasury_reconciled','blocked'
  ));
