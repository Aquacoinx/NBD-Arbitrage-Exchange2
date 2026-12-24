import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { providerTokenIdMatches, tokenAddressMatches } from "../_shared/market-token-identity.ts";

const BASE = Deno.env.get("SUPABASE_URL") ?? "";
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SOL = 792703809, RH = 4663;
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const NBB_POOL = "0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const TOKENS = [
  {chain:SOL, network:"solana", address:"Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx", symbol:"NBD", decimals:6},
  {chain:RH, network:"robinhood", address:NBB, symbol:"NBB", decimals:18},
  {chain:RH, network:"robinhood", address:USDG, symbol:"USDG", decimals:6}
];
const H = {"Content-Type":"application/json","Cache-Control":"no-store","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS"};
function reply(x:any,s=200){return new Response(JSON.stringify(x),{status:s,headers:H});}
function num(v:any){const n=Number(v);return Number.isFinite(n)&&n>0?n:null;}
function qualityClass(liquidity:number,volume:number,txns:any=null){
 if(liquidity<1000) return "LOW_LIQUIDITY";
 if(volume<=0) return "PRELAUNCH_VOLUME_NOT_REQUIRED";
 if(volume<100) return "POST_LAUNCH_VOLUME_BELOW_THRESHOLD";
 return "ELIGIBLE_FOR_CROSS_CHECK";
}

