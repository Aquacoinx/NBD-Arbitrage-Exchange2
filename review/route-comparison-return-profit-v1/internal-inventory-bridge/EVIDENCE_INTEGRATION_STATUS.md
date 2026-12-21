# Internal inventory bridge evidence integration status

## Candidate-only integration

The evaluator now has two pure adapters:

- `evidence-adapter.ts` maps existing persisted `arbitrage.inventory` and `arbitrage.route_token_usd_valuations` rows into the bridge's strict evidence types.
- `live-evaluator-adapter.ts` maps the response contract of the existing GET-only `nbd-independent-inventory-evaluator` function. It does not invoke that function.

The deployed read-only evaluator source checks wallet balances on Solana and Robinhood, records chain slot/block references, and obtains Jupiter/DexScreener NBD price corroboration plus Crius NBB price data. It returns diagnostics only and has no database-write, signing, or broadcast path. It does construct unsigned quote transactions and simulate them for quote diagnostics, so invoking it would still make external provider/RPC requests.

## Fail-closed reservation rule

The deployed live evaluator response reports total token balances, not current reserved inventory. Therefore the live adapter requires a separate, fresh, independently verified reservation snapshot. It never assumes reserved inventory is zero. If reservation evidence is absent or stale, both chain balances are ineligible as free inventory.

## Persisted snapshot inspected (read-only SELECT)

The inspected `arbitrage.inventory` rows were observed at approximately 2026-12-21 15:26 UTC:

- Solana NBD: 11,649,668.209510 NBD, 6 decimals, verified wallet balance.
- Robinhood NBB: 14,653,938.677721725644136793 NBB, 18 decimals, verified wallet balance.
- Both stored reserved amounts were zero, but these wallet observations are older than the bridge's 60-second freshness limit.

The price records in `arbitrage.route_token_usd_valuations` were observed on 2026-12-17 and had expired. They were marked `received`, not `verified`, and their evidence explicitly marked `source_independent=false`.

- NBD references: GeckoTerminal liquidity about $10,509.85 but 24-hour volume about $6.13; DexScreener liquidity $0 and 24-hour volume about $6.22. Both fail the configured minimum $1,000 liquidity / $100 24-hour volume corroboration gate.
- NBB reference: GeckoTerminal liquidity about $3,212.03 but zero 24-hour volume and no recent trades. It also fails the activity gate.

The NBD inventory valuation previously stored in `arbitrage.inventory` had an expiry of 2026-12-17, so it is not accepted as current price evidence.

## Actual-snapshot test result contract

The candidate tests use the above persisted values as fixed fixtures and run both directions:

- NBD → NBB: blocked for stale wallet evidence, missing independently verified fresh NBD/NBB USD prices, and missing verified replenishment/network/settlement costs.
- NBB → NBD: blocked for the same evidence failures in the reverse direction.

No token conversion amount or net value is emitted when price evidence is invalid. The bridge requires separate verified evidence for network gas, replenishment route, slippage, and settlement costs. Relay remains a comparison-only route.

## Invocation boundary

The connected Supabase tools available in this workspace can inspect Edge Function source and read database rows, but do not expose an Edge Function invocation action. No production function was invoked, no live provider request was made, and no production function was modified. The adapters and tests remain on the isolated GitHub review branch.
