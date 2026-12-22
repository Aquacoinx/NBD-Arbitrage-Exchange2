# Supabase Edge Function administrator JWT migration

Status: review-only candidate. Candidate code and documentation are being repaired on this branch only. Nothing has been merged or deployed; no secrets, database rows, or production configuration have been changed.

## Shared authorization contract

Import authorizeAdminRequest from admin-auth.ts in each protected function.
For each non-OPTIONS request, call it before parsing a body or performing
reads/writes. Return its HTTP status and error when ok is false. The helper
calls Supabase Auth getUser(accessToken); it does not decode JWT claims locally.
Only the two confirmed Auth UUIDs are allowed.

All externally reachable admin functions must have platform JWT verification
enabled (verify_jwt = true) and must still call the shared helper. Platform JWT
validation alone is not the admin allowlist.

Remove all NBD_ADMIN_PASSWORD, x-admin-password, and password fallback checks
from the migrated functions and remove that header from CORS allowlists. Do not
accept an email, user metadata, body field, query parameter, or custom header
as an administrator identity.

## Internal function calls

Where an administrator request invokes another protected Edge Function,
forward the original caller's Authorization: Bearer <user access token>
header and an appropriate public/publishable apikey. The child function must
independently call authorizeAdminRequest. Never replace the forwarded user JWT
with a service-role bearer token and treat that as a human admin.

Automated jobs and service-to-service calls that do not originate from one of
the two administrators require a separately designed machine-authentication
contract. Do not silently grandfather the old password, allow service-role
tokens as human admins, or weaken the admin allowlist. Before migrating a
function, trace every caller and classify it as user-initiated or machine-
initiated. If a machine caller exists, keep that route blocked until its narrow
internal authorization is implemented and tested.

## Required integration inventory

The 29 protected deployed functions identified by the expanded read-only audit are:

- central-wallet-capital-refresh
- central-wallet-balance-snapshot
- central-wallet-sell-valuation
- central-wallet-capital-allocator
- central-wallet-capital-plan
- central-wallet-funding-admin
- central-wallet-nbd-balance-refresh
- central-wallet-nbd-valuation-pipeline
- capital-readiness-smoke-test
- startup-capital-dashboard
- startup-capital-recovery-verifier
- queue-capital-coverage-gate
- outgoing-funds-recovery-gate
- round-cycle-route-readiness-gate
- admin-creator-fee-funding-dashboard
- creator-fee-admin-workflow
- creator-fee-central-wallet-deposit-verifier
- creator-fee-deposit-valuation
- nbd-admin
- nbd-verify
- nbd-relay-sequential-cycle-evaluator
- cross-chain-recovery-qualification-gate
- internal-cross-chain-route-feasibility-engine
- round-cycle-live-six-leg-preflight
- relay-message-correlation-verifier
- chain-settlement-reconciliation-writer
- transaction-settlement-evidence-reader
- cross-chain-two-sided-settlement-reconciler
- round-cycle-realized-pnl-audit

The expanded audit also found `nbd-relay-sequential-cycle-evaluator` (deployed v6, `verify_jwt=false`). It is a quote-only endpoint but writes successful cross-chain Relay quote snapshots using the service-role key and consumes `RELAY_API_KEY`. It is therefore included as the 29th protected function. Its candidate now uses the shared admin allowlist, candidate gateway verification is enabled, and the invalid USDC mint is corrected. The deployed endpoint has not been changed.

The exact deployed source for all 29 functions has now been exported read-only
from Supabase and preserved under
`supabase/functions/_deployed_originals/<function>/index.ts`. The deployed
bundle versions and bundle SHA-256 values are recorded in
`DEPLOYED-SOURCE-MANIFEST.md`; raw preserved-source SHA-256 values are also
stored separately in `supabase/functions/deployed-source-manifest.json` and
checked by the rollback integrity test. These originals are rollback baselines and
must remain untouched. The working candidate files are stored separately at
`supabase/functions/<function>/index.ts`.

## Deployment sequence (not authorized by this review task)

1. [x] Export and preserve exact deployed source for all 29 functions; see
   `DEPLOYED-SOURCE-MANIFEST.md`.
2. [ ] Complete caller graph from pristine sources, including pg_cron,
   GitHub workflows, scheduled tasks, and function-to-function invocations.
3. [ ] Compare each working candidate against its pristine source and apply
   the helper without dropping behavior or weakening method/CORS protections.
