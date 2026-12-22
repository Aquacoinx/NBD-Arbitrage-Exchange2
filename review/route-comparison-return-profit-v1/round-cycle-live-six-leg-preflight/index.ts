/// <reference lib="deno.ns" />
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {encodeFunctionData,decodeFunctionResult,parseAbi} from "npm:viem@2.21.54";
const SOL=792703809,RH=4663,SW="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",RW="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168",NBB="0xfc786a3d29753aea901020c628e57354a1361690",CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b",RPC="https://rpc.mainnet.chain.robinhood.com";
const H={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const abi=parseAbi(["function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns(uint256 tokensOut)","function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function isNativeQuote() view returns(bool)","function pairToken() view returns(address)","function token() view returns(address)"]);
const erc=parseAbi(["function decimals() view returns(uint8)","function allowance(address owner,address spender) view returns(uint256)","function balanceOf(address account) view returns(uint256)"]);

function fees(v:any){return Array.isArray(v)?v:(v==null?[]:[v]);}
function normalize(id:string,provider:string,ic:number,oc:number,ia:string,oa:string,ir:string,oraw:string,rid:string|null,fee:any,extra:any={}){const at=new Date().toISOString(),valid=!!rid&&/^\d+$/.test(ir)&&/^\d+$/.test(oraw)&&BigInt(ir)>0n&&BigInt(oraw)>0n;return {id,provider,input_chain_id:ic,output_chain_id:oc,input_asset:ia,output_asset:oa,input_raw:ir,output_raw:oraw,input_decimals:ia===NBB?18:6,output_decimals:oa===NBB?18:6,quote_verified:valid,quoted_at:at,route_id:rid,fees:fees(fee),...extra};}
let lastJupiterRequestAt=0;
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function jup(input:string,output:string,amount:string,key:string,id:string){
 const u=new URL("https://api.jup.ag/swap/v2/order");u.searchParams.set("inputMint",input);u.searchParams.set("outputMint",output);u.searchParams.set("amount",amount);
 const h:Record<string,string>={};if(key)h["x-api-key"]=key;
 let r:Response|null=null,b:any={},retryCount=0,retryAfterSeconds:number|null=null;
 for(let attempt=0;attempt<3;attempt++){
  const gap=Math.max(0,500-(Date.now()-lastJupiterRequestAt));if(gap)await wait(gap);
  r=await fetch(u,{headers:h,signal:AbortSignal.timeout(20000)});lastJupiterRequestAt=Date.now();
  b=await r.json().catch(()=>({}));
  if(r.status!==429||attempt===2)break;
  const ra=r.headers.get("retry-after");const parsed=ra?Number(ra):NaN;
  retryAfterSeconds=Number.isFinite(parsed)&&parsed>=0?Math.min(parsed,8):null;
  const delay=retryAfterSeconds!==null?Math.max(500,retryAfterSeconds*1000):Math.min(4000,1000*(attempt+1));
  retryCount++;await wait(delay);
 }
 const out=b.outAmount==null?null:String(b.outAmount),rid=b.requestId??b.router??null;
 const q=normalize(id,"Jupiter",SOL,SOL,input,output,String(b.inAmount??amount),out??"0",rid,b.feeBps??b.platformFee,{http_status:r?.status??0,request_id:b.requestId??null,router:b.router??null,price_impact_pct:b.priceImpactPct??null,quote_found:!!r?.ok&&!!out,error:r?.ok?(out?null:(b.errorMessage??"No output amount")):String(b.error??"Jupiter request failed").slice(0,300),retry_count:retryCount,retry_after_seconds:retryAfterSeconds});
 q.quote_verified=!!(r?.ok&&out&&rid&&/^\d+$/.test(out)&&BigInt(out)>0n);return q;
}
function relayOut(b:any){const a=[b?.details?.currencyOut?.amount,b?.quote?.currencyOut?.amount,b?.details?.amountOut,b?.amountOut,...(b?.steps??[]).flatMap((s:any)=>(s?.items??[]).map((i:any)=>i?.data?.amountOut))];const x=a.find(v=>v!==null&&v!==undefined);return x===undefined?null:String(x);}
function inspectRelayCurrencies(root:any){
 const found:any[]=[];const seen=new Set<any>();
 const walk=(v:any,depth:number)=>{if(!v||typeof v!=="object"||depth>12||seen.has(v))return;seen.add(v);
  if(Array.isArray(v)){v.slice(0,30).forEach((x:any)=>walk(x,depth+1));return;}
  const chain=v.chainId??v.chain_id??v.chainID??null,address=v.address??v.mint??v.tokenAddress??v.token_address??v.currencyAddress??v.currency_address??null;
  if(chain!==null||address!==null)found.push({chainId:chain===null?null:Number(chain),address:address===null?null:String(address),symbol:v.symbol??v.ticker??null,decimals:v.decimals??v.tokenDecimals??v.token_decimals??null});
  for(const x of Object.values(v))walk(x,depth+1);
 };walk(root,0);return found;
}
function relayAmountOut(b:any){const values=[b?.details?.currencyOut?.amount,b?.quote?.currencyOut?.amount,b?.details?.amountOut,b?.amountOut,...(Array.isArray(b?.steps)?b.steps.flatMap((s:any)=>(s?.items??[]).map((i:any)=>i?.data?.amountOut)):[])];const x=values.find(v=>v!==null&&v!==undefined);return x===undefined?null:String(x);}
async function relay(oc:number,dc:number,user:string,recipient:string,ia:string,oa:string,amount:string,key:string,id:string){
 if(!key)throw new Error("RELAY_API_KEY secret missing");
 const r=await fetch("https://api.relay.link/quote/v3",{method:"POST",headers:{"content-type":"application/json","accept":"application/json","x-api-key":key},body:JSON.stringify({user,recipient,originChainId:oc,destinationChainId:dc,originCurrency:ia,destinationCurrency:oa,amount,tradeType:"EXACT_INPUT"}),signal:AbortSignal.timeout(25000)});
 const b:any=await r.json().catch(()=>({})),out=relayAmountOut(b),currencies=inspectRelayCurrencies(b);
 const matched=currencies.find((x:any)=>x.chainId===dc&&String(x.address??"").toLowerCase()===oa.toLowerCase());
 const rid=b.requestId??b.quoteId??null,steps=Array.isArray(b.steps)?b.steps.length:0;
 const q=normalize(id,"Relay",oc,dc,ia,oa,amount,out??"0",rid,b.fees??b.details?.fees,{http_status:r.status,request_id:rid,steps_found:steps,
  reported_output_currency:matched?{chainId:matched.chainId,address:matched.address,symbol:matched.symbol,decimals:matched.decimals}:null,
  reported_currency_candidates:currencies.slice(0,20),relay_party_identity:{requested_user:user,requested_recipient:recipient,reported_sender:b?.details?.sender??null,reported_recipient:b?.details?.recipient??null},
  relay_fee_semantics:"Relay quote fee components are reflected in quoted output; do not deduct again.",fee_currency:b?.fees?.currency??null,fee_sponsorship:b?.feeSponsorship??null,origin_gas:b?.originGas??null,origin_gas_status:b?.originGas?"SEPARATELY_REPORTED":"NOT_RETURNED_ZERO_OR_SOLVER_PAID_UNKNOWN",time_estimate_seconds:b?.details?.timeEstimate??null,quote_expiry:null,
  quote_found:r.ok&&steps>0&&!!out,error:r.ok?(out?null:"Relay v3 response did not expose a recognized output amount."):String(b.message??b.error?.message??"Relay v3 quote failed").slice(0,300)});
 q.output_token_identity_verified=!!matched;
 q.relay_party_identity_verified=!!b?.details?.sender&&!!b?.details?.recipient&&String(b.details.sender).toLowerCase()===user.toLowerCase()&&String(b.details.recipient).toLowerCase()===recipient.toLowerCase();
 q.quote_verified=!!(r.ok&&steps>0&&out&&rid&&/^\d+$/.test(out)&&BigInt(out)>0n&&matched);
 if(r.ok&&out&&!matched)q.error="Relay v3 destination token identity did not match the requested chain and address.";
 return q;
}
async function rpc(m:string,p:any[]){const r=await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:m,params:p}),signal:AbortSignal.timeout(20000)});const b:any=await r.json().catch((e:any)=>({parse_error:String(e)}));if(!r.ok||b.error){const er=b.error??{};const tx=p?.[0]??{};throw new Error(JSON.stringify({rpc_method:m,http_status:r.status,rpc_code:er.code??null,rpc_message:er.message??"RH RPC failure",rpc_data:er.data??null,call_to:tx.to??null,call_from:tx.from??null,call_selector:typeof tx.data==="string"?tx.data.slice(0,10):null,block_tag:p?.[1]??null}));}return b.result;}
async function call(to:string,data:string,from?:string){return rpc("eth_call",[from?{to,data,from}:{to,data},"latest"]);}
async function dec(a:string){return Number(BigInt(await call(a,encodeFunctionData({abi:erc,functionName:"decimals"}))));}
function response(x:any,status=200){return new Response(JSON.stringify(x),{status,headers:H});}
function relayFeeDiagnostics(legs:any[]){
 const relayLegs=legs.filter(q=>q.provider==="Relay");
 const byLeg=relayLegs.map(q=>{
  const root=Array.isArray(q.fees)?(q.fees[0]??{}):(q.fees??{});
  const currency=root.currency??q.fee_currency??null;
  const categories=["swap","execution","platform","app"];
  const disclosed=categories.flatMap((category:string)=>{
   const v=root[category];if(!v||typeof v!=="object")return [];
   return [{category,currency:currency?{chain_id:currency.chainId??null,address:currency.address??null,symbol:currency.symbol??null,decimals:currency.decimals??null}:null,amount:v.amountFormatted??v.amount??null,amount_usd:v.usd??v.amountUsd??null}];
  });
  const totalUsd=disclosed.reduce((sum:number,v:any)=>sum+(Number(v.amount_usd)||0),0);
  const sponsorship=q.fee_sponsorship??null;
  const sponsorshipSummary=sponsorship?{
   quoted_user_pays_total:sponsorship.quoted?.userPaysTotal??null,
   quoted_sponsored_total:sponsorship.quoted?.sponsoredTotal??null,
   actual_user_pays_total:sponsorship.actual?.userPaysTotal??null,
   actual_sponsored_total:sponsorship.actual?.sponsoredTotal??null,
   selected_components:sponsorship.actual?.selectedComponents??sponsorship.quoted?.selectedComponents??null
  }:null;
  const gas=q.origin_gas??null;
  return {leg_id:q.id,fee_currency:currency?{chain_id:currency.chainId??null,address:currency.address??null,symbol:currency.symbol??null,decimals:currency.decimals??null}:null,disclosed_fee_items:disclosed,quote_included_fee_components_usd:totalUsd.toFixed(6),sponsorship:sponsorshipSummary,origin_gas:gas?{currency:gas.currency??null,amount_raw:gas.amount??null,amount_formatted:gas.amountFormatted??null,amount_usd:gas.amountUsd??null,accounting:"separate origin gas when reported"}:{status:q.origin_gas_status??"NOT_RETURNED_ZERO_OR_SOLVER_PAID_UNKNOWN"},warning:"Swap/execution/platform/app fee components are quote-included and must not be deducted twice. Sponsorship totals are a payer split, not additional fees. Separately reported origin gas is counted once only after confirming it is not sponsor-paid."};
 });
 const total=byLeg.reduce((sum:number,q:any)=>sum+Number(q.quote_included_fee_components_usd),0);
 return {legs:byLeg,quote_included_fee_components_usd:total.toFixed(6),counted_against_cycle_pnl:false,warning:"Relay fee components are shown for reconciliation only because their economic effect is already reflected in quoted output. Origin gas and sponsorship payer split remain separate evidence; no additional fee is deducted here."};
}

