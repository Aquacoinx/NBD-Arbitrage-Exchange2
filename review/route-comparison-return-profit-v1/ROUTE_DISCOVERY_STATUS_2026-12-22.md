# Read-only route discovery — 22 December 2026

Source: GitHub Actions read-only inventory/market evidence job, run `51020443564`, captured around 09:19 UTC. No transaction was signed or broadcast.

## Pons V3 pool discovery

Factory `0x1f7d7550b1b028f7571e69a784071f0205fd2efa` was queried for USDG/WETH and WETH/NBB across fee-tier units 100, 500, 3000 and 10000 (0.01%, 0.05%, 0.30% and 1.00%).

- USDG/WETH pool exists at all four checked fee tiers.
- WETH/NBB pool is absent at all four checked fee tiers.
- Therefore no USDG→WETH→NBB route exists through this factory at the checked fee tiers. The 1% route is not merely missing at its configured tier; no pair combination exists across the checked tiers.

## Relay route smoke tests

Both read-only requests returned `NO_SWAP_ROUTES_FOUND`:
- Robinhood NBB → Solana NBD, 10,000 NBB.
- Solana NBD → Robinhood NBB, 5,200 NBD.

## Independent market evidence

- NBD GeckoTerminal pool reserve: approximately $11,148.81; 24h volume: $0; no buys or sells; no exact-address DexScreener pair.
- NBB GeckoTerminal reserve: approximately $3,197.22; 24h volume: $0; no buys or sells.
- NBB Crius reference: approximately $0.0000029769, low confidence, approximately $85.97 liquidity.
- NBB GeckoTerminal reference: approximately $0.000003078165246. The references differ by more than the 2% dispute threshold.
- USDG Crius reference: $1.00 with approximately $1.116 million liquidity.

## Pons curve and inventory

- NBB held: approximately 14,653,938.6777217.
- Allowance to Pons: 100,000 NBB, approximately 0.68241% of the wallet inventory.
- The tested 100,000 NBB quote returns approximately 0.285754 USDG, about 401 bps below the NBB spot reference before other costs.
- No allowance was changed.

## Qualification

The route remains blocked. Market evidence fails the configured volume/confidence gates; Relay has no route at the tested sizes; Pons V3 has no WETH/NBB pool at the checked fee tiers; Pons curve output is below spot before other costs and does not cover full inventory.

The internal central-wallet conversion remains an indicative reference calculation only. Its 2%/4% fee assumptions are unverified, and the realized-P&L audit does not yet accept internal conversion settlement evidence. It cannot be counted as a completed route or profit.

No production deployment, approval, swap, transfer, signing, broadcasting or fund movement occurred.

## Supabase persistence check

- `route_token_usd_valuations`: 44 rows, 0 current, 0 current verified; newest stored observation is 17 December 2026 13:51:03 UTC.
- `inventory_ledger_accounts`: 0 rows.
- `inventory_balance_snapshots`: 0 rows.
- `inventory_ledger_journal`: 0 rows.
- `round_trip_accounting`, `cycle_leg_accounting`, and `cross_chain_bridge_evidence`: 0 rows.

The CI market/receipt run is fresh diagnostic evidence only; it did not persist new market valuations or settlement records. The candidate market collector has not been deployed or invoked against production.

## Pons V2 token-specific curve identity

The read-only Pons V2 token-curve resolver successfully verified the NBB curve from the Robinhood Chain factory launch receipt:

- NBB token: `0xfc786a3d29753aea901020c628e57354a1361690`
- Verified curve: `0x5a2e89e8b759468c5e87cfb043fe42668fcd277b`
- Pair token: USDG
- Factory launch transaction: `0x5f955585a4a04eed8782560eff61d89bf3aeeccd0c50b2e5113df716e5d2c75d`
- Decoded event: `TokenLaunched`; token and curve fields matched by name from the official factory ABI and receipt.

This confirms the configured curve address is the NBB curve. It does **not** verify fee recipient attribution: the resolver explicitly returned `fee_verification=NOT_PERFORMED` and `profitability_eligible=false`.

The 100,000 NBB quote returned approximately 0.285754 USDG; the full NBB inventory remains unquoted because current allowance covers only 100,000 NBB (0.68241%). The indicative output was approximately 401 bps below the NBB spot reference before other costs. No allowance was changed.

The inventory-ledger initializer also requires each finalized inventory observation to be no older than 10 minutes. The persisted inventory rows were last observed on 21 December at 15:26 UTC, so they are stale for ledger initialization. The fresh CI wallet reads were diagnostic only and were not persisted. The inventory refresh requires the live administrator runtime path, which remains unverified.

## Correct Pons V2 route stage

The NBB token is a Pons V2 launch, not a Pons V1 Uniswap V3 token. Pons V2 uses its per-token bonding curve until graduation; after graduation it uses a Uniswap V4 pool with the Pons V2 meme hook. Therefore the absence of a WETH/NBB Uniswap V3 pool is not a valid blocker for this token's current route.

The NBB launch receipt reports a USDG graduation threshold of `7,225,722,000` raw units = `7,225.722 USDG`. The live curve quote reserve is approximately `42.984018 USDG`, well below that threshold. That reserve comparison alone does **not** prove the curve is active: Pons V2 graduation is two-phase (`LaunchSwept`, then `PoolGraduated`), with a non-tradeable interval between them. The review code now scans the factory's full lifecycle history from the token's launch block and only quotes the curve when no sweep/graduation/rescue event exists and the history query succeeds. The correct pre-graduation Pons route is its own curve in both directions:
- USDG→NBB via `buy(uint256,uint256,address)`, selector `0x59a87bc1`.
- NBB→USDG via `sell(uint256,uint256,address)`, selector `0xd04c6983`.

The review workflow has been updated to simulate both calls with `eth_call` and `eth_estimateGas`, bounded by the central wallet's verified balances and existing allowances. No approval is requested. The new buy-side simulation result is pending CI; the existing sell-side quote remains limited to the current 100,000 NBB allowance.

Pons V2 curve quote outputs already reflect the contract's buy/sell fee and tax logic. Do not deduct the curve's fee/tax rates a second time from the returned net quote. Receipt event amounts and recipient transfers still require independent reconciliation before realized P&L.

The read-only quote candidate and the CI evidence workflow now use the factory lifecycle events rather than inferring the phase from reserve balance. If the token is already swept or graduated, the curve quote is blocked; a graduated token requires its Pons V2 Uniswap v4 hook pool, while a swept-but-not-yet-pooled token has no confirmed trade venue.

If factory history proves NBB has graduated, the next route is not Uniswap V3. It is the Pons V2 Uniswap v4 pool: identify the token's `PoolRegistered` event on the actual Pons hook, read the pool key/poolId and hook address, then quote through Robinhood Chain's Uniswap V4 Quoter (`0x8dc178efb8111bb0973dd9d722ebeff267c98f94`). Do not hardcode a single hook version: Pons has more than one hook generation, and the actual pool registration is authoritative. The V4 quote must include hook fees; do not add them again as a second fee line.

The Pons V2 fee-verification candidate now has separate event-only ABI fallbacks for the token curve and graduated-pool hook. The hook fallback covers `PoolRegistered`, `HookFeeCollected` and `PoolFeesSwept`; actual graduated-pool fees and creator tax are emitted by the hook, not represented by the zero Uniswap v4 PoolKey LP fee. This is necessary to avoid understating costs if NBB has graduated.
