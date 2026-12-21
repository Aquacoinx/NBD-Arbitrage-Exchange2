# Controlled reader v15 replacement assessment

**Decision: NOT READY FOR REPLACEMENT.** Production v14 remains active. This is a source and isolated-test assessment only; no reader deployment or replacement was performed.

## 1. Exact deployed baseline and rollback

- Live function: `transaction-settlement-evidence-reader`, ACTIVE v14.
- Live source hash reported by Supabase: `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.
- The retrieved v14 `index.ts` is preserved at `rollback/transaction-settlement-evidence-reader-v14.index.ts`; its preserved source length is 49,938 characters.
- Rollback runbook: `ROLLBACK.md`.
- Production audit v20 remains untouched.
- The additive controlled RPC migration remains installed in production. No rollback/drop migration is included or authorized.

## 2. Complete-source comparison

The retrieved deployed v14 source is 666 lines / 49,938 characters. Candidate v15 source is 702 lines / 52,851 characters (before the test-only RPC URL overrides described below).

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
- Adds the shared `feeEvidenceRpc` path to record/finalize fee evidence through the controlled database RPCs instead of direct REST table writes.
- Adds chain-aware transaction-hash comparison: Solana signatures remain case-sensitive; Robinhood/EVM hashes compare case-insensitively.
- Adds Relay source-hash selection that checks the actual signed webhook hash candidates instead of trusting a stale coalesced source hash.
- Adds checks and persistence of raw receipt evidence/digests; controlled RPC finalization accepts only native execution-fee and Relay-fee categories. DFlow and legacy platform-fee evidence remain excluded from this RPC path.
- Adds environment-overridable Solana RPC and Coinbase historical-price base URLs for deterministic isolated tests. Production defaults remain the existing public RPC and Coinbase endpoints.
- The separate v20 audit matcher patch is not part of the reader replacement itself and must be reviewed as a separate change.

## 3. Compatibility and regression evidence

Latest complete candidate CI run: [50822096027](https://github.com/Aquacoinx/NBD-Arbitrage-Exchange2/actions/runs/50822096027) — **SUCCESS**.

The run passed:
- Reader contract assertions.
- Candidate reader Deno type-check.
- Prepared v20 audit source Deno type-check.
- Reader runtime integration tests.
- Isolated PostgreSQL schema/RPC acceptance setup.
- Local PostgREST startup and readiness.
- Actual Deno reader HTTP-to-PostgREST integration test.

The isolated HTTP test exercised:
- Missing authorization and malformed request rejection.
- DB-backed cycle-leg lookup and unlinked-hash rejection.
- POST admin-password rejection.
- Successful `record_receipt_fee` through the real `record_execution_fee_evidence` RPC.
- Persisted native SOL fee evidence in pending status, with USD value still zero/unvalued.
- Idempotent replay without a duplicate row.
- Historical SOL fee valuation using a deterministic Coinbase candle fixture.
- Successful `finalize_execution_fee_evidence` RPC and persisted verified status, valuation fields, evidence reference, and updated digest.
- Execution/signing/broadcasting/funds-moved flags remaining false.

The HTTP path was a real local Deno handler → local PostgREST → isolated PostgreSQL round trip. Chain receipt and historical-price responses were deterministic local fixtures. This is not a deployed Supabase Edge Function canary and does not claim live mainnet receipt verification.

The PostgreSQL acceptance suite separately tests ACL/RLS, first insert, replay, digest conflict, unauthorized JWT role, status-regression rejection, EVM case-insensitive replay, Solana case-sensitive linkage, DFlow immutability, and exclusion of DFlow/legacy platform-fee categories from controlled finalization. Production RPC checks were previously exercised in rollback-only transactions; those synthetic test transactions were rolled back.

## 4. Remaining compatibility gaps

- The actual HTTP test now proves the receipt-fee record and historical-finalize RPC paths. It does not yet exercise the two Relay POST actions (`record_relay_actual_platform_fee` and `reconcile_relay_platform_fee_debit`) through HTTP.
- Add an explicit OPTIONS HTTP assertion and compare GET/OPTIONS/JWT response behavior with the preserved v14 contract.
- DFlow remains a separate evidence path and must not be treated as verified by the new reader RPC tests.
- No live candidate Supabase Edge Function endpoint was deployed; production v14 was not used as a test target.

## 5. Release gate

**Still blocked from production replacement.** Before considering replacement:
1. Complete HTTP integration coverage for both Relay POST actions, including their relevant replay/rejection cases.
2. Add and pass explicit OPTIONS and v14 GET/JWT compatibility assertions.
3. Reconfirm the preserved v14 source hash and all production safety flags.
4. Complete the separate v20 audit compatibility review; do not conflate it with the reader replacement.
5. Obtain separate explicit approval before deploying candidate v15 to the production reader slug.

No production reader replacement, audit deployment, migration rollback, or trading action is authorized by this assessment.
