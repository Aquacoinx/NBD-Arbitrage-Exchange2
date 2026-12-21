# Provider cost evidence and isolated integration test plan

## Scope and safety

This is a candidate-only review. Production `round-cycle-live-six-leg-preflight` v36 remains unchanged. No candidate deployment, production function invocation, signing, approvals, swaps, transfers, payouts, ledger writes, reservations, or funds movement are authorized by this work.

## Relay v3 cost interpretation

The current Relay `POST /quote/v3` reference documents the following response fields:

- `fees.currency` identifies the currency shared by the fee components.
- `fees.swap`, `fees.execution`, `fees.platform`, and `fees.app` expose component amounts and USD values.
- Relay's quote terms state that applicable Relay fees and costs are reflected in the quoted output. These components must be displayed for audit but must not be subtracted a second time from `currencyOut.amount`.
- `feeSponsorship.quoted` is the quote-time expected payer split; `feeSponsorship.actual` is the actual payer split when supplied. The `userPaysTotal` and `sponsoredTotal` values are payer allocation of fee components, not additional fee components to add to the quote.
- `originGas`, when present, is separately estimated origin-wallet gas. Relay's API reference says this field is omitted when the amount is zero or when the solver pays origin gas through execution fees. Therefore, an omitted field is classified as unknown between zero and solver-paid, not assumed to be zero.
- `details.timeEstimate` is a duration estimate, not an expiry timestamp. The candidate no longer labels it as quote expiry.

Candidate behavior: preserve fee currency identity, component amounts, quote-time and actual sponsorship splits, and origin-gas estimate. Do not double-deduct quote-included fees. Do not classify sponsorship as a fee in addition to its component fee. Keep origin-gas payer semantics blocked unless the quote and eventual receipt prove who pays.

Official references:
- https://docs.relay.link/references/api/get-quote-v3
- https://relay.link/terms (section 5.2–5.3)
- https://support.relay.link/articles/8715601964-price-impact-vs-slippage

## NBD↔NBB Relay evidence still outstanding

Existing diagnostic evidence verified the requested token pair and exact-input continuity in both directions, but did not establish a complete all-in cost:

1. Capture both direction quotes from the same test session, same exact input raw amounts used for Relay-vs-internal comparison, and retain request IDs and timestamps.
2. Validate origin and destination chain/token identities and the exact requested input amount.
3. Preserve `fees.currency` chain/address/decimals and all fee component raw, formatted, and USD values.
4. Preserve both `feeSponsorship.quoted` and `feeSponsorship.actual`, including component-level `userPays` and `sponsored` allocations. Missing fields remain unknown.
5. Preserve `originGas` currency, raw amount, formatted amount, and USD estimate. If omitted, record `NOT_RETURNED_ZERO_OR_SOLVER_PAID_UNKNOWN`.
6. For any later executed transaction, reconcile the origin receipt's actual network fee and the destination settlement receipt. Do not treat quote-time estimates as realized charges.
7. Check quote validity immediately before any separately authorized future execution; do not infer expiry from `timeEstimate`.

The prior stablecoin USDC↔USDG quote is not a substitute for these NBD↔NBB quotes. Its fee amounts must not be reused for the token route.

## External Jupiter and Pons fee mapping

The user's intended mapping is:

- 2% assumption: Jupiter USDC↔NBD swap legs (Cycle 1 entry and Cycle 2 return).
- 4% assumption: Pons USDG↔NBB swap legs (Cycle 1 entry and Cycle 2 return).
- Relay NBD↔NBB: fee unknown; do not assign either 2% or 4% to Relay.
- Internal NBD↔NBB inventory bridge: no blanket 2%/4% fee. Measure bridge replenishment and settlement costs separately.

The 2% and 4% are user-provided assumptions, not yet independently verified provider fee totals. Candidate cost audit must keep the provider's actual quote fee fields separate and avoid double-counting if already included in quoted output. The Pons quote path is diagnostic-only and still requires on-chain execution-cost and fee evidence.

## Internal NBD↔NBB inventory bridge evidence

The intended internal alternative is a prefunded two-sided inventory system:
- Keep NBD inventory available on Solana and NBB inventory available on Robinhood.
- Convert using fresh independent USD reference prices; NBD and NBB units are not equal or interchangeable by decimal parity.
- Check verified free source inventory and target inventory in each direction before considering capacity.
- A user-facing internal conversion draws from the output-side inventory already held on that chain. It does not require an immediate cross-chain transfer for every conversion.
- Separately reconcile the later rebalancing/replenishment needed to restore inventory balance. Costs include the actual route used (potentially Relay), network gas, slippage, settlement charges, failed/returned transfers and inventory imbalance.
- Do not hide rebalancing costs inside an invented bridge percentage. Until the replenishment route and costs are evidenced, the internal bridge remains diagnostic and ineligible.

The deployed legacy `nbd-nbb-internal-conversion-quote` v1 applies output fee assumptions of 2% to NBD and 4% to NBB. Those are incorrectly placed for the user's intended model: they belong to Jupiter USDC↔NBD and Pons USDG↔NBB legs respectively, not the NBD↔NBB bridge. The candidate now ignores those legacy fee fields when computing bridge indicative output and uses gross market-derived conversion output, while retaining hard blockers for verified two-sided inventory and bridge replenishment costs. Production v1 is not changed.

## Isolated live integration test preparation

A live candidate invocation is not yet safe or available through the connected controls. The candidate has not been deployed, and there is no confirmed isolated Supabase test project or local Edge Runtime target with the required provider secrets. Creating a Supabase development branch can incur usage charges, so this plan does not create one.

Test sequence once a no-cost isolated runtime and its own test credentials are available:

1. Run Deno type-check and all deterministic tests against the candidate source.
2. Start the candidate only in the isolated runtime, with read-only service credentials and provider quote keys scoped to diagnostics.
3. Use small fixed exact-input test amounts; capture the same input raw amounts for Relay and internal inventory-bridge comparison in each direction. Confirm both-side inventory snapshots and market-derived output amounts.
4. Assert response identity, fee currency, fee component shape, sponsorship fields, origin-gas status, quote request IDs, timestamp, and input/output continuity. Separately test Jupiter 2% and Pons 4% assumptions on their own legs; never apply them to Relay or the internal inventory bridge.
5. Assert missing sponsorship/gas evidence stays unknown and both route candidates remain ineligible unless all required cost evidence is verified.
6. Assert no transaction construction/submission, signing, approval, swap, transfer, payout, ledger write, reservation, or funds movement.
7. Save sanitized output as a test artifact; redact keys, addresses not needed for identity, and any sensitive request payload.
8. Repeat the six-leg contract regression after integration changes.

Until that test is completed, status remains `PROVIDER_COST_EVIDENCE_INCOMPLETE`; no route is selected and no profitability claim is permitted.