function formatUnitsRaw(raw:string,decimals:number){const n=BigInt(raw),negative=n<0n,abs=negative?-n:n,base=10n**BigInt(decimals),whole=abs/base,frac=(abs%base).toString().padStart(decimals,"0").replace(/0+$/,"");return (negative?"-":"")+whole.toString()+(frac?"."+frac:"");}

function parseNbd6(v:string){if(!/^\d+(\.\d{1,6})?$/.test(v))return 0n;const [w,f=""]=v.split(".");return BigInt(w)*1000000n+BigInt((f+"000000").slice(0,6));}
async function centralWalletTopup(baseNbdRaw:string,startUsdcRaw:string,key:string,targetProfitBps:number=200){
 return {topup:0n,finalQuote:null,opportunity:null,diagnostics:{status:"platform_subsidy_sizing_disabled",reason:"Platform inventory must not be added to manufacture a participant profit target. The six-leg route must stand on its own economics; any future support subsidy requires a separately approved budget and positive system net after all verified costs.",central_wallet_topup_nbd:"0",topup_sizing_performed:false,topup_is_platform_subsidy:false}};
 const url=Deno.env.get("SUPABASE_URL")??"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!url||!service)return {topup:0n,finalQuote:null,opportunity:null,diagnostics:{status:"capacity_check_unavailable",reason:"Supabase service credentials missing"}};
 try{
  const admin=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
  if(!admin)throw new Error("NBD_ADMIN_PASSWORD missing; cannot refresh sellability valuation inside preflight");
  const balanceResponse=await fetch(url+"/functions/v1/central-wallet-nbd-balance-refresh",{method:"POST",headers:{"content-type":"application/json","x-admin-password":admin},body:"{}",signal:AbortSignal.timeout(25000)});
  const balanceBody:any=await balanceResponse.json().catch(()=>null);
  if(!balanceResponse.ok||balanceBody?.ok!==true)throw new Error("Fresh central-wallet balance refresh failed: "+JSON.stringify(balanceBody).slice(0,500));
  const valuationResponse=await fetch(url+"/functions/v1/central-wallet-sell-valuation",{method:"POST",headers:{"content-type":"application/json","x-admin-password":admin},body:"{}",signal:AbortSignal.timeout(45000)});
  const valuationBody:any=await valuationResponse.json().catch(()=>null);
  const freshNbd=Array.isArray(valuationBody?.results)?valuationBody.results.find((x:any)=>x.chain==="solana"&&String(x.token??"").toUpperCase()==="NBD"):null;
  if(!valuationResponse.ok||valuationBody?.ok!==true||freshNbd?.status!=="verified"||!freshNbd?.expires_at||Date.parse(freshNbd.expires_at)<=Date.now()+5000)throw new Error("Fresh NBD sellability valuation unavailable: "+JSON.stringify(freshNbd??valuationBody).slice(0,700));
  const r=await fetch(url+"/rest/v1/rpc/get_verified_nbd_topup_capacity",{method:"POST",headers:{apikey:service,Authorization:"Bearer "+service,"Content-Type":"application/json"},body:"{}",signal:AbortSignal.timeout(15000)});
  const body:any=await r.json().catch(()=>null);if(!r.ok||!body)throw new Error("Verified central-wallet capacity RPC failed");
  const cap=Array.isArray(body)?body[0]:body;
  if(!cap?.topup_available)return {topup:0n,finalQuote:null,opportunity:null,diagnostics:{status:"capacity_unavailable",capacity:cap,central_wallet_topup_nbd:"0"}};
  const free=parseNbd6(String(cap.free_nbd_amount??"0"));if(free<=0n)return {topup:0n,finalQuote:null,opportunity:null,diagnostics:{status:"no_free_verified_nbd",capacity:cap,central_wallet_topup_nbd:"0"}};
  const start=BigInt(startUsdcRaw),min=(start*BigInt(10000+targetProfitBps)+9999n)/10000n,max=(start*10500n)/10000n;
  let lo=0n,hi=free,best:any=null,probes=0;
  for(let i=0;i<20&&lo<=hi;i++){
   const mid=(lo+hi)/2n,q=await jup(NBD,USDC,(BigInt(baseNbdRaw)+mid).toString(),key,"central_wallet_topup_sizing");probes++;
   if(!q.quote_verified)throw new Error("Top-up sizing Jupiter quote failed verification: "+JSON.stringify({http_status:q.http_status,request_id:q.request_id,router:q.router,quote_found:q.quote_found,output_raw:q.output_raw,error:q.error,route_id:q.route_id,amount_raw:(BigInt(baseNbdRaw)+mid).toString(),capacity_free_nbd:formatUnitsRaw(free.toString(),6)}).slice(0,1200));
   if(BigInt(q.output_raw)>=min){best={amount:mid,quote:q};if(mid===0n)break;hi=mid-1n;}else lo=mid+1n;
  }
  if(!best||BigInt(best.quote.output_raw)>max)return {topup:0n,finalQuote:null,opportunity:null,diagnostics:{status:"central_wallet_capacity_cannot_meet_2_to_5_percent_target",capacity:cap,minimum_target_usdc:formatUnitsRaw(min.toString(),6),maximum_target_usdc:formatUnitsRaw(max.toString(),6),max_available_topup_nbd:formatUnitsRaw(free.toString(),6),quote_probes:probes,central_wallet_topup_nbd:"0"}};
  const opportunity=best.amount>0n?await jup(NBD,USDC,best.amount.toString(),key,"central_wallet_topup_opportunity_cost"):null;
  if(!cap.valuation_expiry_at||Date.parse(cap.valuation_expiry_at)<=Date.now()+2000)throw new Error("Fresh NBD sellability valuation expired during top-up sizing; rerun preflight");
  return {topup:best.amount,finalQuote:best.quote,opportunity:opportunity?.quote_verified?opportunity:null,diagnostics:{status:"topup_sized_for_participant_target",capacity:cap,central_wallet_topup_raw:best.amount.toString(),central_wallet_topup_nbd:formatUnitsRaw(best.amount.toString(),6),participant_target_min_usdc:formatUnitsRaw(min.toString(),6),participant_target_max_usdc:formatUnitsRaw(max.toString(),6),participant_target_profit_bps:targetProfitBps,participant_final_quote_includes_topup:true,quote_probes:probes,topup_is_platform_subsidy:true,profit_not_guaranteed:true}};
 }catch(e){return {topup:0n,finalQuote:null,opportunity:null,diagnostics:{status:"capacity_or_sizing_check_failed",reason:String(e),central_wallet_topup_nbd:"0"}};}
}


