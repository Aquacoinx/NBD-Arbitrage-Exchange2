# Supabase Edge Function administrator JWT migration

Status: review-only candidate. This package is not deployed and does not modify
Supabase functions, secrets, database rows, or production configuration.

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

The 28 deployed functions identified by the read-only audit are:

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
- cross-chain-recovery-qualification-gate
- internal-cross-chain-route-feasibility-engine
- round-cycle-live-six-leg-preflight
- relay-message-correlation-verifier
- chain-settlement-reconciliation-writer
- transaction-settlement-evidence-reader
- cross-chain-two-sided-settlement-reconciler
- round-cycle-realized-pnl-audit

The deployed Edge Function source is not present in this GitHub repository
(the repository tree contains the Next.js app and the existing review
candidate, but no supabase/functions source tree). Therefore this review
package supplies the shared helper, contract tests, and integration contract;
it does not pretend that the 28 deployed function bodies have been patched.

## Deployment sequence (not authorized by this review task)

1. Export and preserve exact deployed source for all 28 functions.
2. Trace all inbound and outbound callers, including schedulers and workflows.
3. Port source into version control and apply the helper to every route.
4. Add per-function tests for GET/POST behavior, CORS, caller forwarding, and
   read/write side effects.
5. Set verify_jwt = true for user-facing protected functions.
6. Run contract and integration tests in an isolated candidate environment.
7. Review the complete diff and rollback bundle.
8. Obtain separate approval before any Supabase deployment or secret change.

Production trading, signing, broadcasting, swaps, transfers, approvals, and
payouts must remain disabled throughout.
