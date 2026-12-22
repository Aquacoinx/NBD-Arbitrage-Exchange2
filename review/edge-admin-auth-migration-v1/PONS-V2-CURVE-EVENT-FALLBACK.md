# Pons V2 curve event fallback

The NBB curve address is verified from the Pons V2 factory launch receipt, but the public Blockscout contract-ABI endpoint returned HTTP 403 for that curve. A verified full curve ABI and storage layout therefore remain unavailable from that endpoint.

The Pons fee-verification pipeline candidate now falls back to documented event signatures for:

- `CurveBuy`
- `CurveSell`
- `SnipeTaxCharged`
- `SnipeTaxExempted`
- `FeesSwept`
- `CurveBuyRefunded`
- `CurveCompleted`
- `BuybackLocked`
- `Initialized`

The event-only fallback enables raw receipt-log decoding and event topic checks. It is explicitly marked `documented_event_signature_fallback`, keeps `verified=false`, and does not supply storage layout. It cannot independently prove fee-recipient role storage, recipient ownership, or full fee attribution. The pipeline must continue to report fee attribution as unverified until receipt transfers and recipient roles are reconciled against authoritative evidence.

This fallback is based on the documented Pons V2 event signatures and topic hashes. It is not a substitute for a verified full contract ABI.

## Event field semantics

The documented Pons V2 schema describes `CurveBuy.fee` as base fee plus any launch-window snipe tax, `CurveSell.fee` as base fee, and `tax` as creator tax paid in full. These are event amounts, not fee-rate fields. The workflow therefore preserves `fee` and `tax` as raw quote-asset amounts and does not relabel them as bps or fee-tier units. `SnipeTaxCharged` is a component event and must not be added a second time to the `CurveBuy.fee` total. Recipient transfers still require independent reconciliation.

## Graduated Uniswap v4 hook event fallback

The Pons V2 fee pipeline also carries a separate event-only hook ABI fallback for `PoolRegistered`, `HookFeeCollected` and `PoolFeesSwept`. The documented hook is `0xe5e702641ea86f4ae6cc3cdaed2b886f976be044`. `HookFeeCollected` is the source for actual hook fee and creator-tax amounts on graduated pools; the Uniswap v4 PoolKey LP fee is zero and must not be mistaken for the total trading cost. The hook fallback remains unverified ABI metadata and does not establish storage layout or recipient role on its own.

Hook event signatures and topic0 values:
- `PoolRegistered(bytes32,address,address,address)`: `0x01bf263a1db1652580721573296e1a1fa70b3d4c87f61d02a69c4e1109d2d573`
- `HookFeeCollected(bytes32,address,uint256,uint256)`: `0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d`
- `PoolFeesSwept(bytes32,uint256,uint256,uint256,uint256)`: `0x2f3c43579b9064b6f28edcf41608f3815792d274a56afe024359703cb4ea9b30`

The topic hashes are checked against their event signatures in the Deno contract tests. Hook fee and tax values are amounts, not rates. The PoolKey's LP fee is zero for Pons V2 graduated pools, so `HookFeeCollected` must be included in realized cost reconciliation.
