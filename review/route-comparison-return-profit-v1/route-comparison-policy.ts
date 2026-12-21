export type RouteKind = "relay" | "internal";
export type Direction = "NBD_TO_NBB" | "NBB_TO_NBD";

export interface RelayQuote {
  inputRaw: bigint;
  outputRaw: bigint;
  inputDecimals: number;
  outputDecimals: number;
  inputIdentityVerified: boolean;
  outputIdentityVerified: boolean;
  reverseInputRaw?: bigint;
  reverseInputMatchesForwardOutput: boolean;
  quoteFeesIncludedInOutput: boolean;
  originGasUsd?: number | null;
  originGasCurrencyVerified: boolean;
  sponsorshipSemanticsVerified: boolean;
}
export interface InternalQuote {
  inputAmount: number;
  inputPriceUsd: number;
  outputPriceUsd: number;
  targetInventoryFree: number;
  targetInventoryVerified: boolean;
  sourcePriceIndependent: boolean;
  targetPriceIndependent: boolean;
  pricesFresh: boolean;
  bridgeCostsVerified: boolean;
  bridgeRebalancingCostsUsd?: number | null;
}
export interface RouteAssessment {
  route: RouteKind;
  eligible: boolean;
  outputAmount: number | null;
  outputValueUsd: number | null;
  separatelyPayableCostsUsd: number | null;
  blockers: string[];
}

const finitePositive = (n: number) => Number.isFinite(n) && n > 0;
const units = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;

export function assessRelay(q: RelayQuote, outputPriceUsd: number): RouteAssessment {
  const blockers: string[] = [];
  if (q.inputRaw <= 0n || q.outputRaw <= 0n) blockers.push("non_positive_quote_amount");
  if (!q.inputIdentityVerified || !q.outputIdentityVerified) blockers.push("token_identity_unverified");
  if (q.reverseInputRaw === undefined || !q.reverseInputMatchesForwardOutput) blockers.push("round_trip_amount_continuity_unverified");
  if (!q.quoteFeesIncludedInOutput) blockers.push("relay_fee_inclusion_unverified");
  if (!q.originGasCurrencyVerified) blockers.push("origin_gas_currency_unverified");
  if (!q.sponsorshipSemanticsVerified) blockers.push("fee_sponsorship_semantics_unverified");
  if (q.originGasUsd == null || !Number.isFinite(q.originGasUsd) || q.originGasUsd < 0) blockers.push("origin_gas_usd_unverified");
  const output = units(q.outputRaw, q.outputDecimals);
  const value = finitePositive(outputPriceUsd) ? output * outputPriceUsd : null;
  if (value === null) blockers.push("output_market_value_unverified");
  const costs = q.originGasUsd != null && Number.isFinite(q.originGasUsd) && q.originGasUsd >= 0 ? q.originGasUsd : null;
  return { route: "relay", eligible: blockers.length === 0, outputAmount: output, outputValueUsd: value, separatelyPayableCostsUsd: costs, blockers };
}

export function assessInternal(q: InternalQuote): RouteAssessment {
  const blockers: string[] = [];
  if (!finitePositive(q.inputAmount)) blockers.push("input_amount_invalid");
  if (!finitePositive(q.inputPriceUsd) || !finitePositive(q.outputPriceUsd)) blockers.push("market_prices_unverified");
  if (!q.sourcePriceIndependent || !q.targetPriceIndependent || !q.pricesFresh) blockers.push("independent_fresh_market_references_missing");
  if (!q.targetInventoryVerified || !finitePositive(q.targetInventoryFree)) blockers.push("verified_free_target_inventory_missing");
  if (!q.bridgeCostsVerified || q.bridgeRebalancingCostsUsd == null || !Number.isFinite(q.bridgeRebalancingCostsUsd) || q.bridgeRebalancingCostsUsd < 0) blockers.push("bridge_rebalancing_and_settlement_costs_unverified");
  const grossUsd = q.inputAmount * q.inputPriceUsd;
  const grossOutput = grossUsd / q.outputPriceUsd;
  const output = grossOutput;
  if (q.targetInventoryVerified && q.targetInventoryFree < output) blockers.push("insufficient_verified_free_target_inventory");
  return {
    route: "internal",
    eligible: blockers.length === 0,
    outputAmount: Number.isFinite(output) ? output : null,
    outputValueUsd: Number.isFinite(output) ? output * q.outputPriceUsd : null,
    separatelyPayableCostsUsd: q.bridgeCostsVerified && q.bridgeRebalancingCostsUsd != null && Number.isFinite(q.bridgeRebalancingCostsUsd) ? q.bridgeRebalancingCostsUsd : null,
    blockers,
  };
}

