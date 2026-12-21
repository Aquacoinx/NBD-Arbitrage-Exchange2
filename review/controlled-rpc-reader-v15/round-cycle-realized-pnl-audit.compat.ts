export const sameChainHash = (chain: string, a: unknown, b: unknown): boolean =>
  typeof a === "string" && typeof b === "string" &&
  (chain.toLowerCase() === "solana" ? a === b : a.toLowerCase() === b.toLowerCase());

const finite = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const roundTripBoundaryAmountsMatch = (
  startUsdc: unknown, endUsdc: unknown, cycle1StartAmount: unknown, cycle2EndAmount: unknown
): boolean => {
  const start = finite(startUsdc), end = finite(endUsdc);
  const cycleStart = finite(cycle1StartAmount), cycleEnd = finite(cycle2EndAmount);
  return start !== null && end !== null && cycleStart !== null && cycleEnd !== null &&
    start === cycleStart && end === cycleEnd;
};
