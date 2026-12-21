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

## Rollback plan (not executed)

1. Keep deployed v20 active unless a separately approved integration is completed.
2. If the v20 audit source patch is later deployed and must be reverted, restore the exact original v20 source identified by SHA-256 above, then verify the function is ACTIVE and its read-only controls remain false.
3. If the reader patch is later deployed and must be reverted, restore the exact deployed reader v14 source identified by SHA-256 above. Its legacy direct fee-table writes remain blocked by the existing `service_role` ACL, so POST fee recording will fail closed until a reviewed writer is restored.
4. Do not delete fee evidence during rollback. Keep the RPC functions and uniqueness indexes until all callers are confirmed reverted. Only remove the RPC functions/indexes in a separate reviewed rollback migration after confirming there are no dependent callers and no evidence rows whose uniqueness relies on those indexes.
5. Do not enable signing, broadcasting, swaps, transfers, approvals, payouts, or funds movement during validation or rollback.

## Release gate

This branch is a review package only. No migration, deployment, merge to main, or production write has been authorized. v20 remains active; v21.2 remains a separate candidate.