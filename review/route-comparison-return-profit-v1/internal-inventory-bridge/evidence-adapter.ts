export interface PersistedPriceRow {
  chain_id: number;
  token_address: string;
  token_symbol: string;
  token_decimals: number;
  price_usd: string;
  source: string;
  source_quote_id: string;
  liquidity_usd: string;
  volume_24h_usd: string;
  observed_at: string;
  expires_at: string;
  verification_method: string;
  status: string;
  verification_evidence: Readonly<Record<string, unknown>>;
}