async function refreshMarketReferenceCollector(){
 return {ok:false,status:"not_called",reason:"Candidate preflight does not invoke the market-reference collector because that function writes observations; it only reads the existing snapshot.",read_only:true};
}

async function loadMarketReferenceSnapshot(){
 const url=Deno.env.get("SUPABASE_URL")??"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!url||!service)return {ok:false,status:"unavailable",reason:"Supabase server credentials missing",read_only:true};
 const endpoint=url+"/rest/v1/rpc/get_latest_route_market_reference_snapshot";
 const r=await fetch(endpoint,{method:"POST",headers:{apikey:service,Authorization:"Bearer "+service,"Content-Type":"application/json",Accept:"application/json"},body:"{}",signal:AbortSignal.timeout(12000)});
 const rawBody=await r.text();
 let rows:any=null;try{rows=JSON.parse(rawBody);}catch{}
 if(!r.ok||!Array.isArray(rows))return {ok:false,status:"unavailable",http_status:r.status,response_detail:String(typeof rows==="string"?rows:JSON.stringify(rows??rawBody)).slice(0,500),read_only:true};
 const expected=[
  {symbol:"NBD",chain:SOL,address:NBD.toLowerCase()},
  {symbol:"NBB",chain:RH,address:NBB.toLowerCase()},
  {symbol:"USDG",chain:RH,address:USDG.toLowerCase()}
 ];
 const selected:any[]=[];
 for(const t of expected){
  const matches=rows.filter((x:any)=>Number(x.chain_id)===t.chain&&String(x.token_address??"").toLowerCase()===t.address&&x.status!=="rejected");
  const bySource=new Map<string,any>();
  for(const x of matches){const k=String(x.source??"unknown");if(!bySource.has(k))bySource.set(k,x);}
  for(const x of bySource.values()){
   const e=x.verification_evidence??{},observed=Date.parse(x.observed_at??""),expires=Date.parse(x.expires_at??"");
   const age=Number.isFinite(observed)?Math.max(0,Math.floor((Date.now()-observed)/1000)):null;
   const fresh=Number.isFinite(expires)&&expires>Date.now();
   selected.push({token:t.symbol,chain_id:Number(x.chain_id),token_address:x.token_address,price_usd:x.price_usd,liquidity_usd:x.liquidity_usd??e.liquidity_usd??e.reserve_in_usd??null,volume_24h_usd:e.volume_24h_usd??null,source:x.source,source_quote_id:x.source_quote_id,observed_at:x.observed_at,expires_at:x.expires_at,age_seconds:age,is_fresh:fresh,status:x.status,verification_method:x.verification_method,is_independently_verified:x.status==="verified"&&x.verification_method==="independent_market_quote_verifier",quality_classification:e.quality_classification??"UNKNOWN",eligible_for_cross_check:e.eligible_for_cross_check===true,transactions_24h:e.transactions_24h??null,source_independent:e.source_independent===true,token_identity_verified:e.token_identity_verified===true});
  }
 }
 const blockers:string[]=[];
 if(!selected.length)blockers.push("No market-reference registry rows were returned for configured route tokens.");
 for(const t of expected){if(!selected.some(x=>x.token===t.symbol&&x.is_fresh))blockers.push(t.symbol+" has no fresh market-reference observation.");}
 if(selected.some(x=>x.token==="NBD"&&!x.eligible_for_cross_check))blockers.push("NBD market reference is below cross-check activity thresholds.");if(selected.some(x=>x.token==="NBB"&&Number(x.volume_24h_usd??0)<=0))blockers.push("NBB reference pool reports zero 24h volume; displayed price is not evidence of executable liquidity.");
 return {ok:true,status:"reference_snapshot_only",read_only:true,independent_attestation:false,executable_quotes:false,checked_at:new Date().toISOString(),minimum_liquidity_usd:1000,minimum_volume_24h_usd:100,observations:selected,blockers};
}


