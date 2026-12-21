# Controlled reader v15 replacement assessment

**Decision: NOT READY FOR REPLACEMENT.** Production v14 remains active. This is a source and test assessment only; no reader deployment or replacement was performed.

## 1. Exact deployed baseline and rollback

- Live function: `transaction-settlement-evidence-reader`, ACTIVE v14.
- Live source hash reported by Supabase: `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.
- The retrieved v14 `index.ts` was preserved byte-for-byte at `rollback/transaction-settlement-evidence-reader-v14.index.ts`.
- Rollback runbook: `ROLLBACK.md`.
- Production audit v20 remains untouched.

## 2. Complete-source comparison

The retrieved deployed v14 source is 666 lines / 49,938 characters. Candidate v15 source is 702 lines / 52,851 characters.

### Preserved route/behavior surface
- Same function slug and JWT verification expectation (`verify_jwt=true` on deployed v14).
- Candidate retains the existing OPTIONS handling and existing POST action names:
  - `record_relay_actual_platform_fee`
  - `reconcile_relay_platform_fee_debit`
  - `value_historical_gas_fee`
- Existing native receipt and historical valuation functions remain present.
- Candidate keeps the GET evidence response read-only: `database_write:false`, `settlement_record_created:false`, `execution_enabled:false`, `signing_enabled:false`, `broadcasting_enabled:false`, `funds_moved:false`.
- No swap, signing, broadcasting, transfer, or payout execution path was added.

### Material candidate changes
- Adds the shared `rpc` / `feeEvidenceRpc` path to write/finalize fee evidence through the newly installed controlled database RPCs instead of direct REST table writes.
- Adds chain-aware transaction-hash comparison: Solana signatures remain case-sensitive; Robinhood/EVM hashes compare case-insensitively.
- Adds Relay source-hash selection that checks the actual signed webhook hash candidates instead of trusting a stale coalesced source hash.
- Adds checks and persistence of raw receipt evidence/digests; controlled RPC finalization accepts only native execution-fee and Relay-fee categories. DFlow and legacy platform-fee evidence remain excluded from this RPC path.
- The separate v20 audit matcher patch is not part of the reader replacement itself and must be reviewed as a separate change.

## 3. Compatibility and regression evidence

- Latest candidate CI run `50814948639` passed reader contract assertions, Deno type-check, v20 audit type-check, reader runtime integration tests, and isolated PostgreSQL RPC acceptance tests.
- Production RPCs were separately exercised in rollback-only database transactions: first insert, idempotent replay, digest conflict, verified finalization, forbidden status downgrade, JWT-role rejection, direct table-write denial, and EVM hash case-insensitive replay all behaved as expected. Test rows were rolled back.
- Candidate runtime tests use mocked HTTP/RPC/PostgREST responses. They prove the candidate's request construction and response handling, not a live Edge Function-to-PostgREST HTTP round trip.
- DFlow is not routed through the new controlled RPC path; it remains separate and must not be treated as verified by these reader tests.

## 4. Live HTTP integration gap — still open

A real HTTP test of candidate v15 requires candidate code to be running behind an Edge Function URL. The only currently deployed reader slug is v14. Replacing that slug would violate the explicit no-replacement boundary; deploying a second temporary function would create a new production endpoint and require cleanup/authorization. No such deployment was made, and no live candidate HTTP result is claimed.

To close this gap safely, the next controlled test must use an isolated non-production Supabase project or a separately approved temporary canary function with a distinct slug, JWT verification enabled, synthetic cycle/leg fixtures, actual PostgREST RPC calls, and cleanup verification. Do not use production v14 as a test target and do not deploy over it.

## 5. Release gate

**Blocked pending live HTTP integration evidence.** Before considering replacement:
1. Run the isolated/canary HTTP test described above.
2. Confirm the GET response schema and OPTIONS/JWT behavior against v14 fixtures.
3. Exercise each write action against the real RPCs through HTTP, including replay and rejection cases.
4. Confirm no DFlow route or legacy platform-fee category can enter the controlled RPC path.
5. Reconfirm the preserved v14 hash and all safety flags.
6. Obtain separate explicit approval before deploying candidate v15 to the production reader slug.

No production reader replacement, audit deployment, migration rollback, or trading action is authorized by this assessment.
