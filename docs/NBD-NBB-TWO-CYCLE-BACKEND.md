# NBD ↔ NBB two-cycle backend

## Strategy boundary

This backend implements only:

1. NBD → NBB.
2. Wait for a return opportunity.
3. NBB → NBD.
4. Value the returned NBD in USDC.
5. Verify the participant's 2–5% realized return.
6. Verify central-wallet NBD availability and the registered participant Solana destination.
7. Reconcile participant payout and creator-fee treasury as separate ledgers.

Jupiter USDC ↔ NBD and Pons NBB ↔ USDG remain independent trading routes. They are not legs in this strategy. NBD and NBB are valued independently; no unit parity or matched-quantity assumption is used.

## Deployed backend components

- `nbd-relay-crosschain-quote-check`: participant round-trip intake, NBD→NBB and NBB→NBD Relay quotes, exact quote persistence. It accepts `POST action=create_round_trip`, then `GET stage=forward` or `GET stage=return`. A quote never means a settlement.
- `cross-chain-two-sided-settlement-reconciler`: verifies both chain transactions for one Relay leg, Relay status and signed webhook linkage, actual wallet token deltas, and amount continuity. Solana must be finalized; Robinhood Chain requires 12 confirmations. Amounts are checked against the quote within 50 bps.
- `return-cycle-participant-profit-gate`: replaces the old six-leg participant gate. It waits for the first settlement, obtains/persists a return quote, then waits for actual return settlement and valuation/cost evidence.
- `central-wallet-nbd-valuation-pipeline`: captures exact-amount candidate NBD→USDC valuations using Jupiter exact-in and Meteora DBC SDK minimum-output quotes. The market gate also requires DexScreener and GeckoTerminal pool evidence to meet liquidity/volume thresholds and agree within 100 bps. Initial valuation is triggered at round-trip creation; final valuation is triggered after return settlement. Candidates remain unverified until two-person review.
- `transaction-settlement-evidence-reader`: adds historical SOL/ETH gas-cost evidence for the four source/destination transactions. It counts gas only when the central wallet paid it. Relay v3 swap, execution, platform, app and sponsored fee components are validated and retained in the audit; they are not deducted again because Relay's quote output already reflects the quoted fees.
- The retired `round-cycle-live-six-leg-preflight` Supabase slot has been repurposed as the creator-fee central-deposit receipt verifier. It checks the exact token amount received by the central wallet on Solana or Robinhood Chain and stores the deposit block timestamp. Its legacy source is preserved at `archive/retired-round-cycle-live-six-leg-preflight-v37.ts`.
- The retired `round-cycle-six-leg-quote-evaluator` slot has been repurposed as the creator-fee deposit valuation gate. NBD deposits use exact Jupiter/Meteora quotes plus DexScreener/GeckoTerminal corroboration; NBB deposits use exact Pons V3 NBB→USDG quotes plus independent NBB/USDG market references. It requires valuation within 60 seconds of the deposit block time, then posts the 70/30 treasury allocation internally. Its legacy source is preserved at `archive/retired-round-cycle-six-leg-quote-evaluator-v3.ts`.
- `round-cycle-realized-pnl-audit`: audits the two-cycle realized P&L and separate creator-fee/payout ledgers. Its POST review action requires two distinct active Supabase Auth users registered as `project_admin` and `independent_reviewer`; both must approve the same evidence digest before net P&L is marked verified. The first reviewer can bootstrap their own project-admin role using the server bootstrap secret; that project admin can register a second confirmed Auth user as independent reviewer. Normal review submissions use each reviewer's own Auth session, not the shared bootstrap secret.
- `central-wallet-balance-snapshot`: can refresh inventory and, when passed a round-trip ID, check live central-wallet NBD after existing reservations against the participant's registered Solana destination. The payout amount is calculated as the verified USDC net profit converted at the final exact NBD valuation; it never falls back to the participant's returned principal. This is readiness only, not a transfer.

## Accounting tables

- `arbitrage.nbd_nbb_round_trips`: one record per participant round trip; two legs only.
- `arbitrage.nbd_nbb_round_trip_events`: append-only evidence history.
- Existing creator-fee revenue and payout-reserve ledgers remain separate. Only central-wallet deposits with an independently verified exact token delta and independent USD valuation count as available treasury funds. A separate immutable creator-fee recovery ledger tracks the $30 startup-recovery target. The allocation RPC applies 70% to the remaining target and 30% to working capital; any 70% share above the remaining target also moves to working capital. After the $30 target is recovered, 100% is working capital. The payout reserve is credited only after deposit amount and USD value are both verified.

## Safety

No function signs or broadcasts a transaction. Swaps, transfers, approvals, and payouts remain disabled. The settlement reconciler only records evidence after it independently verifies both chain sides and Relay linkage. The payout snapshot only reports whether NBD funds are available; it does not send them.

## Current blockers

- No round-trip records have been created yet.
- The initial and final USDC values are candidate valuations until the independent valuation attestation is completed.
- Verified all-in costs remain blocked until both chains' historical gas costs and Relay fee inclusion semantics are evidenced.
- Net P&L cannot be marked verified until both valuations, settlement linkage, and all costs are verified.
- Payout remains disabled until that verified net return is inside 2–5%, a fresh central-wallet NBD balance is sufficient after reservations, and the payout is separately approved and reconciled.
- The new two-person reviewer registry is empty. No admin identities were guessed or activated; the two correct Supabase Auth users must be explicitly registered before P&L can be finalized.

## Deployment and cleanup

Backend code and migrations are tracked on branch `strategy/nbd-nbb-two-cycle`; no frontend files were changed. The deployed Supabase project currently has 100 Edge Functions. The available Supabase integration exposes list/get/deploy but no Edge Function delete operation, so obsolete six-leg functions have not been falsely reported as deleted. The participant profit gate no longer calls the six-leg preflight. Old six-leg functions remain isolated pending a safe deletion path and full dependency review.