function buildCostAudit(legs:any[],startUsdcRaw:string,finalUsdcRaw:string,relayDiagnostics:any[],observations:any[],marketStatus:string){
 const relayById=new Map(relayDiagnostics.map((x:any)=>[x.leg_id,x]));
 const prices:any={USDC:1,USDT:1},priceEvidence:any={USDC:{method:"USD stablecoin reference assumption"},USDT:{method:"USD stablecoin reference assumption"}};
 for(const token of ["NBD","NBB","USDG"]){
  const rows=(Array.isArray(observations)?observations:[]).filter((x:any)=>x?.token===token&&Number(x?.price_usd)>0);
  const vals=rows.map((x:any)=>Number(x.price_usd)).filter((x:number)=>Number.isFinite(x)&&x>0).sort((a:number,b:number)=>a-b);
  if(vals.length){prices[token]=vals.length%2?vals[(vals.length-1)/2]:(vals[vals.length/2-1]+vals[vals.length/2])/2;priceEvidence[token]={method:"median of available market-reference prices",observations:rows.map((x:any)=>({source:x.source,price_usd:x.price_usd,is_fresh:x.is_fresh===true,is_independently_verified:x.is_independently_verified===true,age_seconds:x.age_seconds,source_quote_id:x.source_quote_id}))};}
 }
 const rows=legs.map((q:any)=>{
  const disclosed:any[]=[];
  if(q.provider==="Relay"){const d:any=relayById.get(q.id);for(const f of d?.disclosed_fee_items??[])disclosed.push({...f,classification:"PROVIDER_DISCLOSED_SEMANTICS_UNCONFIRMED"});}
  else if(q.provider==="Jupiter"){for(const f of q.fees??[])disclosed.push({raw_fee_field:f,currency:null,amount:null,amount_usd:null,classification:"UNPARSED_PROVIDER_FEE_FIELD"});}
  else if(q.provider==="Pons eth_call")disclosed.push({classification:"NO_FEE_ITEMIZATION_RETURNED",amount_usd:null});
  const it=String(q.input_asset??"").toUpperCase(),ot=String(q.output_asset??"").toUpperCase();
  const ia=Number(formatUnitsRaw(q.input_raw,q.input_decimals)),oa=Number(formatUnitsRaw(q.output_raw,q.output_decimals));
  const ip=prices[it]??null,op=prices[ot]??null,iv=ip===null?null:ia*ip,ov=op===null?null:oa*op,diff=iv===null||ov===null?null:iv-ov;
  const pct=0;
  return {leg_id:q.id,provider:q.provider,input_asset:q.input_asset,input_amount:formatUnitsRaw(q.input_raw,q.input_decimals),input_amount_raw:q.input_raw,input_decimals:q.input_decimals,output_asset:q.output_asset,output_amount:formatUnitsRaw(q.output_raw,q.output_decimals),output_amount_raw:q.output_raw,output_decimals:q.output_decimals,reference_input_price_usd:ip,reference_output_price_usd:op,reference_input_value_usd:iv===null?null:iv.toFixed(8),reference_output_value_usd:ov===null?null:ov.toFixed(8),indicative_mark_to_market_difference_usd:diff===null?null:diff.toFixed(8),indicative_mark_to_market_loss_usd:diff===null?null:Math.max(0,diff).toFixed(8),user_stated_output_token_fee_assumption_pct:null,assumed_fee_amount_output_tokens:"0",assumed_fee_value_usd:null,fee_assumption_note:"No blanket 2% NBD or 4% NBB token fee is applied. The 2% assumption belongs to Jupiter USDC↔NBD legs and the 4% assumption belongs to Pons USDG↔NBB legs; actual provider fee evidence is reconciled separately.",quote_id:q.route_id??q.request_id??null,quote_time:q.quoted_at??null,quote_verified:q.quote_verified===true,disclosed_fee_items:disclosed,fee_inclusion_in_quote:"UNKNOWN_NOT_ADDED_AGAIN",cost_confirmation:"UNCONFIRMED"};
 });
 const delta=BigInt(finalUsdcRaw)-BigInt(startUsdcRaw);
 return {status:"PER_LEG_REFERENCE_VALUE_AUDIT_NOT_REALIZED_PNL",comparable_start_asset:"USDC",starting_usdc:formatUnitsRaw(startUsdcRaw,6),quoted_final_usdc:formatUnitsRaw(finalUsdcRaw,6),quoted_difference_usdc:formatUnitsRaw(delta.toString(),6),quote_difference_is_not_confirmed_profit:true,market_reference_status:marketStatus,reference_prices_usd:prices,reference_price_evidence:priceEvidence,legs:rows,relay_disclosed_fee_summary:relayDiagnostics,token_fee_assumptions:{NBD_output_transfer_fee_pct:null,NBB_output_transfer_fee_pct:null,source:"none",counted_against_cycle_pnl:false,reason:"No assumed token fee percentages are applied; only independently verified actual charges may be included."},separately_deducted_fees_usd:"0",reason_no_fee_deduction:"Provider and token fee inclusion semantics are not independently confirmed, so no second deduction is applied.",unresolved_cost_categories:["Jupiter fee-field meaning and inclusion","Relay fee inclusion and settlement currency","Pons execution gas and curve transaction costs","wallet/network gas on all legs","bridge/relayer settlement and failure/refund costs","slippage between quote and execution","quote expiry and block movement","Jupiter USDC↔NBD 2% fee amount and inclusion semantics","Pons USDG↔NBB 4% fee amount and inclusion semantics","Relay NBD↔NBB fee, sponsorship and origin-gas costs","internal bridge two-sided inventory capacity and rebalancing/settlement costs"],all_in_costs_confirmed:false,read_only:true,execution_authorized:false};
}


