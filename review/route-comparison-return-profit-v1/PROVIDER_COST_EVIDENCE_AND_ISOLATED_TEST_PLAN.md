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

## Verified production inventory response contract (read-only source inspection)

The deployed nbd-nbb-internal-conversion-quote v1 source was inspected without invoking or modifying it. Its inventory query selects chain, token_symbol, token_address, available_amount, reserved_amount, verification_status, observed_at, wallet_address and token_decimals. NBD is selected only for chain=solana and the NBD mint; NBB only for chain=robinhood and a case-insensitive NBB token-address match.

- free = max(0, available_amount - reserved_amount).
- Snapshot verification requires verification_status=verified and 0 <= age_seconds <= 60.
- The service also requires two fresh independent price sources per token, liquidity >= $1,000, 24h volume >= $100 and cross-source spread <= 5%.

This confirms the candidate's verified/free inventory interpretation matches the deployed response logic. It does not prove current balances are fresh or sufficient; that requires a live read-only invocation and on-chain reconciliation. Production v1 remains unchanged.

## Bridge inventory ledger and replenishment process (design only; no migration)

### Position model

Maintain a separate position for each (chain_id, token_address, wallet_address):
- onchain_total_raw and decimals from an independently checked chain balance.
- reserved_raw for accepted but unsettled customer conversions.
- in_flight_out_raw for confirmed source debits awaiting destination settlement/reconciliation.
- safety_buffer_raw for minimum operational inventory that cannot be promised.
- free_raw = max(0, onchain_total_raw - reserved_raw - in_flight_out_raw - safety_buffer_raw).
- Snapshot provenance: chain, wallet, token, block/slot, observation time, RPC/source, verification status and reconciliation hash.

Store raw integer quantities as decimal strings or integer numeric values; never use floating-point token quantities for reservations or ledger balances. Convert to human units only for display and pricing.

### Conversion reservation and settlement

1. Obtain fresh independent NBD/USD and NBB/USD prices and calculate the market-derived output. Do not use a fixed NBD:NBB unit ratio.
2. Check both sides: source-side input capacity and destination-side output capacity, after existing reservations, in-flight amounts and safety buffers.
3. Create one idempotent conversion intent with exact input/output raw amounts, both inventory snapshot IDs, price observation IDs, quote timestamp, expiry and a unique idempotency key.
4. In one serializable database transaction, reserve both input-side and output-side amounts. Enforce non-negative free inventory and uniqueness of the intent/idempotency key. If either side fails, reserve neither.
5. Verify the actual inbound receipt on its originating chain before treating input inventory as received. Verify the outbound receipt on the destination chain before marking output settled. Persist transaction hashes, block/slot, token identities, raw amounts and receipt-verification evidence.
6. Post balanced, append-only per-token journal entries linked to the same intent and both receipts. A database transaction must not claim that a cross-chain transfer itself is atomic; use explicit states: PENDING_SOURCE, SOURCE_CONFIRMED, DESTINATION_PENDING, SETTLED, REFUND_PENDING, REFUNDED and EXCEPTION.
7. Release reservations only on verified settlement, verified refund, or audited cancellation proving no funds moved. Reconcile journal balances against on-chain snapshots after every terminal state.
8. If a transfer fails, times out or returns, keep amounts in an exception/in-flight bucket until the refund receipt is independently verified. Never make the same inventory available twice.

### Replenishment and rebalancing

- Track NBD and NBB target bands independently by chain. Derive targets from observed demand, settlement latency and a safety reserve—not a fixed token-unit ratio.
- Trigger a replenishment recommendation when forecast free inventory falls below its minimum band or the two-sided inventory value imbalance exceeds its approved tolerance.
- Aggregate demand before replenishing where safe, to avoid repeated small bridge fees. Each proposed rebalance records source/destination chain, token, exact raw amount, expected destination amount, expected delay and the inventory deficit it addresses.
- Compare candidate replenishment routes (Relay or another verified route) using same-size exact-input quotes, fresh independent USD valuations, all provider fee components, separately payable origin gas, actual payer/sponsorship split, expected settlement time and failure/refund risk.
- Reconcile quote-included Relay fees only once. Add separately payable origin gas only when payer and USD cost are verified. Reconcile quote estimates to actual origin and destination receipts after any separately approved future execution.
- Book replenishment cost to the inventory imbalance/rebalance event, not as a hidden conversion percentage. Attribute costs across conversions using a documented deterministic allocation method (for example, pro-rata USD notional of the inventory deficit replenished); preserve original event and allocation rows.
- Do not replenish automatically. Generate a read-only proposal; any future movement requires its own explicit authorization and execution controls.

