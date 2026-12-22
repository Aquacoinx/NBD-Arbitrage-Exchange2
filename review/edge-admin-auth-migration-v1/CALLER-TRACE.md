# Deployed Edge Function caller trace

Project: `crcjqloicrucpygrzszb`
Review branch: `review/edge-admin-auth-migration-v1`
Scope: all 29 protected deployed Edge Functions plus the other 71 active Edge Functions and active `cron.job` entries, read-only.

## Direct references found inside the 29 affected functions

| Caller | Callee(s) referenced in source |
|---|---|
| `central-wallet-capital-refresh` | `central-wallet-balance-snapshot`, `central-wallet-sell-valuation`, `central-wallet-capital-allocator` |
| `central-wallet-capital-plan` | `central-wallet-balance-snapshot` |
| `central-wallet-nbd-valuation-pipeline` | `central-wallet-sell-valuation`, `central-wallet-nbd-balance-refresh` |
| `capital-readiness-smoke-test` | `central-wallet-capital-allocator`, `queue-capital-coverage-gate`, `outgoing-funds-recovery-gate` |
| `queue-capital-coverage-gate` | `central-wallet-capital-allocator` |
| `round-cycle-route-readiness-gate` | `round-cycle-live-six-leg-preflight` |
| `admin-creator-fee-funding-dashboard` | `creator-fee-central-wallet-deposit-verifier` |
| `creator-fee-admin-workflow` | `creator-fee-central-wallet-deposit-verifier` |
| `round-cycle-live-six-leg-preflight` | `central-wallet-sell-valuation`, `central-wallet-nbd-balance-refresh` |
| `chain-settlement-reconciliation-writer` | `transaction-settlement-evidence-reader` |
| `round-cycle-realized-pnl-audit` | `relay-message-correlation-verifier` |

These source references are candidate call edges; the exact request method, payload, and authentication headers must be preserved and tested when the candidate patch is applied.

## Additional protected quote writer discovered

`nbd-relay-sequential-cycle-evaluator` was found in the prior set of other active functions. Its deployed v6 configuration has `verify_jwt=false`; it calls Relay `/quote/v3` and, for successful cross-chain quotes, writes `relay_quote_snapshots` through a service-role RPC. It does not sign or broadcast, but it is a privileged evidence writer and API-quota consumer. It has been moved into the 29-function protected scope on the review branch, with the original v6 source preserved, a shared admin JWT gate added, and candidate `verify_jwt=true`. Its USDC mint constant is also corrected. This is a candidate-only repair; the deployed endpoint remains unchanged until separate deployment approval.

## Other active Edge Functions

All 71 other active deployed Edge Function sources were fetched and checked for literal references to `nbd-relay-sequential-cycle-evaluator`; no matches were found. A GitHub repository code search and active-cron search also found no references. This does not prove the absence of dynamically constructed URLs, external callers, or calls made through a generic dispatcher.

## Active scheduled jobs

Read-only inspection of `cron.job` found six active jobs:

- Jobs 1–4 run SQL functions for round-cycle batch closure, scheduler dispatch, confirmation expiry, and pending confirmation refresh. None directly invokes one of the 29 affected Edge Function endpoints.
- Jobs 5–6 invoke `recovery-audit-external-anchor` and `recovery-audit-bitcoin-proof-verifier`, respectively. Neither endpoint is in the 29-function migration scope.

No active cron job directly targets any of the 29 affected functions. The scheduler SQL functions still require separate source review to determine whether they dispatch work indirectly through a queue or another service.

## Authentication migration constraints

- The first-party parent-to-child call chain in `central-wallet-capital-refresh` currently forwards the legacy `x-admin-password` header. Candidate migration must forward the original user Bearer JWT and have every child independently verify it.
- Other identified parent-child edges must be reviewed for the same pattern before patching.
- Do not treat a service-role JWT as an administrator.
- No scheduler or machine caller may be silently granted the human-admin allowlist. If a legitimate machine caller is discovered, give it a separately scoped service-to-service credential and explicit tests.
- No deployment, secret changes, application/business database writes, or production behavior changes were performed as part of this trace. Read-only external probes created internal `pg_net` request/response records.

## Completeness boundary

The scan detects literal function-slug references in deployed Edge Function source and direct HTTP cron targets. It cannot prove the absence of dynamically assembled URLs, calls from Vercel or other external systems, or indirect dispatch hidden behind SQL functions. These require separate caller evidence before deployment approval.


## CI execution

Latest successful review run: [51005267128](https://github.com/Aquacoinx/NBD-Arbitrage-Exchange2/actions/runs/51005267128).

- Shared auth helper, all 29 protected functions, and both diagnostic candidates type-checked.
- Legacy password-auth scan passed.
- Migration/authorization contract tests: 23 passed, 0 failed.
- Rollback integrity test enforced all 29 preserved-source SHA-256 values.
- Live Supabase Auth `getUser` negative path passed: missing token → 401; invalid token → 401.
- Read-only market/inventory job passed, including live market checks, Jupiter unsigned simulations, Pons reserve/gas checks, Pons V3 pool checks, Relay quote smoke tests, and historical Solana/Robinhood receipt fee extraction.
- Publicly documented `CurveBuy` event fields were decoded from raw receipts; deployed contract source ABI remains unverified.
- A valid allowlisted admin session and an authenticated-but-not-allowlisted user session have not been tested live; no user credential was requested or used.

No production deployment, merge, secret change, or trading activation occurred.
## Rollback rehearsal

An isolated, non-production rollback rehearsal passed on branch `review/edge-admin-auth-rollback-rehearsal-v1`: [run 51006033900](https://github.com/Aquacoinx/NBD-Arbitrage-Exchange2/actions/runs/51006033900). It restored `central-wallet-capital-refresh` from the preserved deployed original, matched the manifest SHA-256, restored its original `verify_jwt=false` setting, type-checked the original source using an isolated Deno config, and confirmed only the rehearsal function/config/workflow files changed. No deployment or production config push was run. The main migration branch remains unchanged.

## Two-admin recovery activation status

Read-only database check: the recovery-admin registry contains exactly two rows and both match the shared JWT allowlist, but active_admin_count=0, confirmation_rows=0, and distinct_confirmers=0. `confirm_recovery_admin_activation()` requires both registered users to confirm from separate authenticated sessions before activating the pair. This gate is intentionally not bypassed; neither session was impersonated and no confirmation row was written.

## Production baseline re-check

A fresh read-only comparison of the 29 manifest entries against the live Supabase Edge Function list matched **29/29 deployed versions and `verify_jwt` settings**. The candidate auth changes remain review-branch-only; production still matches the preserved pre-migration baseline.

## Supabase advisor findings reviewed

- `public.confirm_recovery_admin_activation()` is `SECURITY DEFINER` and executable by authenticated users, but its body requires the caller to be one of exactly two registered administrators, a confirmed email, and two distinct authenticated confirmations before activation. The registry is currently 0/2 active; no activation was performed.
- `public.submit_nbd_entry(...)` is a public participant-submission RPC. Its body requires submissions to be open, validates wallet/hash/username formats, and only marks an entry verified when a matching verified on-chain log exists. Its fixed search path is `pg_catalog, public`. It is not an arbitrage trade or wallet-transfer function.
- The two mutable-search-path findings are `SECURITY INVOKER` trigger functions for fee-evidence immutability. They are not `SECURITY DEFINER`; search-path hardening is a separate database migration and was not mixed into this auth patch.
- Leaked-password protection remains disabled at the Supabase Auth setting level; no Auth setting was changed.
