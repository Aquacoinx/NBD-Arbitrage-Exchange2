# Supabase Edge Function administrator JWT migration

Status: review-only candidate. Candidate code and documentation are being repaired on this branch only. Nothing has been merged or deployed; no secrets, database rows, or production configuration have been changed.

## Shared authorization contract

Import authorizeAdminRequest from admin-auth.ts in each protected function.
For each non-OPTIONS request, call it before parsing a body or performing
reads/writes. Return its HTTP status and error when ok is false. The helper
calls Supabase Auth getUser(accessToken); it does not decode JWT claims locally.
Only the two confirmed Auth UUIDs are allowed.

All externally reachable admin functions must have platform JWT verification
enabled (verify_jwt = true) and must still call the shared helper. Platform JWT
validation alone is not the admin allowlist.

Remove all NBD_ADMIN_PASSWORD, x-admin-password, and password fallback checks
from the migrated functions and remove that header from CORS allowlists. Do not
accept an email, user metadata, body field, query parameter, or custom header
as an administrator identity.

## Internal function calls

Where an administrator request invokes another protected Edge Function,
forward the original caller's Authorization: Bearer <user access token>
header and an appropriate public/publishable apikey. The child function must
independently call authorizeAdminRequest. Never replace the forwarded user JWT
with a service-role bearer token and treat that as a human admin.

Automated jobs and service-to-service calls that do not originate from one of
the two administrators require a separately designed machine-authentication
contract. Do not silently grandfather the old password, allow service-role
tokens as human admins, or weaken the admin allowlist. Before migrating a
function, trace every caller and classify it as user-initiated or machine-
initiated. If a machine caller exists, keep that route blocked until its narrow
internal authorization is implemented and tested.

## Required integration inventory

The 29 protected deployed functions identified by the expanded read-only audit are:

- central-wallet-capital-refresh
- central-wallet-balance-snapshot
- central-wallet-sell-valuation
- central-wallet-capital-allocator
- central-wallet-capital-plan
- central-wallet-funding-admin
- central-wallet-nbd-balance-refresh
- central-wallet-nbd-valuation-pipeline
- capital-readiness-smoke-test
- startup-capital-dashboard
- startup-capital-recovery-verifier
- queue-capital-coverage-gate
- outgoing-funds-recovery-gate
- round-cycle-route-readiness-gate
- admin-creator-fee-funding-dashboard
- creator-fee-admin-workflow
- creator-fee-central-wallet-deposit-verifier
- creator-fee-deposit-valuation
- nbd-admin
- nbd-verify
- nbd-relay-sequential-cycle-evaluator
- cross-chain-recovery-qualification-gate
- internal-cross-chain-route-feasibility-engine
- round-cycle-live-six-leg-preflight
- relay-message-correlation-verifier
- chain-settlement-reconciliation-writer
- transaction-settlement-evidence-reader
- cross-chain-two-sided-settlement-reconciler
- round-cycle-realized-pnl-audit

The exact deployed source for all 29 functions has now been exported read-only
from Supabase and preserved under
`supabase/functions/_deployed_originals/<function>/index.ts`. The deployed
bundle versions and bundle SHA-256 values are recorded in
`DEPLOYED-SOURCE-MANIFEST.md`; raw preserved-source SHA-256 values are also
stored separately in `supabase/functions/deployed-source-manifest.json` and
checked by the rollback integrity test. These originals are rollback baselines and
must remain untouched. The working candidate files are stored separately at
`supabase/functions/<function>/index.ts`.

## Deployment sequence (not authorized by this review task)

1. [x] Export and preserve exact deployed source for all 29 functions; see
   `DEPLOYED-SOURCE-MANIFEST.md`.
2. [ ] Complete caller graph from pristine sources, including pg_cron,
   GitHub workflows, scheduled tasks, and function-to-function invocations.
3. [ ] Compare each working candidate against its pristine source and apply
   the helper without dropping behavior or weakening method/CORS protections.
4. [ ] Add per-function tests for GET/POST behavior, CORS, caller forwarding,
   and read/write side effects; classify machine callers separately.
5. [ ] Verify platform `verify_jwt` configuration for every user-facing
   protected function, without changing production configuration yet.
6. [ ] Run all contract, type-check, and integration tests in an isolated
   candidate environment and resolve every failure.
7. [ ] Review the complete diff and rollback bundle.
8. [ ] Obtain separate approval before any Supabase deployment or secret change.

Production trading, signing, broadcasting, swaps, transfers, approvals, and
payouts must remain disabled throughout.

## Operational readiness audit — 2026-12-22

Read-only Supabase inspection confirms:

- `cycle_accounting`: 0 rows; `cycle_leg_accounting`: 0 rows.
- `round_trip_accounting`: 0 rows; `cross_chain_bridge_evidence` and
  `cross_chain_settlement_pairs`: 0 rows.
- `cycle_leg_fee_evidence` and `cycle_leg_fee_applicability`: 0 rows.
- `inventory_ledger_accounts` and `inventory_balance_snapshots`: 0 rows.
- `relay_quote_snapshots`: 2 rows; latest quote is from 2026-12-16.
- `route_token_usd_valuations`: 44 rows, all expired; latest observation is
  2026-12-17 13:51 UTC; zero rows are independently attested.
- The database already has a `validate_round_trip_accounting_link` trigger.
  It enforces exact equality between Cycle 1 USDG output, Cycle 2 USDG input,
  and `usdg_link_amount`; a second trigger prevents later updates from
  breaking the linked invariant. This schema contract is present, but no
  round-trip records currently exist.
- `public_trading_enabled=false`, `automatic_trading_enabled=false`,
  `queue_enabled=false`, `automatic_loss_coverage_enabled=false`, and
  `automatic_wallet_transfers_enabled=false`.

The previously recorded six-leg preflight was materially negative (about
-4,148 bps) and does not meet the 200–500 bps target. A new preflight was not
run because the connected Supabase tools available for this review expose
function source/metadata and read-only SQL, but do not provide a safe function
invocation path with a real administrator session.

Consequently, market freshness/independent attestation, fee and settlement
evidence, inventory snapshots, and a positive-net-profit preflight remain hard
launch blockers. No application/business evidence rows, secrets, or production configuration were changed during this audit. Read-only external probes created internal `pg_net` request/response records only.
Additional verification on 2026-12-22:
- Both allowlisted Auth UUIDs still exist, are not deleted or banned, and have
  confirmed email addresses. This confirms allowlist identity records only;
  it does not prove a live access-token `getUser` exchange.
- The read-only realized-P&L audit source reads `round_trip_accounting`,
  `cycle_leg_fee_evidence`, same-chain settlement reconciliation, cross-chain
  settlement pairs, and Relay correlation. Its code deliberately blocks
  final P&L when evidence is incomplete; current zero-row tables therefore
  prevent a completed audit rather than being silently treated as zero fees.
