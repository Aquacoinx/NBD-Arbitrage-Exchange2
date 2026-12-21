# Isolated inventory evaluator candidate review

## Scope

Candidate source is an isolated snapshot of deployed `nbd-independent-inventory-evaluator` v19. It is not deployed and does not replace production.

## CI evidence

- Run #127 passed the Deno contract suite after the reservation snapshot validation correction.
- Run #128 passed the Deno contract suite after correcting this candidate's source-change comment.
- These runs establish contract/type-test success only; they do not establish a live invocation or live wallet/market evidence.

## Source comparison

The candidate preserves the evaluator's existing GET-only diagnostic flow and response contract. Its changes relative to the inspected v19 source are:

1. Correct the Solana USDC mint to `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`.
2. Add an explicit return type to the token-account information helper for TypeScript compatibility.
3. Cast the Meteora pool client for access to the SDK method whose declaration is marked protected.
4. Annotate the paired liquidation results to resolve TypeScript inference.
5. Guard the ETH/USD calculation against a missing USDG USD price.

The candidate continues to create unsigned Jupiter/Meteora diagnostic transactions and simulate them. It does not sign or broadcast transactions. No swap, transfer, approval, payout, or funds movement is enabled by this candidate.

## Authentication requirement before any replacement

The deployed v19 function currently reports `verify_jwt=false`. This permits unauthenticated invocation at the Supabase gateway. Because each GET performs multiple external RPC/API calls and unsigned transaction simulations, leaving this endpoint publicly callable is not acceptable for the replacement.

**Required deployment setting: `verify_jwt=true`.** Supabase Edge Functions already use this setting for other functions in this project. The candidate does not implement a custom authentication bypass or accept a query-string secret. A caller must supply a valid Supabase JWT in the Authorization header.

The deployment tool supports setting `verify_jwt` at deployment time. This is a deployment configuration, not a source-code change. It must be explicitly set to true if replacement is later approved. A dashboard invocation must use an authenticated session/JWT. Do not turn JWT verification off to make manual testing easier.

## Remaining limitations

- No authenticated live candidate invocation has been performed yet; the workflow now contains a manual-dispatch harness that runs the isolated candidate locally, connects with the restricted database login, and assesses both directions without deploying the candidate.
- A dedicated `nbd_candidate_reader` login now exists with `NOINHERIT`, `NOSUPERUSER`, `NOBYPASSRLS`, no role/database creation rights, and SELECT-only grants plus table-specific SELECT RLS policies on the five evidence tables. A role-switch verification confirmed `transaction_read_only=on`, SELECT access, no INSERT access, and row visibility under RLS. Its password and GitHub Actions connection secret are not configured yet.
- The inventory refresh previously updated only `arbitrage.inventory`; it did not initialize the independent ledger. A restricted `service_role` RPC bootstrap now creates ledger accounts and invokes the existing finalized-snapshot reconciliation function from fresh chain observations.
- The central-wallet balance snapshot function is now version 5. It reads Solana at `finalized` commitment and Robinhood at the `finalized` block, writes explicit finalized evidence-source labels, and invokes the ledger bootstrap RPC. The source is mirrored under `review/.../functions/central-wallet-balance-snapshot/index.ts`.
- The bootstrap creates no reservations. Zero reservation rows are valid while no active cycle exists; the read-only access preflight now reports this state rather than treating it as a database-access failure.
- Existing NBD/NBB valuation observations remain `received` and expired, not fresh independently verified prices. Inventory eligibility therefore remains blocked until fresh verified market observations exist.
- Passing CI does not make the evaluator trade-ready.
- Production evaluator v19 remains unchanged.

## Ledger initialization and evidence pipeline

Migration `20261221200000_initialize_inventory_ledger_from_finalized_inventory` adds a `SECURITY DEFINER` RPC callable only by `service_role`. It derives ledger accounts and balance snapshots only from fresh (10-minute maximum), verified inventory rows labelled `solana_finalized_rpc` or `robinhood_finalized_rpc`; it checks token precision, chain/source matching, wallet/token identity, and legacy reservation consistency. It delegates reconciliation to the existing `reconcile_inventory_snapshot` function, which records immutable evidence and keeps spendable inventory disabled unless the snapshot matches. It creates no reservations and moves no funds.

The read-only database preflight now validates the restricted role and SELECT-only privileges separately from evidence readiness. It reports missing ledger/market evidence without failing merely because the reservation table is empty. The authenticated candidate harness also verifies the paired NBD/NBB finalized snapshots, wallet identity, reservation parity, persisted NBB reference, and both bridge directions. It reports blockers as a successful diagnostic validation rather than treating ineligibility as a CI failure.

## Decision

**Source review: conditionally complete for the isolated candidate; production replacement is not recommended yet.**

The source-level correction and read-only contract are covered by CI. Authentication must be enabled at deployment, and live authenticated invocation plus fresh independent reservation/market evidence remain outstanding. Any production replacement requires separate explicit user approval. Supporting database migrations for the finalized-inventory ledger bootstrap, restricted reader role/RLS policies, and pending-balance reconciliation have been applied; the existing `central-wallet-balance-snapshot` Edge Function was updated to version 5 to collect finalized chain observations and invoke that bootstrap. These supporting changes do not deploy or replace the candidate evaluator and do not enable trading, signing, broadcasting, swaps, transfers, payouts, or funds movement. No ledger rows have been created yet because the refreshed finalized wallet snapshot has not been invoked.