4. [ ] Add per-function tests for GET/POST behavior, CORS, caller forwarding,
   and read/write side effects; classify machine callers separately.
5. [ ] Verify platform `verify_jwt` configuration for every user-facing
   protected function, without changing production configuration yet.
6. [ ] Run all contract, type-check, and integration tests in an isolated
   candidate environment and resolve every failure.
7. [ ] Review the complete diff and rollback bundle.
8. [ ] Obtain separate approval before any Supabase deployment or secret change.

Production trading, signing, broadcasting, swaps, transfers, approvals, and
payouts must remain disabled throughout.

## Operational readiness audit — 2026-12-22

Read-only Supabase inspection confirms:

- `cycle_accounting`: 0 rows; `cycle_leg_accounting`: 0 rows.
- `round_trip_accounting`: 0 rows; `cross_chain_bridge_evidence` and
  `cross_chain_settlement_pairs`: 0 rows.
- `cycle_leg_fee_evidence` and `cycle_leg_fee_applicability`: 0 rows.
- `inventory_ledger_accounts` and `inventory_balance_snapshots`: 0 rows.
- `relay_quote_snapshots`: 2 rows; latest quote is from 2026-12-16.
- `route_token_usd_valuations`: 44 rows, all expired; latest observation is
  2026-12-17 13:51 UTC; zero rows are independently attested.
- The database already has a `validate_round_trip_accounting_link` trigger.
  It enforces exact equality between Cycle 1 USDG output, Cycle 2 USDG input,
  and `usdg_link_amount`; a second trigger prevents later updates from
  breaking the linked invariant. This schema contract is present, but no
  round-trip records currently exist.
- `public_trading_enabled=false`, `automatic_trading_enabled=false`,
  `queue_enabled=false`, `automatic_loss_coverage_enabled=false`, and
  `automatic_wallet_transfers_enabled=false`.

The previously recorded six-leg preflight was materially negative (about
-4,148 bps) and does not meet the 200–500 bps target. A new preflight was not
run because the connected Supabase tools available for this review expose
function source/metadata and read-only SQL, but do not provide a safe function
invocation path with a real administrator session.

Consequently, market freshness/independent attestation, fee and settlement
evidence, inventory snapshots, and a positive-net-profit preflight remain hard
launch blockers. No application/business evidence rows, secrets, or production configuration were changed during this audit. Read-only external probes created internal `pg_net` request/response records only.
Additional verification on 2026-12-22:
- Both allowlisted Auth UUIDs still exist, are not deleted or banned, and have
  confirmed email addresses. This confirms allowlist identity records only;
  it does not prove a live access-token `getUser` exchange.
- The read-only realized-P&L audit source reads `round_trip_accounting`,
  `cycle_leg_fee_evidence`, same-chain settlement reconciliation, cross-chain
  settlement pairs, and Relay correlation. Its code deliberately blocks
  final P&L when evidence is incomplete; current zero-row tables therefore
  prevent a completed audit rather than being silently treated as zero fees.

## Live market, inventory and route evidence — 2026-12-22

Read-only external RPC/API probes refreshed current diagnostics without writing application evidence rows:

