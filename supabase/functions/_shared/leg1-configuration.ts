export const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkGZwyTDt1v";
export const MIN_NET_PROFIT_BPS = 200;
export const MAX_NET_PROFIT_BPS = 500;

export function isValidNetProfitTargetBps(value: number): boolean {
  return Number.isInteger(value) &&
    value >= MIN_NET_PROFIT_BPS &&
    value <= MAX_NET_PROFIT_BPS;
}
