# NBD arbitrage real-money launch gate

**Status: NOT READY.** This is a technical release gate, not approval to merge, deploy, activate trading, or move funds.

Every required row below must pass with fresh, independently verifiable evidence. A passing CI run alone does not authorize production execution.

## 1. Authentication and rollback

| Gate | Current status | Evidence / remaining work |
|---|---|---|
| 29 protected-function type checks and migration tests | PASS on review branch | Latest successful CI run 51006494133; 23 contract tests passed; 29 preserved source hashes verified. |
| Invalid/missing JWT rejection | PASS | Live `auth.getUser` negative path returns 401. |
| Valid allowlisted administrator session | PENDING | Must be tested from a real authenticated session; no password or token may be shared in chat. |
| Authenticated non-allowlisted user rejection | PENDING live | Contract tests cover the case; live session test remains outstanding. |
| Protected child-call JWT forwarding | PASS in contract tests | All 15 identified protected parent→child edges use the original caller JWT. |
| Two-person recovery-admin activation | BLOCKED | Two registered users match the allowlist, but 0/2 confirmations and 0/2 active admins. Both must confirm from separate authenticated sessions. |
| Rollback rehearsal | PASS, branch-only | Run 51006033900 restored exact original source and original `verify_jwt=false`; no production rollback/deploy was run. |
| Production baseline preservation | PASS | 29/29 live deployed versions and original `verify_jwt` values still match the manifest. |

## 2. Market and inventory evidence

| Gate | Current status | Evidence / remaining work |
|---|---|---|
| NBD independent price/liquidity/volume | BLOCKED | NBD 24-hour volume below threshold; DexScreener has no exact-address pair. |
| NBB independent price/liquidity/volume | BLOCKED | Low-confidence/low-volume references; Crius and GeckoTerminal prices differ by more than 2%. |
| USDG reference | PARTIAL PASS | Liquid market reference available; USDG evidence does not validate NBD or NBB. |
| Relay NBD↔NBB routes | BLOCKED | Both configured smoke-test sizes returned `NO_SWAP_ROUTES_FOUND`. |
| Pons V3 USDG→WETH→NBB | BLOCKED | Required WETH/NBB pool is missing. |
| Full NBB inventory quote | BLOCKED | Wallet holds about 14.65m NBB; current allowance is 100,000 NBB (0.68241%). Only the allowance-sized quote was run. No approval was changed. |
| Persisted inventory snapshots | NOT PRESENT | `arbitrage.inventory_ledger_accounts` and `arbitrage.inventory_balance_snapshots` remain empty. Direct RPC balances are diagnostic evidence only. |

## 3. Fees, settlement and accounting

| Gate | Current status | Evidence / remaining work |
|---|---|---|
| Solana transaction fee receipts | PARTIAL PASS | Historical native lamport fees read from successful receipts; USD conversion uses nearest hourly SOL/USD samples, not exact tick prices. |
| Robinhood transaction fee receipts | PARTIAL PASS | Historical native ETH fees read from successful receipts; USD conversion uses nearest hourly WETH/USD samples. |
| Pons fee/tax semantics | PARTIAL | Raw `CurveBuy` events match public documentation and show 100 bps fee / 300 bps tax fields. Deployed source ABI is not independently verified; separate 0.5% transfer recipient role remains unverified. |
| Relay settlement charges | BLOCKED | No completed two-sided Relay settlement receipts to reconcile. |
| Cycle-leg fee evidence | NOT PRESENT | `arbitrage.cycle_leg_fee_evidence` has zero rows. Historical receipts are explicitly not cycle-linked and are not P&L eligible. |
| Two-sided cross-chain settlement | NOT PRESENT | `arbitrage.cross_chain_settlement_pairs` has zero rows. |
| Cycle accounting and leg linkage | NOT PRESENT | `arbitrage.cycle_accounting` and `arbitrage.cycle_leg_accounting` have zero rows. |
| USDG round-trip continuity | NOT PROVEN | Must prove Cycle 1 USDG output equals Cycle 2 USDG input in persisted accounting. |

## 4. Verified profitable round trip

**NOT PROVEN.** A complete six-leg read-only preflight must demonstrate:

1. Cycle 1: USDC→NBD (Jupiter)→NBB (Relay/internal conversion)→USDG (Pons).
2. Cycle 2: USDG→NBB (Pons)→NBD (Relay/internal conversion)→USDC (Jupiter).
3. Exact amount continuity and settlement evidence at every leg.
4. All actual provider, network, Pons, Relay, and conversion fees valued at transaction timestamps, without double-counting.
5. Positive system net with a realized 2–5% return after all costs; no platform subsidy and no relabeling of unrelated wallet activity as cycle profit.
6. Recovery-route proof and inventory coverage for the complete position.

The current evidence sets `market_evidence_ready=false`, `full_round_trip_proven=false`, and `net_profit_target_proven=false`.

## 5. Real-money launch

**NOT READY.** Do not merge, deploy, enable approvals, sign, broadcast, swap, transfer, or pay out until all technical gates above pass and a separate explicit human approval is given.

Current controls remain false: `trading_enabled`, `signing_enabled`, `broadcasting_enabled`, `approvals_enabled`, `swaps_enabled`, `transfers_enabled`, `payouts_enabled`, and `funds_moved`.

No platform subsidy, public auto-trading, or automatic real-money launch is permitted by this gate.