- Solana inventory: 11,649,668.20951 NBD, 4.955981 USDC, and 0.021864597 SOL.
- Robinhood inventory: 14,653,938.677721726 NBB, 2.509448 USDG, and 0.001753682204695653 ETH. Current Pons allowances are 100,000 NBB and 1.0 USDG; no approval was requested.
- NBD GeckoTerminal pool: price about $0.0000105078, reserve about $11,148.81, but zero 24-hour volume/transactions. DexScreener returned no exact-address NBD pair.
- NBB market references conflict: Crius reports about $0.0000029769 with low confidence and about $85.97 liquidity; GeckoTerminal reports about $0.0000030782 and about $3,197 reserve, also with zero 24-hour volume. The direct Pons contract quote reserve is only about 42.984 USDG, consistent with the lower quote-side liquidity, not the larger GeckoTerminal reserve.
- USDG is around $1.00 with high-confidence liquidity of about $593,941; this does not validate NBD or NBB markets.
- Jupiter generated unsigned NBD→USDC orders for 1%, 5%, 10%, and 100% inventory sizes. Solana `simulateTransaction` succeeded at all four sizes; the full-inventory simulation output was about 118.241060 USDC with a network fee of 5,571 lamports (about $0.000317 at the contemporaneous SOL reference of $56.93). Jupiter still reports `priceImpactPct=-1` and `guaranteedPrice=false`, so this remains diagnostic, not a guaranteed executable price.
- A direct Pons `eth_call` for the currently allowed 100,000 NBB returned about 0.285754 USDG. The allowance covers only about 0.68% of the NBB wallet balance. The contract reports a 100 bps fee and 300 bps creator tax; the precise fee inclusion in the quote still requires independent reconciliation. Latest read-only Pons gas estimate is 128,350 units, about $0.003721 at the contemporaneous ETH reference.
- The configured Pons V3 return route uses USDG→WETH→NBB at a 1% pool fee. The USDG/WETH pool exists; the WETH/NBB pool does not exist at that fee tier. The Pons V3 candidate factory address was corrected to match the Quoter's embedded factory. The configured return route therefore remains unavailable.
- Relay smoke quotes returned HTTP 400 `NO_SWAP_ROUTES_FOUND` for 10,000 NBB→NBD and 5,200 NBD→NBB; the latest CI run repeats both probes. These are exact smoke-test amounts, not proof that every possible amount is unsupported; they do show the current configured Relay route is not quoteable at the tested sizes.
- The existing two Relay quote snapshots are from 2026-12-16 and have no cycle-leg mapping. Relay execution intents, request-to-cycle-leg mappings, and webhook inbox rows are all zero.

The round-trip USDG linkage trigger is present, but `round_trip_accounting`, cycle/leg accounting, settlement reconciliation, cross-chain bridge evidence, fee evidence, and inventory snapshots remain empty. `startup_capital_status` reports zero verified available startup capital and `new_startup_cycle_allowed=false`; platform operating capital reports zero verified available funds, `trading_enabled=false`, and `wallet_transfer_enabled=false`.

These diagnostics do not establish a profitable six-leg loop. No positive net return is proven, no market or settlement evidence was inserted into application tables, and no approvals, swaps, transfers, signatures, broadcasts, or payouts occurred. Internal `pg_net` request/response records were created by the read-only probes.

## Historical on-chain receipt fee diagnostics — 2026-12-22

The read-only evidence workflow now scans recent Solana signatures and Robinhood NBB/USDG transfer logs, fetches transaction receipts, and values native gas using the nearest hourly CoinGecko price sample. These receipts are historical wallet activity only; each is explicitly marked `cycle_leg_linkage=NONE` and `pnl_eligible=false`.

### Robinhood Chain receipts

- `0x59ef1fad925e7c8d8bc4b61efcd5dd97432306ef4cd2e8b49c804076ebacb778`: SUCCESS; wallet delta −15.000000 USDG / +4,932,836.548769167 NBB; gas 274,483 × 20,058,000 wei = 0.000005505580014 ETH. Nearest hourly WETH/USD sample $1,391.7199 was 60 seconds from the block timestamp; estimated gas value $0.007662.
- Its documented `CurveBuy` event layout reports quoteIn 14.925 USDG, tokensOut 4,932,836.548769167 NBB, fee 0.14925 USDG (100 bps of quoteIn), and tax 0.44775 USDG (300 bps). The wallet separately transferred 0.075 USDG to `0x7797…` and 14.925 USDG to the buyer/router, which then transferred 14.925 USDG to the curve.
- `0x34f7946efb3ee6de4143aed517c2b68d90a2e37199b6df067b12e4102d82ea94`: SUCCESS; wallet delta −30.000000 USDG / +9,721,102.128952559 NBB; gas 257,302 × 20,002,000 wei = 0.000005146554604 ETH. Nearest hourly WETH/USD sample $1,379.5836 was 411 seconds from the block timestamp; estimated gas value $0.007100.
- Its `CurveBuy` event reports quoteIn 29.85 USDG, fee 0.2985 USDG (100 bps), and tax 0.8955 USDG (300 bps). A separate 0.15 USDG transfer went to `0x7797…` (0.5% of gross input); 29.85 USDG passed through the buyer/router to the curve.
- `0x52498e070616ca1029022e05a5b64261e9f4b86b71eea6d39c5bb4a4e63a0368`: SUCCESS; wallet delta +27.509448 USDG and no NBB delta; gas 472,333 × 20,018,000 wei = 0.000009455161994 ETH. Nearest hourly WETH/USD sample $1,379.5836 was 327 seconds from the block timestamp; estimated gas value $0.013044. This is not an NBB cycle leg.

