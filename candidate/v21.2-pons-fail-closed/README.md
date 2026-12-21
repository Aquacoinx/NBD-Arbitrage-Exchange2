# NBD realized P&L audit v21.2 — local read-only candidate

**Status: local candidate only. Not deployed.** This package does not modify Supabase, GitHub, Vercel, database rows, secrets, schedules, trading controls, or wallets.

## Baseline

- Function: `round-cycle-realized-pnl-audit`
- Live source inspected: v20
- Live v20 Supabase ezbr_sha256 metadata: `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc`
- Live source length: 45,078 characters
- Candidate source: `index.ts`, revision `21.2-v20-reporting-merged`
- The v20 source remains deployed and can be re-fetched through the connected Supabase service. Before any future deployment, re-fetch the live v20 source and compare its source-file SHA-256 against the preserved rollback source hash `7e3520f82a3d21fff6600d41f45d75b002b322885840e9e8514f3caf56f4788d`. The exact v20 source is preserved at `../../rollback/v20-dashboard-export/source/index.ts`, SHA-256 `7e3520f82a3d21fff6600d41f45d75b002b322885840e9e8514f3caf56f4788d`, and was compared character-for-character with the source retrieved from Supabase.

## v21.2 changes

1. Removes the Pons v66 endpoint call completely. Source inspection established that v66 can write fee-credit and checkpoint/withdrawal reconciliation rows despite its read-only response label. The audit never invokes it.
2. Retains the live Relay correlation check only. Its deployed v1 source was inspected: its two outbound requests are default GET requests; no POST/PATCH/PUT/DELETE method or Supabase table insert/upsert/update/delete call was found. SHA-256: `1e8b2227ac61e37e7e0c2f192bc7c8616ddf524a9afeec5de8427297e4b7b428`.
3. Keeps the canonical two-cycle, three-leg route checks, token-address identity, exact USDG/USDC decimal continuity, 50-bps settlement-writer policy, two-sided cross-chain evidence, native gas evidence, Relay payer-debit reconciliation, complete pagination and startup-capital gates.
4. Adds `dflow_transfer_fee` as a separate fee category. It cannot satisfy or be relabelled as `swap_fee` or `platform_fee`.
5. Adds a local DFlow row mapper requiring the finalized successful receipt, DFlow program and FeeEvent discriminator, exactly one action/event/transfer, exact three-way raw-amount match, exact mint and token-account match, authority/source-account match, zero `platform_fee_bps`, digest and independent USD valuation.
6. The DFlow mapper deliberately emits `verification_status=pending`; it does not assert payer balance-delta reconciliation. P&L remains blocked until an independent verifier proves that the fee is included in the round-trip boundary delta. The fee is not subtracted again.
7. If DFlow applicability is absent, the audit does not infer zero. It requires a separate `cycle_leg_fee_applicability` record keyed by cycle, leg and transaction hash; no legacy boolean column is assumed. The proposed migration makes that table append-only and requires finalized, successful, complete instruction-scan evidence; `unknown` and missing records block.
8. Pons fee evidence must pass persisted semantic and historical-recipient checks. There is no live Pons verification call. Existing Pons/Jupiter persistence-writer gaps remain blockers; missing fee rows are not treated as zero.

## Read-only behavior

`index.ts` has exactly two outbound fetch sites and both explicitly specify `method: "GET"`:

- PostgREST reads of existing `arbitrage` rows.
- `relay-message-correlation-verifier` GET for cross-chain legs.

No Pons v66 call, evidence writer, database mutation method, transaction construction, signing, broadcast, approval, swap, transfer, payout or funds movement is present.

The response hard-codes all execution controls and P&L/profitability eligibility to false.

## Files

- `index.ts` — Edge Function replacement candidate.
- `audit-core.ts` — pure validation helpers for routes, exact decimals, settlement matching, gas, Relay and DFlow fee evidence.
- `fee-contract.ts` — shared persisted fee-row contract and local DFlow TransferFee row mapper. It is not a production writer.
- `audit-core.node.test.mjs` — Node regression harness for the existing audit helpers.
- `audit-v21.test.mjs` — DFlow audit-consumer tests.
- `fee-contract.test.mjs` — DFlow fee-contract tests.
- `static-safety.test.mjs` — static read-only and no-Pons-call checks.
- `deno-shim.d.ts` — minimal local Deno declarations used only for strict TypeScript checking.
- `20261219_add_dflow_transfer_fee_category.sql` — proposed migration only; adds the distinct category, append-only applicability records, and immutable DFlow evidence payload protection; not executed.
- `V20-BASELINE-MANIFEST.md` — exact live baseline pin and rollback requirement.

## Local verification

Executed successfully in this package:

