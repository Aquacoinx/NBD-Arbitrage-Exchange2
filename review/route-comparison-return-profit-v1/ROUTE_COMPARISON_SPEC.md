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


## Six-leg preflight integration candidate

Candidate source: `round-cycle-live-six-leg-preflight/index.ts`, copied from deployed v36 SHA `46fc9bacefa53b3e20183d20ad434769f926f235fa068b4d7d7aea470849c5a3`.

- The candidate now calls Relay `/quote/v3` for the NBD→NBB and NBB→NBD directions and checks exact destination chain/token identity.
- It calls the existing internal quote function in both directions using the exact same raw input amount as the corresponding Relay quote (6-decimal NBD and 18-decimal NBB conversion handled explicitly).
- The candidate exposes both route alternatives side by side. Relay remains ineligible until fee inclusion, sponsorship and separately payable origin gas are independently verified. Internal remains ineligible because v1 still reports assumed 2%/4% output fees rather than verified actual charges. No route is selected.
- The reward calculation uses the NBB→NBD quote output as NBD principal, computes the additional 2–5% reward in raw NBD units, and reports principal plus reward separately. Funding requires a matching settled `round_trip_accounting.round_trip_key`, positive realized PnL, a fresh independent NBD/USD reference, and reconciled settlement receipts attached to both recorded cycle IDs. It does not use unrelated profitable records.
- The current database read returned zero rows in both accounting and settlement tables. The generated preflight key therefore has no matching realized accounting record and reward funding remains blocked.
- The source remains a candidate-only copy; deployed v36 is unchanged and no production function was replaced or deployed.

### Test status
A Deno contract test file now covers exact-size route comparison, Relay destination identity, fail-closed route eligibility, round-trip-scoped settlement evidence, raw-unit reward calculation and disabled execution controls. Deno is not installed in the current execution environment, so these tests and the six-leg runtime regression suite have **not** been run. The latest commit has no associated GitHub Actions workflow run. No tests are claimed as passed.
