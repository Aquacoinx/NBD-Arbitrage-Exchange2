# Controlled RPC reader rollback runbook

**Status: review only. No reader replacement or candidate deployment has been performed.**

## Verified production baseline

- Production `transaction-settlement-evidence-reader`: ACTIVE v14.
- Exact deployed `index.ts` SHA-256: `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.
- A byte-for-byte source snapshot is preserved at `review/controlled-rpc-reader-v15/rollback/transaction-settlement-evidence-reader-v14.index.ts`.
- Production `round-cycle-realized-pnl-audit`: ACTIVE v20; source SHA-256 `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc`.

## Database state

The additive controlled execution fee RPC migration **has been applied** and verified in production:
- `arbitrage.record_execution_fee_evidence(jsonb)`
- `arbitrage.finalize_execution_fee_evidence(uuid,text,jsonb)`
- Associated idempotency indexes are installed.
- EXECUTE is limited to `service_role`; anon/authenticated/PUBLIC cannot execute.
- Evidence table direct INSERT/UPDATE/DELETE remains unavailable to `service_role`.
- No rollback/drop migration is included or authorized. Do not remove RPCs or indexes while any caller may depend on them; preserve evidence rows.

## Reader rollback procedure (only after a separately approved candidate deployment)

1. Retrieve the preserved v14 source snapshot above.
2. Restore it to the existing `transaction-settlement-evidence-reader` function only with explicit production deployment approval.
3. Verify the function is ACTIVE and its deployed source SHA-256 equals `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.
4. Verify GET/OPTIONS authorization and response contract, including read-only, no database write, no settlement record, no execution/signing/broadcasting, and no funds movement.
5. Keep the additive RPCs and indexes in place until an independently reviewed database rollback is approved.

## Stop conditions

Stop if the v14 snapshot hash differs, function status is not ACTIVE, any safety control becomes true, or rollback would delete evidence or remove a dependency.