async function fetchJson(url:string, provider:string){
 const r=await fetch(url,{headers:{"Accept":"application/json;version=20230203"},signal:AbortSignal.timeout(15000)});
 const b:any=await r.json().catch(()=>null);
 if(!r.ok) throw new Error(provider+" HTTP "+r.status+": "+String(b?.errors?.[0]?.title??b?.message??"provider request failed").slice(0,160));
 return b;
}
async function fetchPairs(token:any){
 const url="https://api.dexscreener.com/token-pairs/v1/"+token.network+"/"+encodeURIComponent(token.address);
 const body=await fetchJson(url,"DexScreener");
 if(!Array.isArray(body)) throw new Error("Unexpected DexScreener pair-list response.");
 return body;
}
async function save(row:any){
 const r=await fetch(BASE+"/rest/v1/rpc/record_route_token_usd_valuation",{method:"POST",headers:{apikey:KEY,Authorization:"Bearer "+KEY,"Content-Type":"application/json","Content-Profile":"arbitrage","Accept-Profile":"arbitrage"},body:JSON.stringify(row),signal:AbortSignal.timeout(15000)});
 const b:any=await r.json().catch(()=>null);
 if(!r.ok) throw new Error("Registry write failed "+r.status+": "+JSON.stringify(b).slice(0,220));
 return b;
}
function registryRow(token:any, price:number, liquidity:number, source:string, quoteId:string, observedAt:string, evidence:any){
 return {p_chain_id:token.chain,p_token_address:token.address,p_token_symbol:token.symbol,p_token_decimals:token.decimals,p_price_usd:price,p_source:source,p_source_quote_id:quoteId,p_liquidity_usd:liquidity,p_observed_at:observedAt,p_expires_at:new Date(Date.now()+300000).toISOString(),p_verification_method:"provider_reference_quote_collector",p_verification_evidence:evidence};
}
async function inspectDex(token:any,retrievedAt:string){
 try{
  const pairs=await fetchPairs(token);
  const matches=pairs.filter((p:any)=>{
   const chain=String(p?.chainId??"").toLowerCase(), base=String(p?.baseToken?.address??""), quote=String(p?.quoteToken?.address??"");
   return chain===token.network&&(tokenAddressMatches(base,token.address,token.network)||tokenAddressMatches(quote,token.address,token.network))&&num(p?.priceUsd)!==null;
  }).map((p:any)=>({pair_address:p.pairAddress??null,dex:p.dexId??null,price_usd:num(p.priceUsd),liquidity_usd:num(p?.liquidity?.usd)??0,volume_24h_usd:num(p?.volume?.h24)??0,base_token_address:p?.baseToken?.address??null,quote_token_address:p?.quoteToken?.address??null,pair_url:p.url??null})).sort((a:any,b:any)=>b.liquidity_usd-a.liquidity_usd);
  const best=matches[0]??null;
  if(!best)return {token:token.symbol,ok:false,status:"no_matching_market_pair",provider:"DexScreener",pairs_returned:pairs.length,reason:"No pair matched the exact chain and token address with a positive USD price."};
  const bestPrice=num(best.price_usd);
  if(bestPrice===null)return {token:token.symbol,ok:false,status:"missing_positive_usd_price",provider:"DexScreener",pairs_returned:pairs.length,reason:"The selected pair did not retain a positive numeric USD price."};
  const quoteId="dexscreener-"+token.network+"-"+String(best.pair_address)+"-"+retrievedAt.replace(/[:.]/g,"-");
  const eligible=best.liquidity_usd>=1000;
  const quality=qualityClass(best.liquidity_usd,best.volume_24h_usd);
  const evidence={quote_status:"received",quote_asset:"USD_REFERENCE",token_identity_verified:true,source_independent:false,source_classification:"market_data_aggregator_reference_not_independently_attested",provider:"DexScreener",chain_id:token.network,pair_address:best.pair_address,dex:best.dex,base_token_address:best.base_token_address,quote_token_address:best.quote_token_address,pair_url:best.pair_url,liquidity_usd:best.liquidity_usd,volume_24h_usd:best.volume_24h_usd,retrieved_at:retrievedAt,eligible_liquidity_threshold_usd:1000,post_launch_volume_threshold_usd:100,volume_gate:"post_launch_only",eligible_for_cross_check:eligible,quality_classification:quality,warning:"Market reference only; not an executable quote or independent attestation. Registry status remains received."};
  const registry=await save(registryRow(token,bestPrice,best.liquidity_usd,"DexScreener market reference",quoteId,retrievedAt,evidence));
  return {token:token.symbol,ok:true,status:"received",provider:"DexScreener",price_usd:bestPrice,liquidity_usd:best.liquidity_usd,volume_24h_usd:best.volume_24h_usd,pair_address:best.pair_address,dex:best.dex,pair_url:best.pair_url,pairs_matched:matches.length,eligible_for_cross_check:eligible,quality_classification:quality,registry};
 }catch(e){return {token:token.symbol,ok:false,status:"provider_or_registry_error",provider:"DexScreener",error:e instanceof Error?e.message:String(e)};}
}
function relationshipTokenId(pool:any, side:string){
 return String(pool?.relationships?.[side]?.data?.id??"");
}
function matchesTokenId(id:string,address:string,network:string){ return providerTokenIdMatches(id,address,network); }
async function inspectNbbGecko(retrievedAt:string){
 const token=TOKENS[1];
 try{
  const url="https://api.geckoterminal.com/api/v2/networks/robinhood/pools/"+NBB_POOL+"?include=base_token,quote_token";
  let body:any;
  try {
   body=await fetchJson(url,"GeckoTerminal");
  } catch(primaryError) {
   const fallbackUrl="https://api.geckoterminal.com/api/v2/networks/robinhood/tokens/"+NBB+"/pools?include=base_token,quote_token&page=1";
   let candidate:any=null, fallbackErrors:string[]=[];
   try {
    const listing:any=await fetchJson(fallbackUrl,"GeckoTerminal NBB token-pools fallback");
    candidate=(Array.isArray(listing?.data)?listing.data:[]).find((item:any)=>String(item?.attributes?.address??"").toLowerCase()===NBB_POOL)??null;
   } catch(e) { fallbackErrors.push(e instanceof Error?e.message:String(e)); }
   if(!candidate) {
    const searchUrl="https://api.geckoterminal.com/api/v2/search/pools?query="+encodeURIComponent(NBB_POOL);
    try {
     const searched:any=await fetchJson(searchUrl,"GeckoTerminal exact-pool search fallback");
     candidate=(Array.isArray(searched?.data)?searched.data:[]).find((item:any)=>String(item?.attributes?.address??"").toLowerCase()===NBB_POOL)??null;
    } catch(e) { fallbackErrors.push(e instanceof Error?e.message:String(e)); }
   }
   if(!candidate) throw new Error("Pool-detail endpoint failed ("+(primaryError instanceof Error?primaryError.message:String(primaryError))+"); token-pools and exact-address search fallbacks did not return the exact configured NBB/USDG pool. "+fallbackErrors.join(" | "));
   body={data:candidate};
  }
  const pool=body?.data;
  const attrs=pool?.attributes??{};
  const poolAddress=String(attrs.address??"").toLowerCase();
  const baseId=relationshipTokenId(pool,"base_token"), quoteId=relationshipTokenId(pool,"quote_token");
  const baseIsNbb=matchesTokenId(baseId,NBB,"robinhood"), quoteIsNbb=matchesTokenId(quoteId,NBB,"robinhood");
  const baseIsUsdg=matchesTokenId(baseId,USDG,"robinhood"), quoteIsUsdg=matchesTokenId(quoteId,USDG,"robinhood");
  if(poolAddress!==NBB_POOL || !((baseIsNbb&&quoteIsUsdg)||(quoteIsNbb&&baseIsUsdg))){
   return {token:"NBB",ok:false,status:"pool_identity_mismatch",provider:"GeckoTerminal",pool_address:attrs.address??null,base_token_id:baseId||null,quote_token_id:quoteId||null,reason:"The returned pool address and exact NBB/USDG token identities did not all match. No valuation was saved."};
  }
  const price=num(baseIsNbb?attrs.base_token_price_usd:attrs.quote_token_price_usd);
  const liquidity=num(attrs.reserve_in_usd)??0;
  const volume=num(attrs.volume_usd?.h24)??0;
  if(!price) return {token:"NBB",ok:false,status:"missing_positive_nbb_usd_price",provider:"GeckoTerminal",pool_address:poolAddress,reason:"Pool identity matched but GeckoTerminal did not return a positive USD price for NBB."};
  const sourceQuoteId="geckoterminal-robinhood-"+NBB_POOL+"-"+retrievedAt.replace(/[:.]/g,"-");
  const eligible=liquidity>=1000;
  const quality=qualityClass(liquidity,volume,attrs.transactions?.h24??null);
  const evidence={quote_status:"received",quote_asset:"USD_REFERENCE",token_identity_verified:true,source_independent:false,source_classification:"pool_aggregator_reference_not_independently_attested",provider:"GeckoTerminal",network:"robinhood",chain_id:RH,pool_address:poolAddress,pool_name:attrs.name??null,base_token_id:baseId,quote_token_id:quoteId,base_token_price_usd:attrs.base_token_price_usd??null,quote_token_price_usd:attrs.quote_token_price_usd??null,nbb_is_base_token:baseIsNbb,reserve_in_usd:attrs.reserve_in_usd??null,volume_24h_usd:attrs.volume_usd?.h24??null,transactions_24h:attrs.transactions?.h24??null,retrieved_at:retrievedAt,eligible_liquidity_threshold_usd:1000,post_launch_volume_threshold_usd:100,volume_gate:"post_launch_only",eligible_for_cross_check:eligible,quality_classification:quality,warning:"Pool reference only; pool reserves may be highly imbalanced. Not an executable quote or independent attestation. Registry status remains received."};
  const registry=await save(registryRow(token,price,liquidity,"GeckoTerminal NBB/USDG pool reference",sourceQuoteId,retrievedAt,evidence));
  return {token:"NBB",ok:true,status:"received",provider:"GeckoTerminal",price_usd:price,liquidity_usd:liquidity,volume_24h_usd:volume,pool_address:poolAddress,pool_name:attrs.name??null,base_token_id:baseId,quote_token_id:quoteId,nbb_is_base_token:baseIsNbb,eligible_for_cross_check:eligible,quality_classification:quality,registry};
 }catch(e){return {token:"NBB",ok:false,status:"provider_or_registry_error",provider:"GeckoTerminal",error:e instanceof Error?e.message:String(e)};}
}