async function ponsV3RouteQuote(direction:"NBB_TO_USDG"|"USDG_TO_NBB",inputRaw:string,slippageBps:number,id:string){
 const base=Deno.env.get("SUPABASE_URL")??"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!base||!service)throw new Error("Supabase service configuration missing for internal Pons V3 quote call.");
 const amount=direction==="NBB_TO_USDG"?formatUnitsRaw(inputRaw,18):formatUnitsRaw(inputRaw,6);
 const param=direction==="NBB_TO_USDG"?"nbb_amount":"usdg_amount";
 const endpoint=base+"/functions/v1/pons-v3-usdg-nbb-route-quote?"+param+"="+encodeURIComponent(amount);
 const r=await fetch(endpoint,{method:"GET",headers:{apikey:service,Authorization:"Bearer "+service,Accept:"application/json"},signal:AbortSignal.timeout(35000)});
 const raw=await r.text();let body:any=null;try{body=JSON.parse(raw);}catch{}
 if(!r.ok||body?.ok!==true)throw new Error("Pons V3 quote service failed ("+r.status+"): "+String(raw).slice(0,500));
 if(Number(body.chain_id)!==RH||body.pool_identity_verified!==true)throw new Error("Pons V3 chain or pool identity verification failed.");
 const selected=direction==="NBB_TO_USDG"?body.quotes?.nbb_to_usdg:body.quotes?.usdg_to_nbb;
 if(selected?.ok!==true)throw new Error("Pons V3 "+direction+" route unavailable: "+String(selected?.error??"No verified quote."));
 const outputRaw=String(direction==="NBB_TO_USDG"?selected.output_usdg_raw:selected.output_nbb_raw);
 if(!/^[1-9]\d*$/.test(inputRaw)||!/^[1-9]\d*$/.test(outputRaw))throw new Error("Pons V3 returned invalid raw input/output amounts.");
 const block=String(body.observed_block??"");
 if(!/^\d+$/.test(block))throw new Error("Pons V3 quote is missing its observed Robinhood block.");
 const minOutput=(BigInt(outputRaw)*BigInt(10000-slippageBps))/10000n;
 if(minOutput<=0n)throw new Error("Pons V3 slippage-protected minimum output rounded to zero.");
 const inputAsset=direction==="NBB_TO_USDG"?NBB:USDG,outputAsset=direction==="NBB_TO_USDG"?USDG:NBB;
 const route=direction==="NBB_TO_USDG"?["NBB","WETH","USDG"]:["USDG","WETH","NBB"];
 const first=selected.first_hop??{},second=selected.second_hop??{};
 const q=normalize(id,"Pons V3 Quoter",RH,RH,inputAsset,outputAsset,inputRaw,outputRaw,
   "pons-v3:"+block+":"+direction,[],{
    quote_found:true,observed_block:block,route_path:route,
    pool_factory:body.factory,pool_fee_tier:body.fee_tier,
    pool_identity_verified:true,hop_quotes:[first,second],
    min_output_raw:minOutput.toString(),quoted_output_raw:outputRaw,
    pons_slippage_bps:slippageBps,minimum_output_calculated:true,
    minimum_output_enforced_on_chain:false,diagnostic_only:true
   });
 q.quote_verified=true;
 return q;
}


async function internalConversionDiagnostic(direction:"NBD_TO_NBB"|"NBB_TO_NBD",inputRaw:string,inputDecimals:number){
 const base=Deno.env.get("SUPABASE_URL")??"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!base||!service)return {ok:false,direction,input_raw:inputRaw,blocker:"internal_quote_service_credentials_missing"};
 const amount=formatUnitsRaw(inputRaw,inputDecimals);
 const u=new URL(base+"/functions/v1/nbd-nbb-internal-conversion-quote");
 u.searchParams.set("direction",direction);u.searchParams.set("amount",amount);
 const r=await fetch(u,{method:"GET",headers:{apikey:service,Authorization:"Bearer "+service,Accept:"application/json"},signal:AbortSignal.timeout(25000)});
 const raw=await r.text();let body:any=null;try{body=JSON.parse(raw)}catch{}
 if(!r.ok||body?.ok!==true)return {ok:false,direction,input_raw:inputRaw,http_status:r.status,blocker:"internal_quote_request_failed",detail:String(raw).slice(0,400)};
 const q=body.indicative_quote??{};
 const outputSymbol=direction==="NBD_TO_NBB"?"NBB":"NBD";
 const inputSymbol=direction==="NBD_TO_NBB"?"NBD":"NBB";

 const sourceInventory=body.inventory?.[inputSymbol]??null,targetInventory=body.inventory?.[outputSymbol]??null;
 const sourceFree=Number(sourceInventory?.free??0),targetFree=Number(targetInventory?.free??0);
 const sourceCapacityVerified=sourceInventory?.verified===true&&Number.isFinite(sourceFree)&&sourceFree>=Number(amount);
 const targetCapacityVerified=targetInventory?.verified===true&&Number.isFinite(targetFree)&&targetFree>=Number(q.gross_output??0);
 return {ok:true,direction,input_raw:inputRaw,input_amount:amount,output_raw:null,
  output_amount:q.gross_output??null,output_amount_is_approximate_number:true,output_amount_basis:"gross_reference_price_conversion_before_bridge_rebalancing_costs",quote_type:q.quote_type??null,quote_available:body.quote_available===true,
  bridge_model:"prefunded_two_sided_inventory_exchange_with_separate_rebalancing",source_inventory:sourceInventory,target_inventory:targetInventory,source_capacity_verified:sourceCapacityVerified,target_capacity_verified:targetCapacityVerified,
  inventory:body.inventory??null,market_references:body.market_references??null,
  legacy_fee_assumptions_ignored:{NBD_output_fee_percent:body.fee_assumptions?.NBD_output_fee_percent??null,NBB_output_fee_percent:body.fee_assumptions?.NBB_output_fee_percent??null,reason:"These are not NBD↔NBB bridge charges. The 2% assumption belongs to Jupiter USDC↔NBD swaps and the 4% assumption belongs to Pons USDG↔NBB swaps."},
  bridge_rebalancing_costs_verified:false,bridge_rebalancing_costs_usd:null,eligible:false,
  blockers:[...(body.blockers??[]),"internal_bridge_requires_verified_free_inventory_on_both_sides","internal_bridge_rebalancing_and_settlement_costs_not_verified","internal_quote_is_reference_only_not_executable"]};
}
async function roundTripEvidenceGate(roundTripKey:string){
 const base=Deno.env.get("SUPABASE_URL")??"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!base||!service)return {ok:false,round_trip_rows:0,settlement_rows:0,reward_eligible:false,blockers:["accounting_read_credentials_missing"]};
 const headers={apikey:service,Authorization:"Bearer "+service,Accept:"application/json","Accept-Profile":"arbitrage"};
 try{
  const accountUrl=new URL(base+"/rest/v1/round_trip_accounting");
  accountUrl.searchParams.set("select","id,round_trip_key,cycle_1_id,cycle_2_id,status,usdg_link_amount,start_usdc_amount,end_usdc_amount,total_cost_usd,net_pnl_usd,pnl_valuation_source,settled_at");
  accountUrl.searchParams.set("round_trip_key","eq."+roundTripKey);
  accountUrl.searchParams.set("limit","1");
  const ar=await fetch(accountUrl,{headers,signal:AbortSignal.timeout(12000)});
  const roundTrips:any=await ar.json().catch(()=>null);
  if(!ar.ok||!Array.isArray(roundTrips))throw new Error("Round-trip accounting read failed: "+ar.status);
  if(!roundTrips.length)return {ok:true,round_trip_rows:0,settlement_rows:0,reward_eligible:false,blockers:["matching_round_trip_accounting_record_missing"],matching_round_trip_key:roundTripKey};
  const accounting=roundTrips[0],cycleIds=[accounting.cycle_1_id,accounting.cycle_2_id].filter(Boolean);
  if(cycleIds.length!==2)return {ok:true,round_trip_rows:1,settlement_rows:0,reward_eligible:false,accounting,blockers:["two_cycle_accounting_link_missing"]};
  const settlementUrl=new URL(base+"/rest/v1/settlement_reconciliation");
  settlementUrl.searchParams.set("select","id,cycle_id,leg_id,chain,tx_hash,evidence_source,block_reference,confirmations,chain_confirmed,expected_input,actual_input,expected_output,actual_output,actual_network_fee_usd,reconciliation_status");
  settlementUrl.searchParams.set("cycle_id","in.("+cycleIds.join(",")+")");
  settlementUrl.searchParams.set("limit","100");
  const sr=await fetch(settlementUrl,{headers,signal:AbortSignal.timeout(12000)});
  const settlements:any=await sr.json().catch(()=>null);
  if(!sr.ok||!Array.isArray(settlements))throw new Error("Settlement reconciliation read failed: "+sr.status);
  const blockers:string[]=[];
  if(accounting.status!=="settled"||!accounting.settled_at)blockers.push("matching_round_trip_not_settled");
  if(!(Number(accounting.net_pnl_usd)>0))blockers.push("matching_round_trip_realized_net_pnl_not_positive");
  if(!accounting.pnl_valuation_source)blockers.push("matching_round_trip_pnl_valuation_source_missing");
  if(settlements.length===0)blockers.push("matching_cycle_settlement_receipts_missing");
  if(settlements.some((x:any)=>x.chain_confirmed!==true||x.reconciliation_status!=="reconciled"||!x.tx_hash||!x.block_reference))blockers.push("matching_cycle_settlements_not_fully_reconciled");
  const cycleCoverage=new Set(settlements.map((x:any)=>x.cycle_id));
  if(cycleIds.some((id:string)=>!cycleCoverage.has(id)))blockers.push("one_or_more_cycles_have_no_settlement_receipt");
  return {ok:true,round_trip_rows:1,settlement_rows:settlements.length,settlements_reconciled:!blockers.some(x=>x.includes("settlement")||x.includes("cycle_have_no")),round_trips_settled_profitable:accounting.status==="settled"&&!!accounting.settled_at&&Number(accounting.net_pnl_usd)>0,reward_eligible:blockers.length===0,accounting,settlements,reward_funding_source:"matching_verified_realized_round_trip_net_pnl_only",blockers};
 }catch(e){return {ok:false,round_trip_rows:0,settlement_rows:0,reward_eligible:false,blockers:[e instanceof Error?e.message:String(e)]};}
}
function compareConversionRoutes(relayEntry:any,relayReturn:any,internalEntry:any,internalReturn:any,market:any){
 const relay=(q:any,direction:string)=>({route:"relay",direction,input_raw:q?.input_raw??null,output_raw:q?.output_raw??null,
  input_identity_verified:q?.quote_verified===true&&q?.relay_party_identity_verified===true,
  output_identity_verified:q?.quote_verified===true&&!!q?.reported_output_currency,
  fee_inclusion_verified:false,sponsorship_semantics_verified:false,eligible:false,
  blockers:["relay_fee_and_sponsorship_semantics_not_verified","relay_origin_gas_cost_not_independently_valued"]});
 const internal=(q:any,direction:string)=>({route:"internal_inventory_bridge",direction,input_raw:q?.input_raw??null,output_amount_estimate:q?.output_amount??null,
  exact_input_comparable:!!q?.input_raw,source_inventory_verified:q?.source_capacity_verified===true,target_inventory_verified:q?.target_capacity_verified===true,
  bridge_rebalancing_costs_verified:q?.bridge_rebalancing_costs_verified===true,eligible:false,
  bridge_model:"prefunded_two_sided_inventory_exchange_with_separate_rebalancing",legacy_jupiter_pons_fee_assumptions_applied:false,
  blockers:q?.blockers??["internal_bridge_quote_unavailable","two_sided_inventory_and_rebalancing_costs_not_verified"]});
 const candidates=[relay(relayEntry,"NBD_TO_NBB"),internal(internalEntry,"NBD_TO_NBB"),relay(relayReturn,"NBB_TO_NBD"),internal(internalReturn,"NBB_TO_NBD")];
 return {status:"DIAGNOSTIC_BOTH_ROUTES_NOT_YET_ELIGIBLE",comparison_basis:"same exact raw input amount within each direction; no NBD/NBB unit parity assumed",directions:{
  NBD_TO_NBB:{same_input_raw:!!relayEntry&&!!internalEntry&&relayEntry.input_raw===internalEntry.input_raw,relay:candidates[0],internal:candidates[1]},
  NBB_TO_NBD:{same_input_raw:!!relayReturn&&!!internalReturn&&relayReturn.input_raw===internalReturn.input_raw,relay:candidates[2],internal:candidates[3]}},
  selected_route:null,selection_allowed:false,blockers:["no_route_has_verified_all_in_costs_and_independent_output_value","internal_bridge_inventory_and_rebalancing_costs_not_verified","relay_quote_v3_fee_inclusion_and_sponsorship_semantics_unconfirmed"]};
}

