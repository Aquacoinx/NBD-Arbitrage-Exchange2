# Isolated NBD ↔ NBB testnet fixtures

These fixtures are deliberately separate from production. They use:
- Robinhood Chain Testnet (chain ID 46630) with throwaway ERC-20 assets and a clearly labelled mock Pons-style route adapter.
- Solana Devnet with a newly created six-decimal SPL test mint. This is **not** the production NBD mint.

No production wallet, token address, Supabase service key, Relay key, or mainnet RPC is used. Do not commit keypairs or private keys.

## Robinhood Chain Testnet

- RPC: `https://rpc.testnet.chain.robinhood.com`
- Chain ID: `46630` (`0xb626`)
- Explorer: `https://explorer.testnet.chain.robinhood.com/`

Deploy `contracts/MockERC20.sol` twice (test NBB and test USDG), then deploy `contracts/MockPonsRoute.sol` with those token addresses and a test fee recipient. Fund the mock route with test USDG and test NBB inventory. The adapter only models the receipt shape and configurable fee split; it is **not** the production Pons ABI, fee schedule, curve, or execution contract.

Use a throwaway testnet wallet funded only with test ETH. Before any deployment script is run, independently confirm `eth_chainId == 0xb626`. Never point these scripts at chain ID 4663.

## Solana Devnet

- RPC: `https://api.devnet.solana.com`
- Create a disposable SPL mint with 6 decimals, create source and destination token accounts, mint test units, then transfer a test amount.
- Capture the transaction signature and inspect `getTransaction` at `finalized` commitment. The receipt fixture tests owner-level pre/post token balances, including multiple token accounts for the same mint.

The Devnet mint is not the production NBD mint and must never be treated as interchangeable with it.

## Checks

Run offline parser fixtures with the normal GitHub Actions regression suite. Run read-only network checks manually with the `workflow_dispatch` action; it runs `node testnet/network-smoke.mjs` on Node 20 and checks Robinhood testnet chain ID and Solana Devnet health only. It does not sign, deploy, mint, transfer, or write to Supabase.

The smoke script is a standalone Node.js ES module and is intentionally not a TypeScript file included in the Next.js application type-check.

Official network references:
- Robinhood Chain: https://docs.robinhood.com/chain/connecting/
- Solana clusters: https://solana.com/developers/docs/references/clusters
- Solana token quickstart: https://solana.com/developers/docs/tokens/quickstart