The `CurveBuy` event topic matches the event signature documented publicly by Pons/KingPad. However, Blockscout ABI/source lookup returned HTTP 403, Sourcify had no verified match, and Routescan did not support this chain endpoint. Therefore the event layout is documentation-supported and matches the raw topic, but the deployed contract source ABI and the recipient role of `0x7797…` remain unverified. The observed 0.5% transfer is recorded separately; it is not yet booked as a verified fee. If the 100 bps fee and 300 bps tax fields are charged on quoteIn in addition to that 0.5% transfer, the nominal fee-like burden is 4.48% of gross input. This is a diagnostic calculation, not a finalized all-in fee ledger.

### Solana receipts

- `5DSKkbjptVssnESR9i5VYAN2QFDRUG8Nshe5JFNxVcFcvzvbPH7SbQArepQrtGWeaowqYXtEaXhYcUR983HVB5UH`: SUCCESS; NBD +93,276.605985 / USDC −1.000000; fee 10,010 lamports (0.00001001 SOL); nearest hourly SOL/USD $56.9873 was 400 seconds from the block timestamp; estimated fee $0.000570.
- `4YmjJmuhqEBoGb8g5gDb7LkvSzUo49RBVLD3U8c1qifTtAHjqNahJq7k1fcjT4pjqKBawjuyp33GqujqY7jBkRcT`: SUCCESS; NBD −500,000 / USDC +5.129614; fee 10,136 lamports (0.000010136 SOL); nearest hourly SOL/USD $54.9891 was 256 seconds from the block timestamp; estimated fee $0.000557.
- `3VBuMM5NUtSkX8PxNsYYjq8W2aP2ui1oSSDEjN1NsEtuhspNjL9rNMujeva4gDRgD6miUiKiNDUHM237GyaFZ8Jk`: SUCCESS; NBD +51,463.561736 / USDC 0; fee 137,530 lamports (0.00013753 SOL); nearest hourly SOL/USD $55.3087 was 679 seconds from the block timestamp; estimated fee $0.007607.
- `47XaYGZj9SyPkmuReCBF7gjjwvan5PMTuSUMMFsbPGtpvMTbqbWcYoH5FhbQA7JKh826hT9SCDkK3beS5eaTvdPm`: SUCCESS; no NBD/USDC token delta; fee 5,000 lamports (0.000005 SOL); nearest hourly SOL/USD $56.9873 was 336 seconds from the block timestamp; estimated fee $0.000285.

All USD gas values above use the nearest hourly price sample, not a tick-level oracle observation. Native receipt fees are authoritative in ETH/lamports; the USD conversions are approximate. None of these transactions has a cycle-leg or two-sided settlement link, so none is eligible for realized arbitrage P&L.

### Full-inventory Pons allowance boundary

The latest read-only quote uses 100,000 NBB because the current Pons allowance is 100,000 NBB while the wallet holds approximately 14,653,938.677722 NBB. Allowance coverage is 0.68241% of the wallet balance. The 100,000-NBB quote is therefore a small diagnostic only; a full-inventory NBB→USDG quote was not run. No approval was requested or changed. The full-inventory route remains blocked until allowance coverage and the contract's output protection are independently validated.

## Administrator activation gate

The two recovery-admin registry rows match the two shared JWT allowlist identities, but neither is active: 0/2 confirmations and 0/2 active admins. The database function requires both registered administrators to confirm from separate authenticated sessions. This cannot be completed with a service-role token or by the assistant; no activation or confirmation writes were made.

## Jupiter Cycle 1 entry quote — read-only

CI run 51007537315 added an unsigned Jupiter USDC→NBD order and `simulateTransaction` for the historical 0.30 USDC test size. The quote returned 28,007.672 NBD (minimum threshold 27,727.59 NBD); simulation succeeded, with a 5,112-lamport simulated network fee and 41,828 compute units. The route used the configured NBD pool, but Jupiter returned `priceImpactPct=-1` and `guaranteedPrice=false`, so this is not an independently guaranteed executable price.

The corresponding Relay smoke test remains fixed at 5,200 NBD and returned no route. The exact 28,007.672-NBD Jupiter output has not been tested against Relay because the deployed smoke endpoint does not accept a dynamic amount and the Relay API credential is not available through the read-only workflow. Therefore Cycle 1 leg 2 is still unproven; no amount continuity or profit estimate is asserted.