export interface ReturnReward {
  principalNbd: number;
  targetBps: number;
  rewardNbd: number;
  participantReturnNbd: number;
  rewardValueUsd: number | null;
  funded: boolean;
  systemNetAfterRewardUsd: number | null;
  blockers: string[];
}

export function calculateReturnReward(input: {
  principalNbd: number;
  targetBps: number;
  nbdPriceUsd: number;
  nbdPriceFreshAndIndependent: boolean;
  verifiedRealizedNetProfitUsd: number | null;
  realizedProfitIndependentlyVerified: boolean;
}): ReturnReward {
  const blockers: string[] = [];
  if (!finitePositive(input.principalNbd)) blockers.push("return_principal_unverified");
  if (!Number.isInteger(input.targetBps) || input.targetBps < 200 || input.targetBps > 500) blockers.push("target_must_be_between_200_and_500_bps");
  if (!finitePositive(input.nbdPriceUsd) || !input.nbdPriceFreshAndIndependent) blockers.push("fresh_independent_nbd_usd_price_missing");
  if (!input.realizedProfitIndependentlyVerified || input.verifiedRealizedNetProfitUsd == null || !Number.isFinite(input.verifiedRealizedNetProfitUsd)) blockers.push("verified_realized_profit_missing");
  const rewardNbd = input.principalNbd * input.targetBps / 10_000;
  const rewardValueUsd = finitePositive(input.nbdPriceUsd) ? rewardNbd * input.nbdPriceUsd : null;
  const netAfter = input.verifiedRealizedNetProfitUsd != null && rewardValueUsd != null
    ? input.verifiedRealizedNetProfitUsd - rewardValueUsd : null;
  if (netAfter == null || netAfter <= 0) blockers.push("system_net_not_positive_after_participant_reward");
  return {
    principalNbd: input.principalNbd,
    targetBps: input.targetBps,
    rewardNbd,
    participantReturnNbd: input.principalNbd + rewardNbd,
    rewardValueUsd,
    funded: blockers.length === 0,
    systemNetAfterRewardUsd: netAfter,
    blockers,
  };
}

export function compareRoutes(relay: RouteAssessment, internal: RouteAssessment) {
  const relayNetUsd = relay.eligible && relay.outputValueUsd != null && relay.separatelyPayableCostsUsd != null
    ? relay.outputValueUsd - relay.separatelyPayableCostsUsd : null;
  // Internal output is gross inventory exchange value; subtract separately verified
  // bridge rebalancing/settlement costs only when supported by evidence.
  const internalNetUsd = internal.eligible && internal.outputValueUsd != null && internal.separatelyPayableCostsUsd != null
    ? internal.outputValueUsd - internal.separatelyPayableCostsUsd : null;
  if (relayNetUsd == null && internalNetUsd == null) {
    return { status: "BLOCKED_NO_ELIGIBLE_ROUTE", preferred: null, relay_net_usd: relayNetUsd, internal_net_usd: internalNetUsd };
  }
  if (relayNetUsd != null && internalNetUsd == null) {
    return { status: "RELAY_ONLY_ELIGIBLE", preferred: "relay", relay_net_usd: relayNetUsd, internal_net_usd: internalNetUsd };
  }
  if (relayNetUsd == null && internalNetUsd != null) {
    return { status: "INTERNAL_ONLY_ELIGIBLE", preferred: "internal", relay_net_usd: relayNetUsd, internal_net_usd: internalNetUsd };
  }
  return {
    status: "BOTH_ELIGIBLE_COMPARABLE",
    preferred: (relayNetUsd as number) >= (internalNetUsd as number) ? "relay" : "internal",
    relay_net_usd: relayNetUsd,
    internal_net_usd: internalNetUsd,
  };
}
