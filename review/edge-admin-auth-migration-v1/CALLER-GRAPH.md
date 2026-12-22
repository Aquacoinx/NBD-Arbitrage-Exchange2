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
are outside the 29-function migration scope and must be separately reviewed
if they later become protected by the same admin policy. Do not change their
authentication as part of this patch.

## Newly discovered Relay quote snapshot writer

`nbd-relay-sequential-cycle-evaluator` is deployed as version 6 with `verify_jwt=false`. Although it only requests quotes and never signs or broadcasts transactions, it is not read-only: on successful cross-chain quotes it uses the service-role key to call `store_relay_quote_snapshot`, writing evidence rows, and it consumes the server-side `RELAY_API_KEY`. The public GET endpoint could therefore be repeatedly invoked to consume provider quota and create database rows. It is now included as the 29th protected function. The review candidate adds `adminAuthFailure(req)`, sets `verify_jwt=true` in candidate config, and corrects its invalid USDC mint. No production change has been made.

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
`return-cycle-participant-profit-gate`. Neither is in the 29-function admin
migration set. No active cron command directly invokes one of the 29 functions.

## Gateway verification baseline

Before any deployment, 20 of these 29 deployed functions had
`verify_jwt=false`; only 9 already had it enabled. The review candidate
`supabase/config.toml` sets `verify_jwt=true` for all 29. This file is
review-only and has not been applied to Supabase.

## Candidate caller verification

A second source scan of the candidate files confirms all 15 identified
protected parent-to-child edges use `forwardedAdminHeaders` with the original
user JWT. The request-chain contract test was expanded to assert the previously
missing central-wallet and realized-P&L child edges.

External child contracts were checked against live Supabase metadata:
- `round-cycle-independent-market-reference-collector`: deployed version 14,
  `verify_jwt=true`; preflight calls it with the service-role bearer for its
  internal read-only collector path.
- `pons-v3-usdg-nbb-route-quote`: deployed version 3, `verify_jwt=true`; callers
  use the service-role bearer for read-only quote diagnostics.
- `pons-v2-fee-verification-pipeline`: deployed version 67,
  `verify_jwt=true`; realized-P&L audit invokes its read-only diagnostic route.
- `nbd-independent-inventory-evaluator`: deployed version 20,
  `verify_jwt=false`; it remains outside the 28-function admin migration scope.

The service-role calls above are machine/backend calls to functions that do not
use the shared human-admin allowlist. They are not accepted by the shared
helper as administrator identities. The user-facing parent still verifies the
allowlisted user JWT.

## Remaining review risks

1. Inspect SQL scheduler function bodies and any generic dispatcher for
   indirect or dynamically constructed calls. The six cron command targets
   themselves do not directly invoke any of the 28 functions.
2. Dynamic URLs and external callers (including Vercel-side callers) are not
   proven absent by literal source scans.
3. Per-function HTTP/CORS and side-effect integration tests remain outstanding.
4. Live Supabase Auth verification for both allowlisted users and a denied user
   remains outstanding; the current tests use injected/mock verifiers.
5. Re-run the complete Deno type-check and contract suite after the latest
   identifier fixes before requesting any deployment approval.

No production function, secret, gateway setting, application/business database record, or trading
control was changed during this audit.

## Production baseline re-check

A fresh read-only comparison against the deployed Edge Function list matched all 29 manifest versions and original `verify_jwt` values (29/29). The review candidate has not been deployed; the live production configuration remains unchanged.
