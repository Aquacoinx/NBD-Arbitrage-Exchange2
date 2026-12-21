# Controlled reader v15 replacement assessment

**Decision: NOT READY FOR PRODUCTION REPLACEMENT.** Production `transaction-settlement-evidence-reader` v14 remains active. Candidate v15 is still confined to the review branch and isolated CI. No production reader deployment or replacement was performed.

## 1. Exact deployed baseline and rollback

- Live function: `transaction-settlement-evidence-reader`, ACTIVE v14.
- Deployed v14 source hash reported by Supabase: `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.
- The byte-preserved v14 source remains at `rollback/transaction-settlement-evidence-reader-v14.index.ts`; its source length is 666 lines / 49,938 characters.
- Rollback runbook: `ROLLBACK.md`.
- Production audit v20 remains untouched.
- The additive controlled RPC migration remains installed in production. No rollback/drop migration is included or authorized.

## 2. Complete-source comparison

- Preserved v14 source: 666 lines / 49,938 characters.
- Candidate v15 source: 704 lines / 53,051 characters.

### Preserved route/behavior surface
- Same function slug and deployed JWT verification expectation (`verify_jwt=true`).
- Candidate retains OPTIONS handling and the existing POST action names:
  - `record_relay_actual_platform_fee`
  - `reconcile_relay_platform_fee_debit`
  - `value_historical_gas_fee`
- Existing native receipt and historical valuation functions remain present.
- GET remains read-only: `database_write:false`, `settlement_record_created:false`, `execution_enabled:false`, `signing_enabled:false`, `broadcasting_enabled:false`, `funds_moved:false`.
- No swap, signing, broadcasting, transfer, or payout execution path was added.

### Material candidate changes
- Uses controlled `record_execution_fee_evidence` and `finalize_execution_fee_evidence` RPCs for evidence writes rather than direct REST table writes.
- Uses chain-aware hash matching: Solana signatures remain case-sensitive; Robinhood/EVM hashes compare case-insensitively.
- Selects the Relay source hash from hashes actually present in the signed webhook instead of trusting a stale coalesced source hash.
- Persists receipt evidence and digests; the controlled RPC path allows only native execution-fee and Relay-fee categories. DFlow and legacy platform-fee evidence remain outside this RPC path.
- Supports test-only Solana RPC, Coinbase price API, and Relay API base URL overrides. Production defaults remain the existing endpoints.
- The v20 audit matcher change remains a separate review item and is not part of the reader replacement.

## 3. Compatibility and regression evidence

Latest complete CI run: [50825570978](https://github.com/Aquacoinx/NBD-Arbitrage-Exchange2/actions/runs/50825570978) — **SUCCESS**.

All workflow steps passed:
- Reader contract assertions.
- Candidate reader Deno type-check.
- Prepared v20 audit source Deno type-check.
- Reader runtime integration tests.
- Isolated PostgreSQL schema and RPC acceptance tests.
- Local PostgREST startup/readiness.
- Actual Deno reader HTTP → local REST adapter → PostgREST → isolated PostgreSQL integration.

### Relay HTTP actions — successful paths proven
The test uses a local deterministic Relay Requests v3 fixture and seeded isolated mapping, execution-intent, and signature-verified webhook rows. It proves:
1. `record_relay_actual_platform_fee` obtains the request, validates the signed-success webhook, both chain transaction hashes, route assets, fee currency and payer attribution.
2. The reader persists the actual Relay platform fee as pending through `record_execution_fee_evidence`.
3. A replay returns the same evidence row idempotently, with no duplicate.
4. `reconcile_relay_platform_fee_debit` reads the exact source transaction through the local Solana RPC fixture, finds one matching payer-to-recipient transfer for the exact fee amount, and finalizes through `finalize_execution_fee_evidence`.
5. PostgreSQL confirms verified status, the transfer proof, the revised evidence digest, and the recorded balance-delta inclusion rule.

### OPTIONS and GET/JWT compatibility against preserved v14
The same CI run starts the preserved v14 source as a separate HTTP handler. The test-only copy points its Solana RPC constant to the local deterministic fixture; the rollback source itself is not modified.

The test proves:
- OPTIONS returns the same status and allowed-methods header in v14 and v15.
- Unauthenticated GET is rejected in both.
- Authenticated invalid GET has matching status and error/read-only response.
- Successful GET is exercised against both handlers using the same local RPC fixture; status, cycle/leg/hash identity, read-only behavior, and no-write/no-execution safety flags are checked.
- Candidate GET independently confirms its read-only response and disabled execution flags.

### Test scope and limits
Relay API, Solana receipt/transfer, and Coinbase historical price responses are deterministic local fixtures. The HTTP/database boundary is real, but this is not a deployed Supabase Edge Function canary and does not claim live mainnet transaction verification or live Relay verification.

The PostgreSQL suite also covers ACL/RLS, first insert, idempotent replay, digest conflict, unauthorized JWT role, forbidden status regression, EVM case-insensitive replay, Solana case-sensitive linkage, DFlow immutability, and exclusion of DFlow/legacy platform-fee categories from controlled finalization. Previously completed production RPC checks were performed in rollback-only transactions; no synthetic test rows were persisted.

## 4. Remaining release gates

**Production replacement remains blocked.**
1. Complete the separate v20 audit compatibility review; do not conflate it with reader v15.
2. Reconfirm the live v14 deployment identity and safety flags immediately before any future replacement decision.
3. Review the final candidate diff and rollback procedure.
4. Obtain separate explicit approval before deploying candidate v15 to the production reader slug.

No production reader replacement, audit deployment, additional production migration, funds movement, or trading action is authorized by this assessment.


## 5. Separate v20 audit compatibility regression work

The review branch now has dedicated tests for chain-aware transaction-hash identity and round-trip USDC boundary matching.

Coverage:
- Solana signatures match exactly; case and whitespace mutations fail.
- Robinhood/EVM hashes compare case-insensitively; different hashes fail.
- Missing and non-string hashes fail closed.
- Cycle 1 start and Cycle 2 end USDC boundary amounts must exactly match the round-trip record; missing, non-finite, or mismatched amounts fail.
- The audit response exposes the boundary-match result used by the existing blocker check.

This is candidate-branch-only work. It does not deploy or modify production v20 or v14 and does not enable trading. Review remains open until CI passes and remaining audit compatibility checks are completed.


## 6. Separate v20 audit compatibility review — source review closed

Review completed against the exact deployed v20 baseline:
- Production function remains ACTIVE v20 with JWT verification enabled.
- Deployed source SHA-256 remains `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc`.
- Candidate source preserves the existing GET-only method contract, OPTIONS response, admin-password header check, database read paths/schema selections, read-only response, and v20 audit identity.
- Candidate source diff is limited to: Deno library reference; chain-aware transaction-hash identity (Solana exact case, EVM case-insensitive); using that identity when collecting and matching native gas evidence; round-trip USDC start/end boundary comparison; and one additive response field exposing the boundary result.
- Candidate Deno type-check and dedicated compatibility tests passed in CI run `50828748345`.
- The tests cover hash identity, missing/malformed hashes, and round-trip boundary mismatches.

Review disposition: **SOURCE / SCHEMA / HTTP-CONTRACT COMPATIBILITY REVIEW CLOSED** for the candidate v20 audit copy.

Explicit limitations:
- This does not constitute a live production Edge Function canary or gateway JWT test.
- No production v20 deployment or replacement was performed.
- The source-level review does not create fee, settlement, cycle, or profitability evidence. Live inventory and market refresh are still outstanding.
- The v20 production function remains unchanged and active.

This closure is separate from the v14-to-v15 reader replacement assessment. The reader replacement remains NOT READY until its own gates and a separate explicit deployment approval are satisfied.
