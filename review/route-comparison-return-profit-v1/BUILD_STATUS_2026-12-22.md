# NBD Arbitrage backend build status — 22 December 2026

This is a review-branch status record. It does not authorize merge, production deployment, approvals, signing, swaps, transfers, payouts or fund movement.

## Verified engineering progress

- Admin JWT migration covers 31 protected Edge Functions.
- 31 exact deployed source originals are preserved and hash-checked for rollback.
- The candidate protects the internal NBD/NBB reference quote and the market-reference writer with the shared verified-admin gate.
- The Pons V2 fee-evidence worker is preserved at deployed version 67; its candidate requires the exact service-role bearer rather than accepting any Bearer token. Gateway JWT verification remains enabled.
- Route-comparison and authentication tests have passed on recent commits. The latest curve-ABI inspection workflow is still running at the time of this record.
- The quote-only six-leg accounting writer and exact USDG handoff invariant are present as review-only SQL migrations.
- The realized-P&L audit explicitly refuses to treat an internal central-wallet quote as a Relay settlement.

## Live authentication and inventory blockers

- Supabase Auth missing-token and invalid-token rejection checks passed.
- Unit tests cover allowlisted administrators and verified non-admin rejection.
- A live successful administrator session has not been demonstrated; both recovery-admin registry entries remain inactive and have no activation confirmations.
- The persisted inventory observations are stale for ledger initialization. The initializer requires finalized observations no older than 10 minutes.
- `inventory_ledger_accounts`, `inventory_balance_snapshots`, and `inventory_ledger_journal` each have zero rows.

## Route evidence

- NBD and NBB market references fail minimum activity/confidence gates; both observed pools had zero 24-hour volume.
- NBB independent references differ by more than the configured 2% dispute threshold.
- Relay returned `NO_SWAP_ROUTES_FOUND` for both tested NBB→NBD and NBD→NBB sizes.
- Pons V3 has USDG/WETH pools across fee-tier units 100, 500, 3000 and 10000, but no WETH/NBB pool at any of those tiers.
- The NBB Pons V2 bonding curve was independently resolved from the Robinhood Chain factory's `TokenLaunched` receipt. The resolver confirms the configured curve address and USDG pair token. Fee attribution remains `NOT_PERFORMED`.
- The 100,000 NBB curve quote returns about 0.285754 USDG, approximately 401 bps below the NBB spot reference before other costs. Current allowance covers only 0.68241% of NBB inventory. No allowance was changed.
- The internal central-wallet quote is indicative only: its 2%/4% output fee assumptions are unverified, so `quote_available=false`.

## Accounting and profitability blockers

- `round_trip_accounting`: 0 rows.
- `cycle_leg_accounting`: 0 rows.
- `cycle_leg_fee_evidence`: 0 rows.
- `cycle_leg_fee_applicability`: 0 rows.
- `cross_chain_bridge_evidence`: 0 rows.
- `route_token_usd_valuations`: 44 rows, 0 current, 0 current verified; latest persisted observation 17 December 2026.
- The new quote writer only records six quoted legs and an exact USDG handoff. It deliberately sets `settlement_proven=false` and `pnl_eligible=false`; it has not been applied to production.
- The current realized-P&L audit still requires Relay correlation for cross-chain settlement. Internal central-wallet settlement evidence is not yet implemented.
- No fully verified six-leg round trip or positive 2–5% net return has been demonstrated.

## Remaining build sequence

1. Complete the current CI run and inspect the verified NBB curve ABI for a usable USDG→NBB quote method.
2. Complete a real authorized-admin session and two-admin recovery activation; refresh finalized inventory and initialize the inventory ledger only after the freshness gate passes.
3. Finish Pons V2 fee recipient/event attribution and independently verify the all-in Pons fee/gas treatment.
4. Implement a separate internal central-wallet conversion settlement-evidence contract; do not classify it as Relay.
5. Persist and reconcile all six legs, the exact USDG handoff, both-sided settlement evidence, native gas and provider fees.
6. Run the read-only realized-P&L audit and require positive system net plus the genuine 2–5% return.
7. Complete the launch-gate audit. Production remains disabled until separately authorized.

## Safety state

No merge or deployment. No secret changes. No approvals, signing, broadcasting, swaps, transfers, payouts or funds moved. Backend only; no frontend changes.

## Pons V2 route correction — review candidate update

- NBB is being treated as a Pons V2 launch, not as a Pons V3 Uniswap V3 pool. The V3 pool scan remains diagnostic-only and is no longer a six-leg route blocker.
- The correct pre-graduation route is the token-specific Pons V2 bonding curve: USDG→NBB via `buy(uint256,uint256,address)`, and NBB→USDG via `sell(uint256,uint256,address)`.
- The six-leg preflight candidate now calls a new admin-gated, GET-only Pons V2 quote function. It caps quote sizes to the central wallet's current balance and allowance, simulates only with `eth_call`/`eth_estimateGas`, and does not approve, sign, broadcast or move funds.
- The curve's reserve/threshold comparison is not sufficient to establish its lifecycle phase. The quote function and CI evidence job now query the Pons V2 factory's full event history from the launch block. `LaunchSwept`, `PoolGraduated`, permanent-lock and rescue events determine whether the curve is active, swept, graduated or rescued. If the lifecycle query fails or the threshold is reached before sweep, curve quoting is blocked.
- The event-only curve ABI fallback decodes documented `CurveBuy`, `CurveSell`, snipe-tax and fee events when the public Blockscout ABI endpoint is unavailable. It remains explicitly unverified as a full contract ABI and cannot prove recipient roles or storage layout.
- Curve event `fee` and `tax` values are retained as raw quote-asset amounts; `CurveBuy.fee` includes base fee plus any snipe tax, `CurveSell.fee` is base fee, and creator tax is separate. `SnipeTaxCharged` is a component of the buy fee and must not be double-counted. Actual transfer recipients and gas still require receipt reconciliation.
- The read-only CI evidence job now scans recent curve buy/sell logs involving the central wallet and fetches their receipts and NBB/USDG Transfer logs. This remains diagnostic; it does not persist accounting evidence.
- The new Pons V2 quote function and updated preflight are review-only and not deployed. Their latest CI run is pending.

## Branch-safety correction

A review-only Pons V2 quote file was briefly created on `main` due to a branch-targeting mistake, then immediately deleted in a follow-up commit. The candidate now exists only on `review/edge-admin-auth-migration-v1`. A Vercel deployment-history check for the linked project found no deployment created during that interval. No Supabase function deployment occurred.

- If the factory lifecycle scan finds NBB already graduated, the next provider path is Uniswap V4 through the registered Pons hook and the chain's V4Quoter (`0x8dc178efb8111bb0973dd9d722ebeff267c98f94`), not the old V3 pool. The actual `PoolRegistered` event/hook address must be used because hook generations can differ.

- The Pons V2 fee pipeline now also has a separate hook event fallback for `PoolRegistered`, `HookFeeCollected` and `PoolFeesSwept`, so graduated-pool hook fees and creator tax can be reconciled rather than treating the Uniswap v4 PoolKey's zero LP fee as the full cost.
