# Controlled RPC reader rollback runbook

**Status: prepared for review only. Do not execute against production without a separate explicit production-change approval.**

## Current verified state

- Production `round-cycle-realized-pnl-audit` remains ACTIVE v20.
- Production `transaction-settlement-evidence-reader` remains ACTIVE v14.
- The proposed RPC migration has not been applied. A read-only production catalog query returned no `arbitrage.record_execution_fee_evidence(jsonb)` or `arbitrage.finalize_execution_fee_evidence(uuid,text,jsonb)` functions.
- Therefore there is currently no production RPC DDL to reverse. Do not run the candidate migration or a speculative DROP script as part of rollback.

## Source rollback

If a future, separately approved deployment of this candidate must be reverted:

1. Restore the exact deployed v20 audit source, SHA-256:
   `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc`.
2. Restore the exact deployed v14 receipt-reader source, SHA-256:
   `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3`.
3. Verify both functions report the expected ACTIVE versions and compare the restored source hashes against the values above.
4. Verify the audit endpoint remains GET-only and reports read-only controls false. Verify the receipt reader's execution, signing, broadcasting, and funds-moved fields remain false.
5. Keep all trading, approvals, signing, broadcasting, swaps, transfers, payouts, and funds movement disabled.

## Database rollback policy

- Never delete fee-evidence rows during rollback.
- Do not drop the RPC functions or their idempotency indexes while any deployed reader may call them.
- Do not drop the indexes while evidence uniqueness depends on them.
- If the additive migration is deployed in the future, first restore all callers to code that no longer invokes the RPCs; independently verify there are no callers and preserve evidence rows; then prepare and review a separate down-migration. That down-migration must account for the prior index definition before removing/replacing indexes.
- This package intentionally contains no automatic DROP migration: the production catalog currently has no candidate RPC functions, and the prior generic idempotency-index definition must be preserved rather than guessed.

## Stop conditions

Stop and do not proceed if either source hash differs, either function is not ACTIVE, any control is true, evidence rows would be deleted, or any caller/dependency remains unresolved.
