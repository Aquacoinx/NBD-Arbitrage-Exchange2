# Solana Devnet token fixture

This fixture creates a disposable six-decimal SPL token for testing the NBD-side receipt parser. It is not the production NBD mint.

1. Install Solana CLI and SPL Token CLI using the official Solana instructions.
2. Create/use a throwaway keypair. Keep it outside the repository.
3. Set the CLI cluster to Devnet: `solana config set --url https://api.devnet.solana.com`.
4. Verify the configured cluster before requesting test SOL.
5. Create a mint with six decimals: `spl-token create-token --decimals 6`.
6. Create the source and destination token accounts for that mint.
7. Mint a small test amount to the source account and transfer a portion to the destination.
8. Save the resulting signature in your local notes (never commit secrets); query `getTransaction` with `commitment: finalized`.

The committed automated fixtures are synthetic JSON-RPC-shaped token-balance snapshots. They cover multiple token accounts for one owner, outgoing NBD, incoming NBD, non-fee-payer accounts, and malformed amounts.
