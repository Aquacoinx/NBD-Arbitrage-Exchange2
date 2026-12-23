import { assert, assertFalse } from "jsr:@std/assert@1";
import { adaptIndependentEvaluatorResponse } from "./live-evaluator-adapter.ts";
import type { IndependentEvaluatorResponse } from "./live-evaluator-adapter.ts";
import type { PersistedPriceRow } from "./evidence-adapter.ts";

const observedAt="2026-12-21T18:00:00.000Z";
const base:IndependentEvaluatorResponse={
  ok:true,read_only:true,
  wallets:{solana:"6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",robinhood:"0x7d2fdbd9d99287c866f97fa161469ce828f52dfa"},
  observed:{robinhood_block:"143423114",solana_slot:484250107},
  balances:{solana_NBD:"11649668.209510",robinhood_NBB:"14653938.677721725644136793"},
  market_prices:{
    solana_nbd:{ok:false,usd:null,price_source:"unavailable_or_untrusted",jupiter_price_v3_accepted:false,price_corroboration_gate:{passed:false,minimum_dex_liquidity_usd:1000,minimum_dex_volume_24h_usd:100},dexscreener:{ok:true,usd:0.00001048,liquidity_usd:0,volume_24h_usd:6.22,pair_address:"3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3"}},
    nbb:{ok:true,usd:0.000003078165246333,confidence:"high",thin_liquidity:false,quote_liquidity_usd:3212.0257,lag_ms:1000},
  },
};
const oldNbbReference:PersistedPriceRow={
  chain_id:4663,token_address:"0xfc786a3d29753aea901020c628e57354a1361690",token_symbol:"NBB",token_decimals:18,
  price_usd:"0.000003078165246333",source:"GeckoTerminal NBB/USDG pool reference",source_quote_id:"gecko-terminal-old",
  liquidity_usd:"3212.0257",volume_24h_usd:"0",observed_at:"2026-12-17T13:51:03.735Z",expires_at:"2026-12-17T13:56:04.049Z",
  verification_method:"provider_reference_quote_collector",status:"received",
  verification_evidence:{source_independent:false,quality_classification:"NO_RECENT_TRADES"},
};

Deno.test("live evaluator adapter preserves exact wallet raw balances and chain evidence",()=>{
 const s=adaptIndependentEvaluatorResponse(base,observedAt,oldNbbReference);
 assert(s.nbdInventory.balanceRaw==="11649668209510");
 assert(s.nbbInventory.balanceRaw==="14653938677721725644136793");
 assert(s.nbdInventory.independentlyVerified && s.nbbInventory.independentlyVerified);
});

Deno.test("live market prices are rejected when NBD corroboration fails and NBB reference is stale or unverified",()=>{
 const s=adaptIndependentEvaluatorResponse(base,observedAt,oldNbbReference);
 assertFalse(s.nbdPrice.independentlyVerified);
 assertFalse(s.nbbPrice.independentlyVerified);
});

Deno.test("even trusted single-source NBB Crius price is insufficient without a fresh independent corroborating market reference",()=>{
 const response=structuredClone(base);
 response.market_prices!.solana_nbd!.ok=true;
 response.market_prices!.solana_nbd!.usd=0.00001;
 response.market_prices!.solana_nbd!.jupiter_price_v3_accepted=true;
 response.market_prices!.solana_nbd!.price_corroboration_gate!.passed=true;
 response.market_prices!.solana_nbd!.dexscreener!.liquidity_usd=5000;
 response.market_prices!.solana_nbd!.dexscreener!.volume_24h_usd=200;
 const s=adaptIndependentEvaluatorResponse(response,observedAt,null);
 assert(s.nbdPrice.independentlyVerified);
 assertFalse(s.nbbPrice.independentlyVerified);
});


function freshNbbReference(overrides:Partial<PersistedPriceRow>={}):PersistedPriceRow {
 return {
  chain_id:4663,token_address:"0xfc786a3d29753aea901020c628e57354a1361690",token_symbol:"NBB",token_decimals:18,
  price_usd:"0.0000031",source:"Independent NBB/USDG market reference",source_quote_id:"nbb-independent-fresh",
  liquidity_usd:"5000",volume_24h_usd:"250",observed_at:"2026-12-21T17:59:30.000Z",expires_at:"2026-12-21T18:01:00.000Z",
  verification_method:"independent_provider_quote",status:"verified",
  verification_evidence:{source_independent:true,quality_classification:"QUALIFIED"},
  ...overrides,
 };
}

Deno.test("wallet identity mismatch invalidates inventory and price evidence",()=>{
 const response=structuredClone(base);
 response.wallets!.solana="WrongSolanaWallet";
 const s=adaptIndependentEvaluatorResponse(response,observedAt,freshNbbReference());
 assertFalse(s.nbdInventory.independentlyVerified);
 assertFalse(s.nbbInventory.independentlyVerified);
 assertFalse(s.nbdPrice.independentlyVerified);
 assertFalse(s.nbbPrice.independentlyVerified);
});

Deno.test("NBD market corroboration fails below either independent liquidity or volume threshold",()=>{
 for (const [liquidity,volume] of [[999,500],[5000,99]]) {
  const response=structuredClone(base);
  response.market_prices!.solana_nbd!.ok=true;
  response.market_prices!.solana_nbd!.usd=0.00001;
  response.market_prices!.solana_nbd!.jupiter_price_v3_accepted=true;
  response.market_prices!.solana_nbd!.price_corroboration_gate!.passed=true;
  response.market_prices!.solana_nbd!.dexscreener!.liquidity_usd=liquidity;
  response.market_prices!.solana_nbd!.dexscreener!.volume_24h_usd=volume;
  const s=adaptIndependentEvaluatorResponse(response,observedAt,freshNbbReference());
  assertFalse(s.nbdPrice.independentlyVerified);
 }
});

Deno.test("NBB price is accepted only with a fresh independently verified matching-chain reference",()=>{
 const s=adaptIndependentEvaluatorResponse(base,observedAt,freshNbbReference());
 assert(s.nbbPrice.independentlyVerified);
 assert(s.nbbPrice.priceUsd===0.000003078165246333);
 assert(s.nbdPrice.priceUsd===0);
});

Deno.test("NBB reference rejects wrong token metadata and expired evidence",()=>{
 const wrongChain=freshNbbReference({chain_id:101});
 const wrongDecimals=freshNbbReference({token_decimals:6});
 const expired=freshNbbReference({expires_at:"2026-12-21T17:59:59.000Z"});
 for (const reference of [wrongChain,wrongDecimals,expired]) {
  const s=adaptIndependentEvaluatorResponse(base,observedAt,reference);
  assertFalse(s.nbbPrice.independentlyVerified);
 }
});

Deno.test("balance precision beyond the token decimals is rejected",()=>{
 const response=structuredClone(base);
 response.balances!.solana_NBD="1.0000001";
 let rejected=false;
 try { adaptIndependentEvaluatorResponse(response,observedAt,freshNbbReference()); }
 catch { rejected=true; }
 assert(rejected);
});
