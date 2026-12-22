export const ASSETS = {
  NBD: { chainId: 792703809, address: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx", decimals: 6 },
  NBB: { chainId: 4663, address: "0xfc786a3d29753aea901020c628e57354a1361690", decimals: 18 },
} as const;

export type Asset = keyof typeof ASSETS;
export type Direction = "NBD_TO_NBB" | "NBB_TO_NBD";
export type CostKind = "network_gas" | "replenishment_route" | "slippage" | "settlement";

export interface InventoryEvidence {
  asset: Asset;
  chainId: number;
  tokenAddress: string;
  decimals: number;
  balanceRaw: string;
  reservedRaw: string;
  observedAt: string;
  evidenceId: string;
  independentlyVerified: boolean;
}
export interface PriceEvidence {
  asset: Asset;
  priceUsd: number;
  source: string;
  observationId: string;
  observedAt: string;
  independentlyVerified: boolean;
}
export interface CostEvidence {
  kind: CostKind;
  amountUsd: number;
  evidenceId: string;
  independentlyVerified: boolean;
}
export interface BridgeSnapshot {
  nbdInventory: InventoryEvidence;
  nbbInventory: InventoryEvidence;
  nbdPrice: PriceEvidence;
  nbbPrice: PriceEvidence;
  replenishmentCosts: CostEvidence[];
  maxAgeSeconds?: number;
}
export interface BridgeAssessment {
  direction: Direction;
  status: "ELIGIBLE_READ_ONLY_QUOTE" | "BLOCKED";
  eligible: boolean;
  input: { asset: Asset; amountRaw: string; amount: string; valueUsd: number | null };
  output: { asset: Asset; amountRaw: string | null; amount: number | null; valueUsd: number | null };
  inventory: { sourceFreeRaw: string | null; targetFreeRaw: string | null; sourceSufficient: boolean; targetSufficient: boolean };
  replenishment: { verified: boolean; components: Array<{ kind: CostKind; amountUsd: number; evidenceId: string }>; totalUsd: number | null };
  netOutputValueUsd: number | null;
  blockers: string[];
  execution: { reservation_created: false; ledger_written: false; transfer_built: false; funds_moved: false };
}

const nowDefault = () => Date.now();
const positive = (n: number) => Number.isFinite(n) && n > 0;
const nonNegative = (n: number) => Number.isFinite(n) && n >= 0;
const toUnits = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals;
const priceToScaled = (price: number) => BigInt(price.toFixed(18).replace(".", ""));
const calculateOutputRaw = (inputRaw: bigint, sourceDecimals: number, targetDecimals: number,
  sourcePriceUsd: number, targetPriceUsd: number) => {
  const scale = 10n ** 18n;
  const sourcePrice = priceToScaled(sourcePriceUsd);
  const targetPrice = priceToScaled(targetPriceUsd);
  if (sourcePrice <= 0n || targetPrice <= 0n) return 0n;
  return (inputRaw * sourcePrice * (10n ** BigInt(targetDecimals))) /
    ((10n ** BigInt(sourceDecimals)) * targetPrice);
};
function ageOk(timestamp: string, nowMs: number, maxAgeSeconds: number): boolean {
  const parsed = Date.parse(timestamp);
  const age = (nowMs - parsed) / 1000;
  return Number.isFinite(parsed) && age >= 0 && age <= maxAgeSeconds;
}
function inventoryFree(e: InventoryEvidence, asset: Asset, nowMs: number, maxAge: number, blockers: string[], side: string): bigint | null {
  const expected = ASSETS[asset];
  if (e.asset !== asset || e.chainId !== expected.chainId ||
      e.tokenAddress.toLowerCase() !== expected.address.toLowerCase() || e.decimals !== expected.decimals) {
    blockers.push(side + "_inventory_asset_identity_mismatch");
    return null;
  }
  if (!e.independentlyVerified || !e.evidenceId || !ageOk(e.observedAt, nowMs, maxAge)) {
    blockers.push(side + "_inventory_evidence_unverified_or_stale");
    return null;
  }
  if (!/^\d+$/.test(e.balanceRaw) || !/^\d+$/.test(e.reservedRaw)) {
    blockers.push(side + "_inventory_amount_invalid");
    return null;
  }
  const balance = BigInt(e.balanceRaw), reserved = BigInt(e.reservedRaw);
  if (reserved > balance) {
    blockers.push(side + "_reserved_inventory_exceeds_balance");
    return null;
  }
  return balance - reserved;
}
function validPrice(e: PriceEvidence, asset: Asset, nowMs: number, maxAge: number, blockers: string[]) {
  if (e.asset !== asset || !positive(e.priceUsd) || !e.independentlyVerified ||
      !e.source || !e.observationId || !ageOk(e.observedAt, nowMs, maxAge)) {
    blockers.push(asset.toLowerCase() + "_independent_fresh_usd_price_missing");
    return false;
  }
  return true;
}
function costs(snapshot: BridgeSnapshot, blockers: string[]) {
  const required: CostKind[] = ["network_gas", "replenishment_route", "slippage", "settlement"];
  const result: Array<{kind: CostKind; amountUsd: number; evidenceId: string}> = [];
  const costBlockers: string[] = [];
  for (const kind of required) {
    const matches = snapshot.replenishmentCosts.filter(c => c.kind === kind);
    if (matches.length !== 1 || !matches[0].independentlyVerified ||
        !matches[0].evidenceId || !nonNegative(matches[0].amountUsd)) {
      costBlockers.push("bridge_" + kind + "_cost_unverified");
      continue;
    }
    result.push({kind, amountUsd: matches[0].amountUsd, evidenceId: matches[0].evidenceId});
  }
  if (snapshot.replenishmentCosts.some(c => !required.includes(c.kind))) costBlockers.push("unknown_or_duplicate_cost_component");
  blockers.push(...costBlockers);
  return { verified: costBlockers.length === 0, components: result,
    totalUsd: costBlockers.length === 0 ? result.reduce((sum, c) => sum + c.amountUsd, 0) : null };
}

export function assessInventoryBridge(
  direction: Direction, inputRaw: string, snapshot: BridgeSnapshot, nowMs = nowDefault(),
): BridgeAssessment {
  const blockers: string[] = [];
  const sourceAsset: Asset = direction === "NBD_TO_NBB" ? "NBD" : "NBB";
  const targetAsset: Asset = direction === "NBD_TO_NBB" ? "NBB" : "NBD";
  const sourceEvidence = sourceAsset === "NBD" ? snapshot.nbdInventory : snapshot.nbbInventory;
  const targetEvidence = targetAsset === "NBD" ? snapshot.nbdInventory : snapshot.nbbInventory;
  const sourcePrice = sourceAsset === "NBD" ? snapshot.nbdPrice : snapshot.nbbPrice;
  const targetPrice = targetAsset === "NBD" ? snapshot.nbdPrice : snapshot.nbbPrice;
  const maxAge = snapshot.maxAgeSeconds ?? 60;
  let input = 0n;
  if (!/^\d+$/.test(inputRaw) || BigInt(inputRaw) <= 0n) blockers.push("input_amount_invalid");
  else input = BigInt(inputRaw);
  const sourceFree = inventoryFree(sourceEvidence, sourceAsset, nowMs, maxAge, blockers, "source");
  const targetFree = inventoryFree(targetEvidence, targetAsset, nowMs, maxAge, blockers, "target");
  const sourcePriceOk = validPrice(sourcePrice, sourceAsset, nowMs, maxAge, blockers);
  const targetPriceOk = validPrice(targetPrice, targetAsset, nowMs, maxAge, blockers);
  if (sourceFree !== null && input > sourceFree) blockers.push("insufficient_verified_free_source_inventory");
  const sourceDecimals = ASSETS[sourceAsset].decimals;
  const targetDecimals = ASSETS[targetAsset].decimals;
  const inputAmount = toUnits(input, sourceDecimals);
  const inputValue = sourcePriceOk ? inputAmount * sourcePrice.priceUsd : null;
  const outputRaw = sourcePriceOk && targetPriceOk
    ? calculateOutputRaw(input, sourceDecimals, targetDecimals, sourcePrice.priceUsd, targetPrice.priceUsd)
    : null;
  if (outputRaw !== null && outputRaw <= 0n) blockers.push("calculated_output_rounds_to_zero");
  if (targetFree !== null && outputRaw !== null && outputRaw > targetFree) blockers.push("insufficient_verified_free_target_inventory");
  const cost = costs(snapshot, blockers);
  const outputAmount = outputRaw === null ? null : toUnits(outputRaw, targetDecimals);
  const outputValue = outputAmount === null || !targetPriceOk ? null : outputAmount * targetPrice.priceUsd;
  const netValue = outputValue !== null && cost.totalUsd !== null ? outputValue - cost.totalUsd : null;
  return {
    direction, status: blockers.length === 0 ? "ELIGIBLE_READ_ONLY_QUOTE" : "BLOCKED",
    eligible: blockers.length === 0,
    input: {asset: sourceAsset, amountRaw: input.toString(), amount: inputAmount.toString(), valueUsd: inputValue},
    output: {asset: targetAsset, amountRaw: outputRaw?.toString() ?? null, amount: outputAmount, valueUsd: outputValue},
    inventory: {sourceFreeRaw: sourceFree?.toString() ?? null, targetFreeRaw: targetFree?.toString() ?? null,
      sourceSufficient: sourceFree !== null && input <= sourceFree,
      targetSufficient: targetFree !== null && outputRaw !== null && outputRaw <= targetFree},
    replenishment: cost, netOutputValueUsd: netValue, blockers,
    execution: {reservation_created: false, ledger_written: false, transfer_built: false, funds_moved: false},
  };
}

/** Relay is an independent comparator only. This function never selects or switches routes. */
export function compareInternalWithRelay(internal: BridgeAssessment, relay: {
  quoteVerified: boolean; sameDirection: boolean; sameUsdNotional: boolean;
  netOutputValueUsd: number | null; costsVerified: boolean;
}) {
  const relayComparable = relay.quoteVerified && relay.sameDirection && relay.sameUsdNotional &&
    relay.costsVerified && relay.netOutputValueUsd !== null && Number.isFinite(relay.netOutputValueUsd);
  const internalComparable = internal.eligible && internal.netOutputValueUsd !== null;
  return {
    status: internalComparable && relayComparable ? "COMPARABLE_DIAGNOSTICS_ONLY" :
      internalComparable ? "INTERNAL_ONLY_RELAY_UNVERIFIED" :
      relayComparable ? "RELAY_ONLY_INTERNAL_BLOCKED" : "BOTH_BLOCKED_OR_UNCOMPARABLE",
    internal_net_usd: internalComparable ? internal.netOutputValueUsd : null,
    relay_net_usd: relayComparable ? relay.netOutputValueUsd : null,
    preferred_route: null,
    automatic_route_switch: false,
  };
}
