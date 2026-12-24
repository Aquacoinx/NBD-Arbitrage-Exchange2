export function tokenAddressMatches(actual: string, expected: string, network: string): boolean {
  if (network === "solana") return actual === expected;
  return actual.toLowerCase() === expected.toLowerCase();
}
export function providerTokenIdMatches(id: string, address: string, network: string): boolean {
  let clean = id;
  for (const prefix of [network + "_", network + "-"]) {
    if (clean.startsWith(prefix)) { clean = clean.slice(prefix.length); break; }
  }
  if (network === "solana") return clean === address;
  const normalized = clean.toLowerCase(), expected = address.toLowerCase();
  return normalized === expected || normalized.endsWith("_" + expected) || normalized.endsWith("-" + expected);
}
