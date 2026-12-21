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

- Relay v3 exact-input quotes are requested for NBD→NBB and NBB→NBD. Raw output amounts are validated as decimal integers and destination chain/token identity is checked against the requested asset.
- The internal central-wallet quote service is called in both directions with the exact same raw input amounts as the corresponding Relay quotes (6-decimal NBD and 18-decimal NBB input formatting).
- The market quality gate remains fail-closed for eligibility, but the candidate continues collecting provider quotes as read-only diagnostics when market evidence is insufficient. It returns `BLOCKED_MARKET_ACTIVITY_DIAGNOSTIC_QUOTES_COLLECTED`; no route is selected and profitability remains unverified.
- Relay remains ineligible until fee inclusion, sponsorship and separately payable origin gas are independently verified. Internal remains ineligible because v1 still reports assumed 2%/4% output fees rather than verified actual charges. The candidate explicitly does not deduct those assumptions as verified charges.
- Platform subsidy sizing is disabled in this candidate. The return-leg Jupiter quote uses only the NBD amount returned by the NBB→NBD leg; no central-wallet top-up is added.
- The participant's 2–5% return is computed as additional NBD on the NBB→NBD return leg, separately from principal. Funding requires a matching settled `round_trip_accounting.round_trip_key`, positive realized PnL, a fresh independent NBD/USD reference, and reconciled settlement receipts attached to both recorded cycle IDs. The system must remain positive after the reward. No reward is issued.
- The reward lookup is scoped to the generated round-trip key. The current database has zero round-trip accounting records and zero settlement reconciliation records, so reward funding remains blocked.
- The original GET-only contract and v36 response fields are retained; candidate response fields are additive. All trading, signing, broadcasting, approvals, swaps, transfers, payouts, ledger writes and funds movement remain disabled.
- The candidate market-reference collector is a no-op because the existing collector writes observations. The candidate only reads the latest stored market-reference snapshot.

### Test and compatibility status
The GitHub Actions run for candidate commit `0e816df5bd10d138452acc882f40af0186cc3974` completed successfully:

- Deno type-check of the complete six-leg candidate: passed.
- Deno route policy tests: passed.
- Six-leg integration contract tests: passed.
- Total: **11 passed, 0 failed**.

These are static/contract and type-check tests. They do not constitute a live provider end-to-end run of the candidate function. No live candidate function was deployed or invoked. Production v36 remains active and unchanged.
