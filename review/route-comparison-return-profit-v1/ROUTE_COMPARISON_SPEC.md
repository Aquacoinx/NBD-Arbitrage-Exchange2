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