Deno.serve(async(req:Request)=>{if(req.method==="OPTIONS")return new Response("ok",{headers:H});if(req.method!=="GET")return response({ok:false,error:"GET only",read_only:true},405);const u=new URL(req.url),usd=Number(u.searchParams.get("amount_usdc")??"0.30"),targetProfitBps=Number(u.searchParams.get("target_profit_bps")??"200"),ponsSlippageBps=Number(u.searchParams.get("pons_slippage_bps")??"100");if(!Number.isFinite(usd)||usd<=0||usd>1000)return response({ok:false,error:"amount_usdc must be >0 and <=1000"},400);if(!Number.isInteger(targetProfitBps)||targetProfitBps<200||targetProfitBps>500)return response({ok:false,error:"target_profit_bps must be an integer from 200 to 500"},400);if(!Number.isInteger(ponsSlippageBps)||ponsSlippageBps<25||ponsSlippageBps>500)return response({ok:false,error:"pons_slippage_bps must be an integer from 25 to 500"},400);let stage="starting";const legs:any[]=[];let allowanceReadiness:any=null;let marketReferenceSnapshot:any={ok:false,status:"not_loaded",read_only:true};try{
 stage="market_reference_refresh";const marketReferenceRefresh=await refreshMarketReferenceCollector();stage="market_reference_snapshot";marketReferenceSnapshot=await loadMarketReferenceSnapshot();marketReferenceSnapshot.collector_refresh=marketReferenceRefresh;
 const marketSymbols=["NBD","NBB","USDG"];
 const marketBlockers:string[]=[];
 if(marketReferenceSnapshot?.independent_attestation!==true)marketBlockers.push("Market snapshot has no independent attestation.");
 for(const symbol of marketSymbols){
  const rows=(marketReferenceSnapshot?.observations??[]).filter((x:any)=>x?.token===symbol);
  const acceptable=rows.some((x:any)=>x?.is_fresh===true&&x?.is_independently_verified===true&&x?.eligible_for_cross_check===true&&Number(x?.liquidity_usd)>=1000&&Number(x?.volume_24h_usd)>=100&&Number(x?.age_seconds)<=60);
  if(!acceptable)marketBlockers.push(symbol+" lacks fresh independently verified liquidity and activity (minimum $1,000 liquidity, $100 24h volume, age <=60 seconds).");
 }
 // Keep collecting provider quotes as diagnostics even when market quality blocks eligibility.
 // This remains GET-only; no route selection, profitability approval or execution is permitted.
 const raw=BigInt(Math.round(usd*1e6)).toString(),jk=Deno.env.get("JUPITER_API_KEY")??"",rk=Deno.env.get("RELAY_API_KEY")??"";
 stage="entry_usdc_to_nbd";const a=await jup(USDC,NBD,raw,jk,stage);legs.push(a);if(!a.quote_verified)throw new Error("Jupiter entry quote missing output or traceable route identifier.");
 stage="entry_nbd_to_nbb";const b=await relay(SOL,RH,SW,RW,NBD,NBB,a.output_raw,rk,stage);legs.push(b);if(!b.quote_verified)throw new Error("Relay entry quote missing output or traceable request ID.");if(Number(b.reported_output_currency?.chainId)!==RH||String(b.reported_output_currency?.address??"").toLowerCase()!==NBB.toLowerCase())throw new Error("Relay entry output token identity mismatch.");
 stage="pons_v3_entry_quote";const c=await ponsV3RouteQuote("NBB_TO_USDG",b.output_raw,ponsSlippageBps,"entry_nbb_to_usdg");legs.push(c);
 stage="pons_v3_return_quote";const d=await ponsV3RouteQuote("USDG_TO_NBB",c.output_raw,ponsSlippageBps,"return_usdg_to_nbb");legs.push(d);
 stage="return_nbb_to_nbd";const e=await relay(RH,SOL,RW,SW,NBB,NBD,d.output_raw,rk,stage);legs.push(e);if(!e.quote_verified)throw new Error("Relay return quote missing output or traceable request ID.");if(Number(e.reported_output_currency?.chainId)!==SOL||String(e.reported_output_currency?.address??"").toLowerCase()!==NBD.toLowerCase())throw new Error("Relay return output token identity mismatch.");
 
  stage="route_comparison_internal_quotes";
  const internalEntry=await internalConversionDiagnostic("NBD_TO_NBB",a.output_raw,6);
  const internalReturn=await internalConversionDiagnostic("NBB_TO_NBD",d.output_raw,18);
  const routeComparison=compareConversionRoutes(b,e,internalEntry,internalReturn,marketReferenceSnapshot);
  stage="return_nbd_to_usdc";const startUsdcRaw=BigInt(raw);const targetFinalUsdcRaw=(startUsdcRaw*BigInt(10000+targetProfitBps)+9999n)/10000n;const rewardWallet=internalReturn?.target_inventory??null;const rewardWalletFreeRaw=rewardWallet?.verified===true?parseNbd6(String(rewardWallet.free??"0")):0n;const rewardWalletCapacityVerified=rewardWallet?.verified===true&&rewardWalletFreeRaw>0n;let topupRaw=0n;const topupOpportunity:any=null;let f=await jup(NBD,USDC,e.output_raw,jk,"return_nbd_to_usdc_base");if(!f.quote_verified)throw new Error("Jupiter base return quote missing output or traceable route identifier.");let rewardSizingQuotes=1;let targetReached=BigInt(f.output_raw)>=targetFinalUsdcRaw;let sizingStatus=targetReached?"BASE_RETURN_ALREADY_MEETS_TARGET":"CENTRAL_WALLET_TOPUP_REQUIRED";if(!targetReached&&rewardWalletCapacityVerified){let low=0n,high=rewardWalletFreeRaw,best:any=null;for(let i=0;i<5&&low<=high;i++){const mid=(low+high)/2n;const candidate=await jup(NBD,USDC,(BigInt(e.output_raw)+mid).toString(),jk,"return_nbd_to_usdc_reward_sizing");rewardSizingQuotes++;if(!candidate.quote_verified)throw new Error("Jupiter treasury reward sizing quote failed verification.");if(BigInt(candidate.output_raw)>=targetFinalUsdcRaw){best={topup:mid,quote:candidate};high=mid===0n?0n:mid-1n;}else low=mid+1n;if(mid===0n&&BigInt(candidate.output_raw)>=targetFinalUsdcRaw)break;}if(best){topupRaw=best.topup;f=best.quote;targetReached=true;sizingStatus="CENTRAL_WALLET_TOPUP_QUOTED_TO_TARGET";}else{topupRaw=rewardWalletFreeRaw;f=await jup(NBD,USDC,(BigInt(e.output_raw)+topupRaw).toString(),jk,"return_nbd_to_usdc_max_wallet_capacity");rewardSizingQuotes++;if(!f.quote_verified)throw new Error("Jupiter maximum-capacity return quote failed verification.");targetReached=BigInt(f.output_raw)>=targetFinalUsdcRaw;sizingStatus="CENTRAL_WALLET_CAPACITY_INSUFFICIENT_FOR_TARGET";}}else if(!targetReached){sizingStatus="CENTRAL_WALLET_NBD_CAPACITY_UNVERIFIED";}if(!f.quote_verified)throw new Error("Jupiter final quote missing output or traceable route identifier.");const topupDiagnostics={status:sizingStatus,topup_raw:topupRaw.toString(),central_wallet_reward_nbd:formatUnitsRaw(topupRaw.toString(),6),wallet_free_nbd_raw:rewardWalletFreeRaw.toString(),wallet_capacity_verified:rewardWalletCapacityVerified,target_profit_bps:targetProfitBps,target_final_usdc:formatUnitsRaw(targetFinalUsdcRaw.toString(),6),quoted_final_usdc:formatUnitsRaw(f.output_raw,6),target_reached:targetReached,quote_count:rewardSizingQuotes,funding_source:"central_wallet_verified_free_nbd_inventory",participant_reward_is_trading_profit:false,read_only_quote_only:true,issued:false};legs.push(f);
 const expected=[["entry_usdc_to_nbd",USDC,NBD,SOL,SOL],["entry_nbd_to_nbb",NBD,NBB,SOL,RH],["entry_nbb_to_usdg",NBB,USDG,RH,RH],["return_usdg_to_nbb",USDG,NBB,RH,RH],["return_nbb_to_nbd",NBB,NBD,RH,SOL],["return_nbd_to_usdc",NBD,USDC,SOL,SOL]],m=new Map(legs.map(x=>[x.id,x]));const identity=expected.every(([id,ia,oa,ic,oc])=>{const q:any=m.get(id);return q&&q.input_asset===ia&&q.output_asset===oa&&q.input_chain_id===ic&&q.output_chain_id===oc&&q.quote_verified;});
 const cycle1Legs=[a,b,c],cycle2Legs=[d,e,f];
 const cycle1Continuity=a.output_raw===b.input_raw&&b.output_raw===c.input_raw;
 const cycle2Continuity=d.output_raw===e.input_raw&&(BigInt(e.output_raw)+topupRaw)===BigInt(f.input_raw);
 const crossCycleLink=c.output_raw===d.input_raw;
 const roundTripContinuity=cycle1Continuity&&cycle2Continuity&&crossCycleLink;
 const roundTripId=crypto.randomUUID();
 const cycles=[{cycle_number:1,cycle_id:roundTripId+":cycle-1",round_trip_id:roundTripId,leg_count:3,input_asset:"USDC",input_chain_id:SOL,input_raw:a.input_raw,output_asset:"USDG",output_chain_id:RH,output_raw:c.output_raw,continuity_verified:cycle1Continuity,legs:cycle1Legs},{cycle_number:2,cycle_id:roundTripId+":cycle-2",round_trip_id:roundTripId,leg_count:3,input_asset:"USDG",input_chain_id:RH,input_raw:d.input_raw,output_asset:"USDC",output_chain_id:SOL,output_raw:f.output_raw,continuity_verified:cycle2Continuity,platform_topup_nbd_raw:topupRaw.toString(),legs:cycle2Legs}];
 const payload:any={round_trip_id:roundTripId,cycle_count:2,legs_per_cycle:3,original_usdc:usd,nbd_topup_raw:topupRaw.toString(),all_in_costs_confirmed:false,additional_costs_usd:null};for(const q of legs)payload[q.id]=q;
 const finalUsdcRaw=BigInt(f.output_raw);const startUsdcRaw=BigInt(raw);const deltaUsdcRaw=finalUsdcRaw-startUsdcRaw;const diagnosticBps=startUsdcRaw>0n?(deltaUsdcRaw*10000n)/startUsdcRaw:0n;const relayFeeBreakdown=relayFeeDiagnostics(legs);const topupOpportunityUsdc:null=null;const subsidyCostRaw:null=null;const systemNetAfterSubsidyRaw:null=null;const diagnosticRoundTrip={classification:"READ_ONLY_TWO_CYCLE_ROUND_TRIP_DIAGNOSTIC_NOT_EXECUTABLE_PROFIT",starting_usdc:formatUnitsRaw(startUsdcRaw.toString(),6),indicative_final_usdc:formatUnitsRaw(finalUsdcRaw.toString(),6),participant_indicative_difference_usdc:formatUnitsRaw(deltaUsdcRaw.toString(),6),participant_observed_loss_usdc:deltaUsdcRaw<0n?formatUnitsRaw((-deltaUsdcRaw).toString(),6):"0",participant_observed_gain_usdc:deltaUsdcRaw>0n?formatUnitsRaw(deltaUsdcRaw.toString(),6):"0",participant_result_label:deltaUsdcRaw<0n?"ROUND_TRIP_DIAGNOSTIC_LOSS":deltaUsdcRaw>0n?"ROUND_TRIP_DIAGNOSTIC_GAIN":"ROUND_TRIP_BREAK_EVEN",indicative_return_bps:diagnosticBps.toString(),indicative_return_percent:(Number(diagnosticBps)/100).toFixed(2),participant_return_positive_on_observed_amounts:deltaUsdcRaw>0n,central_wallet_reward_nbd:formatUnitsRaw(topupRaw.toString(),6),central_wallet_reward_status:topupDiagnostics.status,central_wallet_reward_is_arbitrage_pnl:false,quoted_return_target_reached:targetReached,all_costs_confirmed:false,pons_legs_are_diagnostic_only:true,execution_authorized:false,central_wallet_topup:topupDiagnostics,participant_reward_is_treasury_funded:topupRaw>0n,warning:"The two cycles form one USDC-to-USDC round trip. Cycle 1 ends in USDG and Cycle 2 begins in USDG; per-cycle PnL is not asserted across unlike assets. Round-trip result is diagnostic only and excludes unconfirmed costs."};
 const costAudit=buildCostAudit(legs,raw,f.output_raw,relayFeeBreakdown.legs,marketReferenceSnapshot?.observations??[],marketReferenceSnapshot?.status??"unknown");
 const roundTripEvidence=await roundTripEvidenceGate(roundTripId);
 const rewardPrincipalNbdRaw=BigInt(e.output_raw),rewardNbdRaw=topupRaw,participantReturnNbdRaw=rewardPrincipalNbdRaw+rewardNbdRaw;
 const nbdPriceObservation=(marketReferenceSnapshot?.observations??[]).find((x:any)=>x.token==="NBD"&&x.is_fresh===true&&x.is_independently_verified===true&&Number(x.price_usd)>0&&Number(x.age_seconds)<=60);
 const rewardValueUsd=nbdPriceObservation?Number(formatUnitsRaw(rewardNbdRaw.toString(),6))*Number(nbdPriceObservation.price_usd):null;
 const rewardFunded=rewardWalletCapacityVerified&&rewardWalletFreeRaw>=rewardNbdRaw&&targetReached&&topupRaw>0n;
 const rewardAssessment={status:rewardFunded?"CENTRAL_WALLET_CAPACITY_AND_RETURN_QUOTE_VERIFIED":"CENTRAL_WALLET_REWARD_NOT_READY",target_profit_bps:targetProfitBps,principal_nbd_raw:rewardPrincipalNbdRaw.toString(),reward_nbd_raw:rewardNbdRaw.toString(),participant_return_nbd_raw:participantReturnNbdRaw.toString(),participant_reward_asset:"NBD",nbd_price_usd:nbdPriceObservation?.price_usd??null,reward_value_usd:rewardValueUsd,funding_source:"central_wallet_verified_free_nbd_inventory",funding_is_separate_from_arbitrage_pnl:true,quoted_final_usdc:formatUnitsRaw(f.output_raw,6),target_final_usdc:formatUnitsRaw(targetFinalUsdcRaw.toString(),6),target_reached:targetReached,round_trip_evidence:roundTripEvidence,capacity_verified:rewardWalletCapacityVerified,capacity_free_nbd_raw:rewardWalletFreeRaw.toString(),funded:false,issued:false,blockers:[...(!rewardWalletCapacityVerified?["central_wallet_free_nbd_capacity_not_verified"]:[]),...(rewardWalletFreeRaw<rewardNbdRaw?["central_wallet_free_nbd_below_required_reward"]:[]),...(!targetReached?["jupiter_final_quote_does_not_reach_requested_return_target"]:[]),...(topupRaw===0n?["no_central_wallet_topup_sized"]:[])]};
 return response({ok:identity&&roundTripContinuity&&legs.length===6,evaluator:"round_cycle_two_cycle_three_leg_preflight",version:36,read_only:true,status:marketBlockers.length?"BLOCKED_MARKET_ACTIVITY_DIAGNOSTIC_QUOTES_COLLECTED":"QUOTES_COLLECTED_PROFITABILITY_UNVERIFIED",market_activity_gate:{passed:marketBlockers.length===0,blockers:marketBlockers},round_trip_id:roundTripId,cycle_model:{cycles_per_round_trip:2,legs_per_cycle:3,total_legs:6,cycle_1:"USDC -> NBD -> NBB -> USDG",cycle_2:"USDG -> NBB -> NBD -> USDC",cross_cycle_link_verified:crossCycleLink},cycles,round_trip_continuity_verified:roundTripContinuity,cost_audit:costAudit,market_reference_snapshot:marketReferenceSnapshot,route_comparison:routeComparison,round_trip_accounting_evidence:roundTripEvidence,participant_return_reward:rewardAssessment,amount_usdc:usd,requested_target_profit_bps:targetProfitBps,diagnostic_round_trip:diagnosticRoundTrip,central_wallet_topup:topupDiagnostics,topup_opportunity_cost_quote:topupOpportunity,relay_fee_diagnostics:relayFeeBreakdown,legs,checks:{all_six_quotes_present:legs.length===6,exactly_two_cycles:true,exactly_three_legs_per_cycle:cycles.every((x:any)=>x.leg_count===3&&x.legs.length===3),cycle_1_continuity_verified:cycle1Continuity,cycle_2_continuity_verified:cycle2Continuity,cross_cycle_usdg_link_verified:crossCycleLink,all_asset_identities_verified:identity,amount_continuity_verified:roundTripContinuity,relay_output_identity_verified:true,pons_v3_pool_identity_verified:true},calculator_payload:payload,profitability_calculated:false,topup_calculated:topupRaw>0n,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,ledger_write_enabled:false,funds_moved:false,checked_at:new Date().toISOString(),warning:"Read-only provider quotes only. Empty fee arrays mean no itemized fee was disclosed, not that costs are zero. Explicit all-in cost confirmation remains mandatory. Pons V3 eth_call quotes are diagnostic only, not executable."});
 }catch(e){return response({ok:false,evaluator:"round_cycle_two_cycle_three_leg_preflight",version:36,read_only:true,pons_slippage_bps:ponsSlippageBps,market_reference_snapshot:marketReferenceSnapshot,failed_stage:stage,partial_legs:legs,allowance_readiness:allowanceReadiness,blocker:(()=>{const m=e instanceof Error?e.message:String(e);try{return JSON.parse(m)}catch{return m}})(),profitability_calculated:false,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,ledger_write_enabled:false,funds_moved:false,checked_at:new Date().toISOString()});}});
