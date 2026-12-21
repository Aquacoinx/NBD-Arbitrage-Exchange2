// Canonical chain-specific mint identities shared by the isolated inventory-evaluator candidate.
export const SOLANA_MINTS = Object.freeze({
  NBD: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
});

export function assertSolanaMintConfiguration(): void {
  if (String(SOLANA_MINTS.NBD) === String(SOLANA_MINTS.USDC)) {
    throw new Error("Solana NBD and USDC mint identities must be distinct");
  }
  if (SOLANA_MINTS.USDC !== "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v") {
    throw new Error("Solana USDC mint configuration mismatch");
  }
}
