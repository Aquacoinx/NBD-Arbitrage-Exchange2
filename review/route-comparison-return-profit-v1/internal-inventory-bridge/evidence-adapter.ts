import { ASSETS, assessInventoryBridge, type Asset, type BridgeSnapshot, type CostEvidence, type Direction } from "./index.ts";

export interface PersistedInventoryRow {
  chain: string; token_symbol: string; token_address: string; available_amount: string;
  reserved_amount: string; wallet_address: string | null; verification_status: string;
  observed_at: string | null; block_number: string | null; token_decimals: number | null;
  balance_source: string | null;
}
export interface PersistedPriceRow {
  chain_id: number; token_address: string; token_symbol: string; token_decimals: number;
  price_usd: string; source: string; source_quote_id: string; observed_at: string;
  expires_at: string; status: string; verification_evidence: Record<string, unknown>;
  liquidity_usd?: string | null; volume_24h_usd?: string | null; verification_method?: string;
}
export interface PersistedReservationEvidence {
  nbdReservedRaw: string;
  nbbReservedRaw: string;
  observedAt: string;
  evidenceId: string;
  independentlyVerified: boolean;
}
export interface PersistedEvidenceInput {
  inventoryRows: PersistedInventoryRow[];
  priceRows: PersistedPriceRow[];
  reservationEvidence: PersistedReservationEvidence | null;
  replenishmentCosts?: CostEvidence[];
  maxAgeSeconds?: number;
}

