import { ASSETS, type BridgeSnapshot, type CostEvidence } from "./index.ts";
import type { PersistedPriceRow } from "./evidence-adapter.ts";

export interface IndependentEvaluatorResponse {
  ok: boolean;
  read_only: boolean;
  wallets?: { solana?: string; robinhood?: string };
  observed?: { robinhood_block?: string; solana_slot?: number | string };
  balances?: { solana_NBD?: string; robinhood_NBB?: string };
  market_prices?: {
    solana_nbd?: {
      ok?: boolean; usd?: number | null; price_source?: string;
      jupiter_price_v3_accepted?: boolean;
      price_corroboration_gate?: { passed?: boolean; minimum_dex_liquidity_usd?: number; minimum_dex_volume_24h_usd?: number };
      dexscreener?: { ok?: boolean; usd?: number | null; liquidity_usd?: number; volume_24h_usd?: number; pair_address?: string };
    };
    nbb?: { ok?: boolean; usd?: number | null; source_pool?: string; confidence?: string; thin_liquidity?: boolean; quote_liquidity_usd?: number; lag_ms?: number };
  };
}
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const positive=(v:unknown)=>typeof v==="number"&&Number.isFinite(v)&&v>0;
const positiveNumber=(v:unknown):number=>positive(v)?v as number:0;
function raw(amount:string,decimals:number):string{
  const m=/^(\d+)(?:\.(\d+))?$/.exec(amount);
  if(!m)throw new Error("live_balance_invalid");
  const fraction=m[2]??"";
  if(fraction.length>decimals)throw new Error("live_balance_precision_invalid");
  return (BigInt(m[1])*10n**BigInt(decimals)+BigInt((fraction+"0".repeat(decimals)).slice(0,decimals)||"0")).toString();
}

/** Maps the deployed GET-only inventory evaluator response; it does not call it. */
export function adaptIndependentEvaluatorResponse(
  response: IndependentEvaluatorResponse,
  observedAt: string,
  nbbIndependentReference: PersistedPriceRow | null,
  replenishmentCosts: CostEvidence[] = [],
  maxAgeSeconds = 60,
): BridgeSnapshot {
  const validEnvelope=response.ok===true && response.read_only===true &&
    response.wallets?.solana===SOL_WALLET && response.wallets?.robinhood===RH_WALLET &&
    !!response.observed?.robinhood_block && !!response.observed?.solana_slot;
  const nbdBalance=response.balances?.solana_NBD??"0";
  const nbbBalance=response.balances?.robinhood_NBB??"0";
  const inventory = (asset:"NBD"|"NBB", amount:string, block:string) => ({
    asset,chainId:ASSETS[asset].chainId,tokenAddress:ASSETS[asset].address,decimals:ASSETS[asset].decimals,
    balanceRaw:raw(amount,ASSETS[asset].decimals),reservedRaw:"0",observedAt,
    evidenceId:validEnvelope?block:"",independentlyVerified:validEnvelope && positive(Number(amount)),
  });
  const nbd=response.market_prices?.solana_nbd;
  const nbdDex=nbd?.dexscreener;
  const nbdIndependent=validEnvelope && nbd?.ok===true && positive(nbd.usd) &&
    nbd.jupiter_price_v3_accepted===true && nbd.price_corroboration_gate?.passed===true &&
    nbdDex?.ok===true && positive(nbdDex.usd) &&
    Number(nbdDex.liquidity_usd)>=1000 && Number(nbdDex.volume_24h_usd)>=100;
  const nbb=response.market_prices?.nbb;
  const reference=nbbIndependentReference;
  const referenceEvidence=reference?.verification_evidence??{};
  const referenceFresh=!!reference && reference.chain_id===ASSETS.NBB.chainId &&
    reference.token_address.toLowerCase()===ASSETS.NBB.address.toLowerCase() &&
    reference.token_decimals===ASSETS.NBB.decimals && reference.status==="verified" &&
    reference.source!=="" && reference.source!=="Crius on-chain Robinhood Chain price API" &&
    referenceEvidence.source_independent===true &&
    Number(reference.liquidity_usd)>=1000 && Number(reference.volume_24h_usd)>=100 &&
    Date.parse(reference.observed_at)<=Date.parse(observedAt) &&
    Date.parse(reference.expires_at)>Date.parse(observedAt) &&
    (Date.parse(observedAt)-Date.parse(reference.observed_at))/1000<=maxAgeSeconds;
  const nbbIndependent=validEnvelope && nbb?.ok===true && positive(nbb.usd) &&
    nbb.confidence==="high" && nbb.thin_liquidity===false &&
    Number(nbb.lag_ms)<=15000 && Number(nbb.quote_liquidity_usd)>=1000 &&
    referenceFresh;
  return {
    nbdInventory:inventory("NBD",nbdBalance,String(response.observed?.solana_slot??"")),
    nbbInventory:inventory("NBB",nbbBalance,String(response.observed?.robinhood_block??"")),
    nbdPrice:{asset:"NBD",priceUsd:positiveNumber(nbd?.usd),source:nbd?.price_source??"missing",
      observationId:nbdDex?.pair_address??"missing",observedAt,independentlyVerified:nbdIndependent},
    nbbPrice:{asset:"NBB",priceUsd:positiveNumber(nbb?.usd),source:nbb?.source_pool??"Crius + independent market reference",
      observationId:reference?.source_quote_id??"",observedAt,independentlyVerified:nbbIndependent},
    replenishmentCosts,maxAgeSeconds,
  };
}
