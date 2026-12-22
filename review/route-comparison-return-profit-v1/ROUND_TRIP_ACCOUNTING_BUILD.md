# Two-cycle / six-leg accounting candidate

Status: review-only SQL migrations; not applied to Supabase production.

## Route contract

Cycle 1 has exactly three legs:

1. Solana USDC → Solana NBD (Jupiter)
2. Solana NBD → Robinhood NBB (Relay or an independently validated central-wallet route)
3. Robinhood NBB → Robinhood USDG (Pons)

Cycle 2 has exactly three legs:

1. Robinhood USDG → Robinhood NBB (Pons)
2. Robinhood NBB → Solana NBD (Relay or an independently validated central-wallet route)
3. Solana NBD → Solana USDC (Jupiter)

The writer validates chain, asset, token address, leg order, positive input/output amounts, within-cycle amount continuity, and exact Cycle 1 USDG output = Cycle 2 USDG input. It requires all six quote observations to be no older than 60 seconds.

## Candidate migrations

- `20261222093000_enforce_usdg_round_trip_link_invariant.sql`: preserves the existing database trigger contract. The round-trip row must match both cycle rows exactly; later cycle updates cannot break the USDG link. Existing foreign keys restrict deletion of linked cycles.
- `20261222094500_record_quoted_round_trip_snapshot.sql`: adds a service-role-only, atomic quote snapshot writer. It creates two quoted cycle records, six quoted leg records, and one quoted round-trip record in one transaction.

## Deliberate limitations

- The writer only records `quoted` snapshots. It does not mark any cycle settled.
- It does not create transaction hashes, settlement evidence, fee evidence, or realized P&L.
- Fee fields and stored total-cost fields remain zero in this quote-only snapshot. Provider fee components must not be deducted twice; verified fees are recorded later through the fee-evidence pipeline.
- The writer returns `settlement_proven=false` and `pnl_eligible=false`.
- No wallet action, token approval, swap, transfer, signing, broadcast, or payout is performed.

## Required next evidence

After the route gates pass, a separate settlement workflow must attach the actual source/destination receipts to each leg, reconcile all six legs, verify native gas at transaction timestamps, reconcile provider/Relay/Pons fees, and only then update the cycle/round-trip status for independent realized-P&L review.

Do not apply these migrations to production until the candidate SQL has been reviewed and separately approved.

## Internal central-wallet conversion qualification

The quote-only writer accepts `internal_central_wallet` for the two NBD↔NBB conversion legs as an alternative quote provider to Relay. It still values NBD and NBB independently and requires both source and destination inventory checks in the quote engine.

Important: the current realized-P&L audit still requires Relay message correlation for every cross-chain leg. Therefore an internal central-wallet quote cannot be marked settled or P&L-eligible yet. A separate internal-conversion settlement-evidence contract must be implemented before this route can replace Relay for realized accounting. The candidate deliberately fails closed rather than treating an internal quote as a completed bridge.