### Eligibility gates

The internal bridge stays ineligible until both chain-side balances are independently reconciled and fresh; free inventory covers both source debit and destination delivery after reservations, in-flight amounts and buffers; reservation/receipt reconciliation is implemented and tested for concurrency, idempotency and failure recovery; replenishment route and all-in costs are evidenced from actual quotes and receipts; and cost allocation is auditable while system net remains positive.

## Relay quote evidence: verified vs. still missing

The official v3 reference confirms POST https://api.relay.link/quote/v3 requires an API key or API session bearer token on every request. The documentation exposes requestId; fees.swap/execution/platform/app/sponsored with amount and USD fields; fee currency identity; details.currencyIn/currencyOut; originGas; and feeSponsorship.quoted/actual with component-level total/sponsored/userPays amounts. originGas is explicitly omitted when zero or when the solver pays origin gas through execution fees. details.timeEstimate is not the quote TTL; the API has a separate ttl request parameter.

No fresh NBD↔NBB v3 quote response was obtained in this step: connected tools provide repository/database access but no Relay-authenticated quote invocation, and no Relay API key/token was supplied through an authorized isolated test runtime. Therefore no current numeric Relay fee is claimed. Earlier exact-input quote amounts are historical diagnostics only, not today's fee evidence. Do not paste API keys into chat; the next live probe must run server-side in an isolated no-cost test environment using the project's existing secret store, if it contains a valid Relay credential. Capture both directions with matched exact input amounts and retain sanitized response evidence. No transaction steps may be submitted.


## Existing production Relay quote probes discovered

A read-only inventory of deployed Edge Functions found two purpose-built quote-only probes:
- nbd-relay-reverse-quote-check v3: one direction, fixed 5,200 NBD exact input (5,200,000,000 raw), NBD on Solana to NBB on Robinhood.
- nbd-relay-crosschain-quote-check v14: reverse direction, fixed 10,000 NBB exact input (10,000,000,000,000,000,000,000 raw), NBB on Robinhood to NBD on Solana.

Both source files read RELAY_API_KEY from the Supabase secret store and call Relay v3. Their code requests only a quote, does not request transaction payloads, and returns fee detail only partially (request ID, status, output amount and error; it does not preserve the full current fee/sponsorship/originGas breakdown). The fixed test sizes differ, so their outputs cannot be compared as a matched-size route pair.

A third function, nbd-relay-sequential-cycle-evaluator v5, does capture a partial Relay fee breakdown but, on successful cross-chain quotes, writes a quote snapshot through store_relay_quote_snapshot using the service role. It is not a strictly read-only diagnostic and must not be invoked for this task without a separate review/approval of that database write.

The available connected Supabase controls in this session allow listing and reading function source, but do not expose a safe Edge Function invocation action. No live quote was invoked. The two quote-only functions are the best existing starting point, but their fixed amounts and incomplete fee evidence mean the actual all-in Relay cost remains unestablished. The next implementation should be a dedicated quote-only diagnostic that accepts controlled exact input amounts, calls both directions, captures the complete sanitized v3 response fields (including fee currency, all fee components, quoted/actual sponsorship, originGas, requestId, TTL/quote timing, input/output identities), and performs no database writes or transaction construction. It should be run only in an isolated test environment with the existing secret available; do not expose or copy the secret.


## Dedicated matched-direction Relay probe implementation

Added candidate function source at relay-matched-direction-cost-probe/index.ts. It accepts two caller-supplied positive raw exact-input amounts:
- nbd_amount_raw for Solana NBD → Robinhood NBB.
- nbb_amount_raw for Robinhood NBB → Solana NBD.

The caller must select amounts representing the same independently verified USD notional using fresh independent NBD/USD and NBB/USD references. The probe deliberately does not assume equal token units or calculate a false parity. Both Relay v3 exact-input requests are issued concurrently and independently.

The sanitized result captures request ID, HTTP status, input/output chain and token identities, raw input/output amounts, quote time/TTL if Relay supplies it, fee currency, swap/execution/platform/app/sponsored components, quoted and actual fee components, quoted and actual sponsorship allocations, origin gas and its currency/payer when supplied, rate and price impact. It does not return Relay steps or transaction payloads and contains no Supabase/database credential access or database write path. It never claims net profitability.

Added a Deno contract test and extended the existing CI workflow to type-check the new probe and run its contract test. The workflow result has not yet been observed; no passing status is claimed. The probe has not been deployed or invoked, and no Relay credential was exposed. Next verify the candidate CI run, then only run this probe in a genuinely isolated no-cost environment with the existing Relay secret available. Production quote probes are not to be modified or invoked for this candidate test.
