# Edge Function caller and scheduler audit

Read-only review of pristine deployed source exports and live Supabase configuration on 2026-12-22. This is an inventory, not a deployment change.

## User-initiated protected-to-protected calls

| Caller | Protected child | Candidate behavior |
|---|---|---|
| central-wallet-capital-refresh | central-wallet-balance-snapshot | Forward original user Authorization JWT |
| central-wallet-capital-refresh | central-wallet-sell-valuation | Forward original user Authorization JWT |
| central-wallet-capital-refresh | central-wallet-capital-allocator | Forward original user Authorization JWT |
| central-wallet-nbd-valuation-pipeline | central-wallet-nbd-balance-refresh | Forward original user Authorization JWT |
| central-wallet-nbd-valuation-pipeline | central-wallet-sell-valuation | Forward original user Authorization JWT |
| capital-readiness-smoke-test | central-wallet-capital-allocator | Forward original user Authorization JWT |
| capital-readiness-smoke-test | queue-capital-coverage-gate | Forward original user Authorization JWT |
| capital-readiness-smoke-test | outgoing-funds-recovery-gate | Forward original user Authorization JWT |
| queue-capital-coverage-gate | central-wallet-capital-allocator | Forward original user Authorization JWT |
| round-cycle-route-readiness-gate | round-cycle-live-six-leg-preflight | Forward original user Authorization JWT |
| creator-fee-admin-workflow | creator-fee-central-wallet-deposit-verifier | Forward original user Authorization JWT |
| round-cycle-live-six-leg-preflight | central-wallet-nbd-balance-refresh | Forward original user Authorization JWT |
| round-cycle-live-six-leg-preflight | central-wallet-sell-valuation | Forward original user Authorization JWT |
| chain-settlement-reconciliation-writer | transaction-settlement-evidence-reader | Forward original user Authorization JWT |
| round-cycle-realized-pnl-audit | relay-message-correlation-verifier | Forward original user Authorization JWT |

The preflight also invokes `round-cycle-independent-market-reference-collector`
and `pons-v3-usdg-nbb-route-quote`; the feasibility engine invokes
`nbd-independent-inventory-evaluator` and `pons-v3-usdg-nbb-route-quote`;
the realized-P&L audit invokes `pons-v2-fee-verification-pipeline`. These
are outside the 28-function migration scope and must be separately reviewed
if they later become protected by the same admin policy. Do not change their
authentication as part of this patch.

## Scheduled callers

Live `cron.job` inspection found six active jobs:
- Every minute: SQL-only `close_expired_round_cycle_batches()`.
- Every minute: `dispatch_return_cycle_scheduler()`, which signs an HMAC
  request to `return-cycle-scheduler-worker`.
- Every minute: SQL-only `expire_round_cycle_confirmations()`.
- Every minute: SQL-only `refresh_pending_return_batch_confirmations()`.
- Every 15 minutes: `recovery-audit-external-anchor` via its separate
  `x-anchor-secret`.
- Every 15 minutes: `recovery-audit-bitcoin-proof-verifier` via its separate
  `x-anchor-secret`.

The scheduler worker is deployed separately (version 3), has
`verify_jwt=false`, validates the scheduler HMAC contract, and calls
`return-cycle-participant-profit-gate`. Neither is in the 28-function admin
migration set. No active cron command directly invokes one of the 28 functions.

## Gateway verification baseline

Before any deployment, 19 of these 28 deployed functions had
`verify_jwt=false`; only 9 already had it enabled. The review candidate
`supabase/config.toml` sets `verify_jwt=true` for all 28. This file is
review-only and has not been applied to Supabase.

## Remaining review risks

1. Confirm the call edges above against the complete candidate source and
   add assertions for every protected child call, not only representative
   edges.
2. Check each function's CORS allowlist and method behavior after the JWT
   migration.
3. Add isolated HTTP integration tests for missing, invalid, non-allowlisted,
   and allowlisted user JWTs, including child-to-child propagation.
4. Test that machine-only scheduled callers remain on their separate HMAC
   contract and cannot authenticate as either human administrator.
5. Re-run the complete Deno type-check and contract tests to green before
   requesting any deployment approval.

No Supabase function, secret, gateway setting, database record, or trading
control was changed during this audit.
