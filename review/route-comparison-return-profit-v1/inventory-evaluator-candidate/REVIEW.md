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

- No authenticated live candidate invocation has been performed.
- No fresh reservation snapshot is available from the independent reservation ledger.
- Existing persisted reservation/valuation evidence is insufficient to establish eligible free inventory and independent market prices.
- Passing CI does not make the evaluator trade-ready.
- Production evaluator v19 remains unchanged.

## Decision

**Source review: conditionally complete for the isolated candidate; production replacement is not recommended yet.**

The source-level correction and read-only contract are covered by CI. Authentication must be enabled at deployment, and live authenticated invocation plus fresh independent reservation/market evidence remain outstanding. Any production replacement requires separate explicit user approval. No production deployment, database write, transaction signing/broadcast, or funds movement is authorized by this review.
