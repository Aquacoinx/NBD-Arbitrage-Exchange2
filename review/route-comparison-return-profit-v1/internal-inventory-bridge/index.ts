export const ASSETS = {
  NBD: {
    chainId: 101,
    address: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",
    decimals: 6,
  },
  NBB: {
    chainId: 4663,
    address: "0xfc786a3d29753aea901020c628e57354a1361690",
    decimals: 18,
  },
} as const;

export interface CostEvidence {
  readonly [key: string]: unknown;
}

export interface InventoryEvidence {
  asset: "NBD" | "NBB";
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
  asset: "NBD" | "NBB";
  priceUsd: number;
  source: string;
  observationId: string;
  observedAt: string;
  independentlyVerified: boolean;
}

/** Read-only normalized evidence returned by the inventory/price adapter. */
export interface BridgeSnapshot {
  nbdInventory: InventoryEvidence;
  nbbInventory: InventoryEvidence;
  nbdPrice: PriceEvidence;
  nbbPrice: PriceEvidence;
  replenishmentCosts: CostEvidence[];
  maxAgeSeconds: number;
}