async function inspectNbdGecko(retrievedAt:string){
 const token=TOKENS[0];
 const poolAddressExpected="3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
 try{
  const url="https://api.geckoterminal.com/api/v2/networks/solana/pools/"+poolAddressExpected+"?include=base_token,quote_token";
  const body:any=await fetchJson(url,"GeckoTerminal NBD");
  const pool=body?.data, attrs=pool?.attributes??{};
  const poolAddress=String(attrs.address??"");
  const baseId=relationshipTokenId(pool,"base_token"), quoteTokenId=relationshipTokenId(pool,"quote_token");
  const baseIsNbd=matchesTokenId(baseId,token.address,"solana"), quoteIsNbd=matchesTokenId(quoteTokenId,token.address,"solana");
  if(poolAddress!==poolAddressExpected || !(baseIsNbd||quoteIsNbd)){
   return {token:"NBD",ok:false,status:"pool_identity_mismatch",provider:"GeckoTerminal",pool_address:poolAddress||null,base_token_id:baseId||null,quote_token_id:quoteTokenId||null,expected_nbd_mint:token.address,reason:"The returned pool address and exact NBD mint did not both match. No valuation was saved."};
  }
  const price=num(baseIsNbd?attrs.base_token_price_usd:attrs.quote_token_price_usd);
  const liquidity=num(attrs.reserve_in_usd)??0, volume=num(attrs.volume_usd?.h24)??0;
  const txns=attrs.transactions?.h24??null;
  if(!price) return {token:"NBD",ok:false,status:"missing_positive_nbd_usd_price",provider:"GeckoTerminal",pool_address:poolAddress,reason:"Pool identity matched but GeckoTerminal returned no positive USD price for NBD."};
  const sourceQuoteId="geckoterminal-solana-"+poolAddress+"-"+retrievedAt.replace(/[:.]/g,"-");
  const eligible=liquidity>=1000;
  const quality=qualityClass(liquidity,volume,txns);
  const evidence={quote_status:"received",quote_asset:"USD_REFERENCE",token_identity_verified:true,source_independent:false,source_classification:"pool_aggregator_reference_not_independently_attested",provider:"GeckoTerminal",network:"solana",chain_id:SOL,pool_address:poolAddress,pool_name:attrs.name??null,base_token_id:baseId,quote_token_id:quoteTokenId,nbd_is_base_token:baseIsNbd,base_token_price_usd:attrs.base_token_price_usd??null,quote_token_price_usd:attrs.quote_token_price_usd??null,reserve_in_usd:attrs.reserve_in_usd??null,volume_24h_usd:attrs.volume_usd?.h24??null,transactions_24h:txns,retrieved_at:retrievedAt,eligible_liquidity_threshold_usd:1000,post_launch_volume_threshold_usd:100,volume_gate:"post_launch_only",eligible_for_cross_check:eligible,quality_classification:quality,warning:"Pool reference only; thin liquidity can make displayed price non-executable; 24h volume is informational before launch. Registry status remains received."};
  const registry=await save(registryRow(token,price,liquidity,"GeckoTerminal NBD Solana pool reference",sourceQuoteId,retrievedAt,evidence));
  return {token:"NBD",ok:true,status:"received",provider:"GeckoTerminal",price_usd:price,liquidity_usd:liquidity,volume_24h_usd:volume,transactions_24h:txns,pool_address:poolAddress,pool_name:attrs.name??null,base_token_id:baseId,quote_token_id:quoteTokenId,nbd_is_base_token:baseIsNbd,eligible_for_cross_check:eligible,quality_classification:quality,registry};
 }catch(e){return {token:"NBD",ok:false,status:"provider_or_registry_error",provider:"GeckoTerminal",error:e instanceof Error?e.message:String(e)};}
}

Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return reply({ok:false,error:"GET only",read_only:true},405);
 if(!BASE||!KEY)return reply({ok:false,error:"Backend credentials missing",read_only:true},503);
 const retrievedAt=new Date().toISOString();
 const results=await Promise.all([inspectDex(TOKENS[0],retrievedAt),inspectNbdGecko(retrievedAt),inspectNbbGecko(retrievedAt),inspectDex(TOKENS[2],retrievedAt)]);
 const successful=results.filter((r:any)=>r.ok).length;
 return reply({ok:successful>0,collector:"round-cycle-independent-market-reference-collector",version:12,providers:{NBD:["DexScreener","GeckoTerminal"],NBB:"GeckoTerminal",USDG:"DexScreener"},read_only:true,retrieved_at:retrievedAt,results,summary:{tokens_checked:3,market_references_recorded:successful,failed:results.length-successful},verification_status:"RECEIVED_NOT_VERIFIED",blockers:["GeckoTerminal and DexScreener are market-data references, not independent attestations.","Market prices are not executable six-leg quotes.","Thin or inactive pools are flagged; pre-launch cross-check threshold is $1,000 liquidity; $100 24h volume is post-launch only.","NBB pool token identities and pool address are checked exactly; pool imbalance still requires review.","USDG is not assumed to equal $1.00."],trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false},successful===0?502:200);
});