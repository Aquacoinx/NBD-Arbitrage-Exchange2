# Controlled RPC reader and v20 integration package

**Review only. No production migration, deployment, or merge to main has occurred.**

## Baselines

- Production master: `round-cycle-realized-pnl-audit`, ACTIVE v20.
- Exact deployed v20 source SHA-256: `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc`.
- Production receipt reader: `transaction-settlement-evidence-reader`, ACTIVE v14.
- Exact deployed reader source SHA-256: `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.

## Package contents

- `index.ts`: controlled RPC reader patch. Native gas and Relay fee writes/finalization use the controlled RPC functions. Direct fee-table operations in these flows are reads only.
- `controlled_execution_fee_rpc.sql`: matching proposed migration. Defines the two service-role-only RPCs, explicit `postgres` ownership, EVM case-folded and Solana exact-hash uniqueness, and protected status transitions.
- `round-cycle-realized-pnl-audit.v20.index.ts`: prepared v20 audit source based on the exact deployed v20 source above. It changes native-gas hash matching to use chain-aware comparison so Solana base58 signatures remain case-sensitive.
- `round-cycle-realized-pnl-audit.v20.patch`: minimal unified diff for the two chain-aware native-gas matching changes in the deployed v20 source.
- `controlled_execution_fee_rpc.contract.test.mjs`: static reader/migration contract checks.
- `reader.runtime.integration.test.ts`: mocked runtime tests for GET read-only behavior, authorization, native gas RPC writes, SOL unit conversion, and Solana signature case sensitivity.
- `controlled_execution_fee_rpc.postgres.test.sql`: isolated PostgreSQL acceptance tests.
- `.github/workflows/controlled-fee-rpc-postgres.yml`: CI runs static checks, Deno type checks for both source files, reader runtime tests, and isolated PostgreSQL tests.

## Review findings

- Native receipt raw fees remain in the evidence payload; `fee_amount` is stored in human SOL/ETH units (lamports / 1e9, wei / 1e18).
- Fee-row lookup canonicalizes Robinhood/EVM hashes to lowercase while preserving exact Solana signatures; Relay retries return the RPC-provided idempotency/status result.
- Historical USD valuation recomputes the native fee from the finalized receipt and applies the exact transaction-minute Coinbase candle close. This is a historical minute-close proxy, not an exact tick price.
- Relay actual platform-fee evidence is read from authenticated Relay Requests v3 data. Its evidence row is inserted through the controlled RPC; debit reconciliation requires a unique origin-payer transfer matching the reported fee.
- The v20 audit consumes verified `fee_value_usd`; it does not interpret native `fee_amount` as raw lamports or wei.
- DFlow remains outside these two RPCs. The existing DFlow immutability trigger is preserved and its isolated protection test passes.
- Production table RLS/ACL were inspected read-only: `service_role` has SELECT only, and no direct fee-table write privileges. The proposed RPCs are not present in production.

## Validation

The current CI workflow runs:
1. Static controlled RPC contract assertions.
2. Deno type-check of the patched reader.
3. Deno type-check of the prepared v20 audit source.
4. Mocked reader runtime integration tests.
5. Isolated PostgreSQL RPC and DFlow immutability acceptance tests.

A successful isolated PostgreSQL run is not a substitute for a full production schema clone or a production migration rehearsal.

## Safety-control verification (production source read only)

- The active v20 audit source is GET-only and returns `read_only: true` with `trading_enabled`, `approvals_enabled`, `signing_enabled`, `broadcasting_enabled`, `transfers_enabled`, `payouts_enabled`, and `funds_moved` all explicitly false.
- The v20 audit response does not expose a `swaps_enabled` field. This is a reporting gap; it is not represented as a verified false setting. The audit handler itself rejects non-GET requests, so this function cannot execute swaps.
- The active v14 receipt reader is an evidence reader/writer only: GET reads receipts; POST records/finalizes fee evidence through the controlled evidence RPC contract. It does not contain a swap/execution route. Its returned receipt evidence marks `execution_enabled`, `signing_enabled`, `broadcasting_enabled`, and `funds_moved` false.
- Neither source exposes a global `swaps_enabled` control. Therefore this review verifies that these two functions cannot initiate swaps, but does not claim a project-wide swap switch was inspected.
- A read-only production catalog query returned no candidate RPC functions. No production migration was applied.

## Rollback plan (not executed)

See [`ROLLBACK.md`](./ROLLBACK.md) for the exact-source restore procedure, verified production baseline hashes, stop conditions, and database safeguards. No speculative DROP migration is included: the candidate RPCs are not deployed, and the prior idempotency-index definition must not be guessed.

The rollback policy preserves all fee-evidence rows and keeps any future RPC/index objects until all callers are confirmed reverted. No signing, broadcasting, swaps, transfers, approvals, payouts, or funds movement may be enabled during validation or rollback.

## Release gate

This branch is a review package only. No migration, deployment, merge to main, or production write has been authorized. v20 remains active; v21.2 remains a separate candidate.