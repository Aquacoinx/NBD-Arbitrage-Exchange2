# Route comparison and return-cycle profit policy

Status: candidate implementation only. No production Edge Function or trading path is changed.

## Required route alternatives

For both NBD -> NBB and NBB -> NBD, evaluate:

1. Relay exact-input quote pair. Accept only a final destination amount with exact chain/token identity and continuous input/output amounts. Relay swap, execution, platform and app fees are already reflected in the final quoted output when Relay identifies them as included; never subtract them a second time. Add separately payable origin gas exactly once, only when the gas currency and USD valuation are verified. Unknown sponsorship or gas semantics block an all-in comparison.
2. Internal central-wallet conversion. This is an inventory-backed internal allocation, not an assumed 1:1 token swap. Calculate gross output from two independently verified USD reference prices, then apply only independently verified transfer/tax/settlement charges. The historical 2% NBD and 4% NBB assumptions are prohibited as fee inputs. If actual charges are unknown, show gross indicative output but mark the route ineligible.

The route selector must compare same-size, same-direction, same-time observations. It must not automatically switch routes or execute.

## Return-cycle participant reward

The participant's 2–5% return is an additional NBD amount on the NBB -> NBD return leg:

- principal NBD = verified conversion output before participant reward;
- reward NBD = principal NBD * target_bps / 10,000, where target_bps is 200..500;
- participant NBD payout amount = principal NBD + reward NBD.

The reward is not a platform subsidy. It may be marked funded only when the six-leg round trip has verified positive realized net proceeds, the proceeds are independently evidenced, and their USD value covers the reward at a fresh independently verified NBD/USD price. The system must remain positive after reserving the reward and all verified costs. No projected quote surplus, token-count parity, unverified fees, or central-wallet inventory may be relabelled as profit.

## Hard safety gates

Read-only candidate. No signing, approvals, swaps, transfers, payouts, reservations, ledger writes, or execution. Preserve all controls false. Unknown or stale data yields BLOCKED/INDETERMINATE, never a zero-cost assumption.


## Six-leg preflight integration candidate (source v36 snapshot)

Candidate source: `round-cycle-live-six-leg-preflight/index.ts`, copied from deployed v36 SHA `46fc9bacefa53b3e20183d20ad434769f926f235fa068b4d7d7aea470849c5a3`.

- The six-leg candidate requests the internal conversion engine in both directions using the exact raw input amount of the corresponding Relay leg. It exposes both quotes side by side and verifies same-input continuity per direction.
- The internal quote service is still v1 and explicitly models 2% NBD / 4% NBB output fees. Those are assumptions, not verified actual charges. The candidate therefore marks the internal route ineligible.
- Relay quotes in deployed v36 still use `/quote/v2`; fee inclusion, sponsorship semantics and separately payable origin gas are not independently verified. The candidate therefore marks Relay ineligible too.
- No route is selected until both directions have fresh independent USD values, exact asset identities, verified actual charges, verified gas/settlement costs and compatible quote validity.
- The candidate reads `arbitrage.round_trip_accounting` and `arbitrage.settlement_reconciliation`. Reward remains blocked unless settled round-trip PnL is positive and all settlement receipts are reconciled.
- The current database read returned zero rows in both accounting and settlement tables. Therefore no reward amount can be calculated or funded from realized profit.
- Existing v36's 2% / 4% fee assumption labels remain a compatibility concern in the old cost-audit response; they are not used as verified charges or deducted as a fee.
- This is a candidate-only source copy. It does not replace or deploy the active function.

### Test status
A Deno integration contract test file was added. Deno is not installed in the current execution environment, so no Deno or six-leg runtime regression test is claimed as passed. GitHub Actions results must be inspected before considering the candidate validated.
