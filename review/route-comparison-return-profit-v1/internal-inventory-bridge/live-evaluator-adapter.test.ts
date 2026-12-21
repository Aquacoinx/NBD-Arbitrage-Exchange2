import { assert, assertFalse } from "jsr:@std/assert@1";
import { adaptIndependentEvaluatorResponse } from "./live-evaluator-adapter.ts";
import type { IndependentEvaluatorResponse } from "./live-evaluator-adapter.ts";
import type { PersistedPriceRow } from "./evidence-adapter.ts";

const observedAt="2026-12-21T18:00:00.000Z";
const liveResponse:IndependentEvaluatorResponse={
  ok:true,read_only:true,
  wallets:{solana:"6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",robinhood:"0x7d2fdbd9d99287c866f97fa161469ce828f52dfa"},
  observed:{robinhood_block:"143423114",solana_slot:484250107},
  balances:{solana_NBD:"11649668.209510",robinhood_NBB:"14653938.677721725644136793"},
  market_prices:{
    solana_nbd:{ok:false,usd:null,price_source:"unavailable_or_untrusted",jupiter_price_v3_accepted:false,
      price_corroboration_gate:{passed:false},
      dexscreener:{ok:true,usd:0.00001048,liquidity_usd:0,volume_24h_usd:6.22,pair_address:"3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3"}},
    nbb:{ok:true,usd:0.000003078165246333,confidence:"high",thin_liquidity:false,quote_liquidity_usd:3212.0257,lag_ms:1000,source_pool:"Crius"},
  },
};
const actualOldNbbReference:PersistedPriceRow={
  chain_id:4663,token_address:"0xfc786a3d29753aea901020c628e57354a1361690",token_symbol:"NBB",token_decimals:18,
  price_usd:"0.000003078165246333",source:"GeckoTerminal NBB/USDG pool reference",source_quote_id:"gecko-terminal-old",
  liquidity_usd:"3212.0257",volume_24h_usd:"0",observed_at:"2026-12-17T13:51:03.735Z",expires_at:"2026-12-17T13:56:04.049Z",
  verification_method:"provider_reference_quote_collector",status:"received",
  verification_evidence:{source_independent:false,quality_classification:"NO_RECENT_TRADES"},
};

Deno.test("live evaluator response retains exact chain-specific wallet raw balances",()=>{
 const s=adaptIndependentEvaluatorResponse(liveResponse,observedAt,actualOldNbbReference,null);
 assert(s.nbdInventory.balanceRaw==="11649668209510");
 assert(s.nbbInventory.balanceRaw==="14653938677721725644136793");
 assertFalse(s.nbdInventory.independentlyVerified);
 assertFalse(s.nbbInventory.independentlyVerified);
});

Deno.test("actual current market evidence fails both independent price gates",()=>{
 const s=adaptIndependentEvaluatorResponse(liveResponse,observedAt,actualOldNbbReference,null);
 assertFalse(s.nbdPrice.independentlyVerified);
 assertFalse(s.nbbPrice.independentlyVerified);
});

Deno.test("a qualified independent NBD corroboration can pass while uncorroborated NBB remains blocked",()=>{
 const response=structuredClone(liveResponse);
 response.market_prices!.solana_nbd!.ok=true;
 response.market_prices!.solana_nbd!.usd=0.00001;
 response.market_prices!.solana_nbd!.jupiter_price_v3_accepted=true;
 response.market_prices!.solana_nbd!.price_corroboration_gate!.passed=true;
 response.market_prices!.solana_nbd!.dexscreener!.liquidity_usd=5000;
 response.market_prices!.solana_nbd!.dexscreener!.volume_24h_usd=200;
 const s=adaptIndependentEvaluatorResponse(response,observedAt,null,null);
 assert(s.nbdPrice.independentlyVerified);
 assertFalse(s.nbbPrice.independentlyVerified);
});

Deno.test("live wallet balances cannot be treated as free inventory without fresh reservation evidence",()=>{
 const s=adaptIndependentEvaluatorResponse(liveResponse,observedAt,actualOldNbbReference,null);
 assertFalse(s.nbdInventory.independentlyVerified);
 assertFalse(s.nbbInventory.independentlyVerified);
});

Deno.test("fresh independently verified reservation evidence unlocks only the inventory evidence gate",()=>{
 const s=adaptIndependentEvaluatorResponse(liveResponse,observedAt,actualOldNbbReference,{
   nbdReservedRaw:"0",nbbReservedRaw:"0",observedAt,evidenceId:"fresh-reservation-ledger-snapshot",independentlyVerified:true
 });
 assert(s.nbdInventory.independentlyVerified&&s.nbbInventory.independentlyVerified);
 assert(s.nbdInventory.reservedRaw==="0"&&s.nbbInventory.reservedRaw==="0");
 assertFalse(s.nbdPrice.independentlyVerified);
 assertFalse(s.nbbPrice.independentlyVerified);
});
