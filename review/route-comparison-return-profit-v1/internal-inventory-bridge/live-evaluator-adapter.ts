import { ASSETS, type BridgeSnapshot, type CostEvidence } from "./index.ts";
import type { PersistedPriceRow } from "./evidence-adapter.ts";

export interface IndependentEvaluatorResponse {
  ok: boolean; read_only: boolean;
  wallets?: { solana?: string; robinhood?: string };
  observed?: { robinhood_block?: string; solana_slot?: number | string };
  balances?: { solana_NBD?: string; robinhood_NBB?: string };
  market_prices?: {
    solana_nbd?: { ok?: boolean; usd?: number | null; price_source?: string;
      jupiter_price_v3_accepted?: boolean;
      price_corroboration_gate?: { passed?: boolean };
      dexscreener?: { ok?: boolean; usd?: number | null; liquidity_usd?: number; volume_24h_usd?: number; pair_address?: string };
    };
    nbb?: { ok?: boolean; usd?: number | null; confidence?: string; thin_liquidity?: boolean;
      quote_liquidity_usd?: number; lag_ms?: number; source_pool?: string };
  };
}
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
export interface ReservationEvidence {
  nbdReservedRaw:string; nbbReservedRaw:string; observedAt:string; evidenceId:string; independentlyVerified:boolean;
}
const positive=(v:unknown)=>typeof v==="number"&&Number.isFinite(v)&&v>0;
function raw(amount:string,decimals:number):string {
  const m=/^(\d+)(?:\.(\d+))?$/.exec(amount);
  if(!m)throw new Error("live_balance_invalid");
  const f=m[2]??"";
  if(f.length>decimals&&/[^0]/.test(f.slice(decimals)))throw new Error("live_balance_precision_invalid");
  const kept=f.slice(0,decimals);
  return (BigInt(m[1])*10n**BigInt(decimals)+BigInt((kept+"0".repeat(decimals)).slice(0,decimals)||"0")).toString();
}

/** Maps the deployed GET-only inventory evaluator response; this adapter does not call it. */
export function adaptIndependentEvaluatorResponse(
  response:IndependentEvaluatorResponse, observedAt:string, nbbReference:PersistedPriceRow|null,
  reservationEvidence:ReservationEvidence|null,
  replenishmentCosts:CostEvidence[]=[], maxAgeSeconds=60,
):BridgeSnapshot {
  const validEnvelope=response.ok===true&&response.read_only===true&&
    response.wallets?.solana===SOL_WALLET&&response.wallets?.robinhood===RH_WALLET&&
    !!response.observed?.robinhood_block&&!!response.observed?.solana_slot;
  const reservationFresh=!!reservationEvidence&&reservationEvidence.independentlyVerified&&
    !!reservationEvidence.evidenceId&&Date.parse(reservationEvidence.observedAt)<=Date.parse(observedAt)&&
    (Date.parse(observedAt)-Date.parse(reservationEvidence.observedAt))/1000<=maxAgeSeconds;
  const inventory=(asset:"NBD"|"NBB",amount:string,block:string)=>({
    asset,chainId:ASSETS[asset].chainId,tokenAddress:ASSETS[asset].address,decimals:ASSETS[asset].decimals,
    balanceRaw:raw(amount,ASSETS[asset].decimals),
    reservedRaw:asset==="NBD"?(reservationEvidence?.nbdReservedRaw??"0"):(reservationEvidence?.nbbReservedRaw??"0"),
    observedAt,evidenceId:validEnvelope&&reservationFresh?block+":"+reservationEvidence!.evidenceId:"",
    independentlyVerified:validEnvelope&&reservationFresh&&positive(Number(amount)),
  });
  const nbd=response.market_prices?.solana_nbd, dex=nbd?.dexscreener;
  const nbdVerified=validEnvelope&&nbd?.ok===true&&positive(nbd.usd)&&
    nbd.jupiter_price_v3_accepted===true&&nbd.price_corroboration_gate?.passed===true&&
    dex?.ok===true&&positive(dex.usd)&&Number(dex.liquidity_usd)>=1000&&Number(dex.volume_24h_usd)>=100;
  const nbb=response.market_prices?.nbb, ref=nbbReference;
  const refEvidence=ref?.verification_evidence??{};
  const refFresh=!!ref&&ref.chain_id===4663&&
    ref.token_address.toLowerCase()===ASSETS.NBB.address.toLowerCase()&&ref.token_decimals===18&&
    ref.status==="verified"&&ref.source!==""&&refEvidence.source_independent===true&&
    Number(ref.liquidity_usd)>=1000&&Number(ref.volume_24h_usd)>=100&&
    Date.parse(ref.observed_at)<=Date.parse(observedAt)&&Date.parse(ref.expires_at)>Date.parse(observedAt)&&
    (Date.parse(observedAt)-Date.parse(ref.observed_at))/1000<=maxAgeSeconds;
  const nbbVerified=validEnvelope&&nbb?.ok===true&&positive(nbb.usd)&&nbb.confidence==="high"&&
    nbb.thin_liquidity===false&&Number(nbb.lag_ms)<=15000&&Number(nbb.quote_liquidity_usd)>=1000&&refFresh;
  return {
    nbdInventory:inventory("NBD",response.balances?.solana_NBD??"0",String(response.observed?.solana_slot??"")),
    nbbInventory:inventory("NBB",response.balances?.robinhood_NBB??"0",String(response.observed?.robinhood_block??"")),
    nbdPrice:{asset:"NBD",priceUsd:nbd?.usd!=null&&positive(nbd.usd)?nbd.usd:0,source:nbd?.price_source??"missing",
      observationId:dex?.pair_address??"",observedAt,independentlyVerified:nbdVerified},
    nbbPrice:{asset:"NBB",priceUsd:nbb?.usd!=null&&positive(nbb.usd)?nbb.usd:0,source:nbb?.source_pool??"Crius plus independent market reference",
      observationId:ref?.source_quote_id??"",observedAt,independentlyVerified:nbbVerified},
    replenishmentCosts,maxAgeSeconds,
  };
}
