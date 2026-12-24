export interface SolanaTokenBalance {
  owner?: string;
  mint?: string;
  uiTokenAmount?: { amount?: string; decimals?: number };
}

function aggregateByMint(rows: SolanaTokenBalance[], owner: string) {
  const amounts = new Map<string, bigint>();
  const decimals = new Map<string, number>();
  for (const row of rows ?? []) {
    if (row.owner !== owner || !row.mint) continue;
    const raw = String(row.uiTokenAmount?.amount ?? "0");
    const precision = Number(row.uiTokenAmount?.decimals ?? 0);
    if (!/^\d+$/.test(raw) || !Number.isInteger(precision) || precision < 0 || precision > 18) {
      throw new Error("INVALID_SOLANA_TOKEN_BALANCE");
    }
    const mint = String(row.mint);
    const priorPrecision = decimals.get(mint);
    if (priorPrecision !== undefined && priorPrecision !== precision) {
      throw new Error("INCONSISTENT_MINT_DECIMALS_IN_RECEIPT");
    }
    amounts.set(mint, (amounts.get(mint) ?? 0n) + BigInt(raw));
    decimals.set(mint, precision);
  }
  return { amounts, decimals };
}

/** Aggregates all of the fee payer's token accounts by mint before calculating deltas. */
export function ownerMintBalanceDeltas(
  preTokenBalances: SolanaTokenBalance[],
  postTokenBalances: SolanaTokenBalance[],
  owner: string,
) {
  const before = aggregateByMint(preTokenBalances ?? [], owner);
  const after = aggregateByMint(postTokenBalances ?? [], owner);
  const deltaByMint = new Map<string, bigint>();
  const decimalsByMint = new Map<string, number>();
  for (const mint of new Set([...before.amounts.keys(), ...after.amounts.keys()])) {
    const precision = after.decimals.get(mint) ?? before.decimals.get(mint) ?? 0;
    if (before.decimals.has(mint) && after.decimals.has(mint) && before.decimals.get(mint) !== after.decimals.get(mint)) {
      throw new Error("INCONSISTENT_MINT_DECIMALS_ACROSS_RECEIPT");
    }
    deltaByMint.set(mint, (after.amounts.get(mint) ?? 0n) - (before.amounts.get(mint) ?? 0n));
    decimalsByMint.set(mint, precision);
  }
  return { deltaByMint, decimalsByMint };
}
