export const NBD_NBB_ROUTE = {
  forward: {
    stage: "forward",
    direction: "NBD_TO_NBB",
    originChainId: 792703809,
    destinationChainId: 4663,
    inputAsset: "NBD",
    outputAsset: "NBB",
    inputToken: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",
    outputToken: "0xfc786a3d29753aea901020c628e57354a1361690",
    inputDecimals: 6,
    outputDecimals: 18,
    sender: "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",
    recipient: "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa",
  },
  return: {
    stage: "return",
    direction: "NBB_TO_NBD",
    originChainId: 4663,
    destinationChainId: 792703809,
    inputAsset: "NBB",
    outputAsset: "NBD",
    inputToken: "0xfc786a3d29753aea901020c628e57354a1361690",
    outputToken: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",
    inputDecimals: 18,
    outputDecimals: 6,
    sender: "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa",
    recipient: "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",
  },
} as const;

export type RouteStage = keyof typeof NBD_NBB_ROUTE;
export const routeLeg = (stage: RouteStage) => NBD_NBB_ROUTE[stage];

export function toRawAmount(value: string, decimals: number): string {
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error("INVALID_DECIMAL_AMOUNT");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error("AMOUNT_EXCEEDS_TOKEN_DECIMALS");
  return (BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

export function fromRawAmount(value: string, decimals: number): string {
  if (!/^\d+$/.test(value)) throw new Error("INVALID_RAW_AMOUNT");
  const n = BigInt(value), base = 10n ** BigInt(decimals);
  const whole = n / base;
  const fraction = (n % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return whole.toString() + (fraction ? "." + fraction : "");
}

export function withinToleranceBps(actual: bigint, expected: bigint, toleranceBps = 50): boolean {
  if (expected <= 0n || toleranceBps < 0) return false;
  const difference = actual > expected ? actual - expected : expected - actual;
  return difference * 10000n <= expected * BigInt(toleranceBps);
}

export function canRequestForwardQuote(state: { status: string; plannedNbdAmount: string; requestedNbdAmount: string }): boolean {
  if (state.status !== "planned") return false;
  try {
    return toRawAmount(state.plannedNbdAmount, 6) === toRawAmount(state.requestedNbdAmount, 6);
  } catch {
    return false;
  }
}

export interface ReturnQuoteState {
  status: string;
  forwardSettledAt: string | null;
  forwardLinkageVerified: boolean;
  settledForwardNbbAmount: string | null;
  requestedNbbAmount: string;
  existingReturnQuoteExpired?: boolean;
}

export function canRequestReturnQuote(state: ReturnQuoteState): boolean {
  const stageDue = state.status === "waiting_for_return" ||
    (state.status === "return_quoted" && state.existingReturnQuoteExpired === true);
  if (!stageDue || !state.forwardSettledAt || !state.forwardLinkageVerified ||
      !state.settledForwardNbbAmount) return false;
  try {
    return toRawAmount(state.settledForwardNbbAmount, 18) ===
      toRawAmount(state.requestedNbbAmount, 18);
  } catch {
    return false;
  }
}

export function targetReturnMet(netReturnBps: number, requiredBps: number): boolean {
  return Number.isInteger(netReturnBps) && Number.isInteger(requiredBps) &&
    netReturnBps >= 200 && netReturnBps <= 500 &&
    requiredBps >= 200 && requiredBps <= 500 && netReturnBps >= requiredBps;
}