- Node syntax checks for `index.ts`, `audit-core.ts` and `fee-contract.ts` using Node's TypeScript strip mode.
- Strict TypeScript check of the complete Edge Function and pure modules using the local Deno declaration shim.
- 18 existing audit-core regression assertions.
- 27 DFlow audit-consumer assertions, including canonical evidence-digest recomputation and tamper rejection.
- 21 DFlow shared fee-contract assertions.
- 43 static read-only safety assertions, including no Pons v66 endpoint call, no mutating HTTP method, exactly two explicit GET fetch sites and all execution/P&L controls false.

These are local deterministic and static checks. They are **not** a Deno deployment test, live Supabase integration test, live provider payload test, or production writer test.

## Release blockers

- The DFlow category CHECK migration is only proposed. It has not been applied.
- No production DFlow persistence writer exists. The mapper is local-only.
- DFlow fee applicability must be explicitly evidenced per transaction; absent rows are not accepted as proof of zero.
- No deployed Jupiter/Pons provider-fee persistence writers have been identified. Those legs remain blocked until receipt-proven rows and independent fee semantics exist.
- Pons v66 remains excluded because of its internal persistence side effects.
- The v20 rollback source is preserved and compared; re-fetch and re-verify the live v20 source before any future deployment.
- Deno strict type-check passed; the Edge Function runtime, isolated PostgreSQL trigger runtime, and live Supabase integration tests remain outstanding.

**Decision: do not deploy.** A complete evidence audit is not profitability approval and does not authorize execution.


## v21.2 DFlow applicability closure (candidate update)

- Each leg requires exactly one applicability attestation for its exact transaction hash.
- `expected` requires a finalized successful full instruction scan with at least one DFlow invocation and a matching DFlow fee row.
- `not_applicable` requires a finalized successful full scan with zero DFlow invocations; a DFlow fee row on such a leg is rejected.
- `unknown`, missing, duplicate, incomplete, failed, or unfinalized attestations block.
- The proposed migration protects the applicability table as append-only and prevents rewriting/deleting DFlow fee evidence payload fields; verification lifecycle fields may still transition.
- The candidate reads `cycle_leg_fee_applicability`; the migration must be separately reviewed and approved before this candidate can run against production schema.


## Persisted evidence digest contract

- `evidence_digest` is lowercase hexadecimal SHA-256 of the canonical JSON value stored in `evidence_reference`.
- Canonicalization recursively sorts object keys lexicographically, preserves array order, and emits compact JSON with no insignificant whitespace; strings and scalar values use JSON serialization.
- The audit consumer parses the persisted reference, recomputes this digest with WebCrypto SHA-256, and rejects malformed references, payload/digest mismatches, and substituted digests.
- The digest binds the persisted payload; it is not a transaction signature and is not a substitute for finalized receipt, semantic decoding, payer-debit reconciliation, or immutable database storage.
- The proposed migration remains unapplied. Its append-only/immutable triggers protect persisted evidence after insertion; no production writer is included.

## Pons platform-fee fail-closed patch (2026-12-20)

- The candidate now rejects every Pons `platform_fee` evidence row, even if its legacy semantic fields appear complete, because the actual persisted Pons platform-fee evidence contract has not been established in this package.
- The explicit blocker is `PONS_PLATFORM_FEE_PERSISTED_CONTRACT_UNAVAILABLE`.
- Other provider fee checks remain unchanged. This does not establish a Pons fee writer or prove any Pons fee amount.
- The Pons v66 verifier remains excluded; do not invoke it for capture because its deployed source has database persistence side effects despite its read-only response label.
- Added `pons-platform-fee-fail-closed.test.mjs` for static policy assertions.
- Re-ran all four existing Node suites and the new focused Pons policy suite successfully: 112 assertions total (18 + 27 + 21 + 43 + 3).
- Deno type-check and local test suites passed. Edge Function runtime and isolated PostgreSQL trigger integration tests remain outstanding. No migration or production deployment was performed.


## v20 reporting compatibility restored — v21.2 consolidated candidate

- Candidate revision: `21.2-v20-reporting-merged`.
- Restores the v20 `schema_model` and evidence-completion `status` response fields.
- Restores v20 count aliases for Relay correlation, Relay fee evidence, active reserved capital, and complete three-leg cycles.
- Restores the full startup-capital report: verified sellable wallet value, allocated and returned amounts, outstanding startup capital, realized loss, available capital, allocation policy and full-principal replenishment requirement.
- Retains v21.2 pagination coverage, exact decimal continuity, route identity, two-sided settlement checks, DFlow applicability and persisted evidence digest validation.
- Retains Pons fail-closed behavior. The unsafe Pons v66 verifier is not restored or called.
- The v20 source remains preserved separately and unchanged.
- This remains a read-only candidate. No migration is applied, no production function is changed, and all execution, trading, signing, broadcasting, transfer, payout, P&L and profitability controls remain disabled.