function decimalToRaw(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error("invalid_token_decimals");
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!m) throw new Error("invalid_decimal_amount");
  const fraction = m[2] ?? "";
  if (fraction.length > decimals && /[^0]/.test(fraction.slice(decimals))) throw new Error("amount_exceeds_token_precision");
  const kept = fraction.slice(0, decimals);
  return (BigInt(m[1]) * (10n ** BigInt(decimals)) +
    BigInt((kept + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

function reservationSnapshotValid(rows: PersistedInventoryRow[], reservation: PersistedReservationEvidence | null,
  nowMs: number, maxAgeSeconds: number): boolean {
  if (!reservation || !reservation.independentlyVerified || !reservation.evidenceId ||
    !/^\\d+$/.test(reservation.nbdReservedRaw) || !/^\\d+$/.test(reservation.nbbReservedRaw)) return false;
  const observed = Date.parse(reservation.observedAt);
  const age = (nowMs - observed) / 1000;
  if (!Number.isFinite(observed) || age < 0 || age > maxAgeSeconds) return false;
  for (const asset of ["NBD", "NBB"] as const) {
    const expected = ASSETS[asset];
    const chain = asset === "NBD" ? "solana" : "robinhood";
    const row = rows.find(r => r.chain === chain && r.token_address.toLowerCase() === expected.address.toLowerCase());
    if (!row) return false;
    try {
      const persistedReserved = decimalToRaw(row.reserved_amount, expected.decimals);
      const snapshotReserved = asset === "NBD" ? reservation.nbdReservedRaw : reservation.nbbReservedRaw;
      if (persistedReserved !== snapshotReserved) return false;
    } catch { return false; }
  }
  return true;
}

function inventoryFor(rows: PersistedInventoryRow[], asset: Asset, reservation: PersistedReservationEvidence | null,
  nowMs: number, maxAgeSeconds: number): BridgeSnapshot["nbdInventory"] {
  const expected = ASSETS[asset];
  const chain = asset === "NBD" ? "solana" : "robinhood";
  const row = rows.find(r => r.chain === chain && r.token_address.toLowerCase() === expected.address.toLowerCase());
  if (!row) return {
    asset, chainId: expected.chainId, tokenAddress: expected.address, decimals: expected.decimals,
    balanceRaw: "0", reservedRaw: "0", observedAt: "invalid", evidenceId: "",
    independentlyVerified: false,
  };
  const decimals = row.token_decimals ?? -1;
  let balanceRaw = "0", reservedRaw = "0";
  try {
    balanceRaw = decimalToRaw(row.available_amount, expected.decimals);
    reservedRaw = decimalToRaw(row.reserved_amount, expected.decimals);
  } catch { /* invalid amounts remain zero and are blocked by verification */ }
  const snapshotReservedRaw = asset === "NBD" ? reservation?.nbdReservedRaw : reservation?.nbbReservedRaw;
  const reservationFresh = reservationSnapshotValid(rows, reservation, nowMs, maxAgeSeconds) &&
    snapshotReservedRaw === reservedRaw;
  return {
    asset, chainId: expected.chainId, tokenAddress: row.token_address, decimals,
    balanceRaw, reservedRaw: reservationFresh ? snapshotReservedRaw! : reservedRaw,
    observedAt: row.observed_at ?? "invalid",
    evidenceId: [row.balance_source, row.block_number, row.observed_at, reservationFresh ? reservation!.evidenceId : ""].filter(Boolean).join(":"),
    independentlyVerified: row.verification_status === "verified" &&
      decimals === expected.decimals && !!row.wallet_address && !!row.balance_source && !!row.block_number &&
      reservationFresh,
  };
}

function priceFor(rows: PersistedPriceRow[], asset: Asset, nowMs: number): BridgeSnapshot["nbdPrice"] {
  const expected = ASSETS[asset];
  const chain = asset === "NBD" ? 792703809 : 4663;
  const row = rows.filter(r => r.chain_id === chain &&
    r.token_address.toLowerCase() === expected.address.toLowerCase() &&
    r.token_decimals === expected.decimals)
    .sort((a,b) => Date.parse(b.observed_at) - Date.parse(a.observed_at))[0];
  if (!row) return {asset,priceUsd:0,source:"missing",observationId:"",observedAt:"invalid",independentlyVerified:false};
  const evidence = row.verification_evidence ?? {};
  const expiresAt = Date.parse(row.expires_at);
  const observedAt = Date.parse(row.observed_at);
  const unexpired = Number.isFinite(expiresAt) && expiresAt > nowMs;
  const timely = Number.isFinite(observedAt) && observedAt <= nowMs;
  const independentlyAttested = evidence.source_independent === true &&
    row.status === "verified" && unexpired && timely;
  return {
    asset, priceUsd: Number(row.price_usd), source: row.source,
    observationId: row.source_quote_id, observedAt: row.observed_at,
    independentlyVerified: independentlyAttested,
  };
}

/** Converts existing persisted evidence to the evaluator's strict evidence contract.
 * No reads, writes, network calls, reservations or side effects occur in this adapter.
 */
export function adaptPersistedEvidence(input: PersistedEvidenceInput, nowMs: number): BridgeSnapshot {
  const maxAgeSeconds = input.maxAgeSeconds ?? 60;
  return {
    nbdInventory: inventoryFor(input.inventoryRows,"NBD",input.reservationEvidence,nowMs,maxAgeSeconds),
    nbbInventory: inventoryFor(input.inventoryRows,"NBB",input.reservationEvidence,nowMs,maxAgeSeconds),
    nbdPrice: priceFor(input.priceRows,"NBD",nowMs),
    nbbPrice: priceFor(input.priceRows,"NBB",nowMs),
    replenishmentCosts: input.replenishmentCosts ?? [],
    maxAgeSeconds,
  };
}

export function assessBothDirectionsFromPersistedEvidence(
  input: PersistedEvidenceInput, amountsRaw: { nbd: string; nbb: string }, nowMs: number,
) {
  const snapshot = adaptPersistedEvidence(input,nowMs);
  return {
    evidence_observed_at: new Date(nowMs).toISOString(),
    nbd_to_nbb: assessInventoryBridge("NBD_TO_NBB",amountsRaw.nbd,snapshot,nowMs),
    nbb_to_nbd: assessInventoryBridge("NBB_TO_NBD",amountsRaw.nbb,snapshot,nowMs),
    source: "persisted_read_only_wallet_and_price_evidence",
    side_effects: {database_read:false,database_write:false,network_call:false,reservation:false,transaction:false,funds_moved:false},
  };
}
