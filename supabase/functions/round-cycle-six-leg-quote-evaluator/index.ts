import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const num=(v:any)=>{const n=Number(v);return Number.isFinite(n)?n:null;};
async function read(path:string){
 const r=await fetch(URL+"/rest/v1/"+path,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(20000)});
 const t=await r.text();if(!r.ok)throw new Error("DATABASE_READ_FAILED:"+t.slice(0,300));return t?JSON.parse(t):[];
}
async function write(path:string,body:any){
 const r=await fetch(URL+"/rest/v1/"+path,{method:"PATCH",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage","prefer":"return=representation"},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 const t=await r.text();let data:any=null;try{data=t?JSON.parse(t):null;}catch{data=t;}return {ok:r.ok,status:r.status,data};
}
async function callFunction(name:string,query:string){
 const r=await fetch(URL+"/functions/v1/"+name+query,{headers:{apikey:KEY,authorization:"Bearer "+KEY},signal:AbortSignal.timeout(90000)});
 const data=await r.json().catch(()=>null);return {ok:r.ok,status:r.status,data};
}
async function allocate(id:string){
 const r=await fetch(URL+"/rest/v1/rpc/allocate_verified_creator_fee_treasury",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage"},body:JSON.stringify({p_creator_fee_id:id}),signal:AbortSignal.timeout(20000)});
 const t=await r.text();let data:any=null;try{data=t?JSON.parse(t):null;}catch{data=t;}return {ok:r.ok&&data?.ok===true,status:r.status,data};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return reply({ok:false,error:"POST_ONLY"},405);
 if(!URL||!KEY)return reply({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 try{
  const body=await req.json().catch(()=>({}));
  const id=String(body?.creator_fee_id??"");
  if(!uuid(id))return reply({ok:false,error:"VALID_CREATOR_FEE_ID_REQUIRED"},400);
  const found=await read("creator_fee_revenue_ledger?id=eq."+encodeURIComponent(id)+"&select=id,chain,creator_fee_asset,token_address,fee_amount,fee_value_usd,deposit_status,deposit_amount_verified_raw,deposit_amount_verified_at,deposit_receipt_evidence,deposit_valuation_status,treasury_allocation_status&limit=1");
  const fee=Array.isArray(found)?found[0]:null;
  if(!fee)return reply({ok:false,error:"CREATOR_FEE_RECORD_NOT_FOUND"},404);
  if(fee.deposit_status!=="verified"||!fee.deposit_amount_verified_raw||!fee.deposit_amount_verified_at||!fee.deposit_receipt_evidence?.finalized)return reply({ok:false,error:"INDEPENDENT_CENTRAL_WALLET_DEPOSIT_RECEIPT_REQUIRED"},409);
  if(fee.deposit_valuation_status==="verified"&&fee.treasury_allocation_status==="posted")return reply({ok:true,idempotent:true,decision:"CREATOR_FEE_DEPOSIT_ALREADY_VALUED_AND_ALLOCATED",creator_fee_id:id,fee_value_usd:fee.fee_value_usd,treasury_allocation_status:fee.treasury_allocation_status});
  if(fee.deposit_valuation_status!=="pending")return reply({ok:false,error:"CREATOR_FEE_DEPOSIT_VALUATION_NOT_PENDING",status:fee.deposit_valuation_status},409);
  const chain=String(fee.chain).toLowerCase(),token=String(fee.token_address).toLowerCase(),raw=String(fee.deposit_amount_verified_raw);
  const receiptTime=Number(fee.deposit_receipt_evidence.block_time);
  if(!Number.isFinite(receiptTime)||receiptTime<=0)return reply({ok:false,error:"DEPOSIT_RECEIPT_BLOCK_TIME_REQUIRED"},409);
  const observedAt=new Date().toISOString(),ageSeconds=Math.abs(Date.now()/1000-receiptTime),timeAligned=ageSeconds<=60;
  if(!timeAligned)return reply({ok:false,error:"DEPOSIT_VALUATION_MUST_BE_CAPTURED_WITHIN_60_SECONDS_OF_DEPOSIT_BLOCK_TIME",deposit_block_time:receiptTime,valuation_age_seconds:ageSeconds,time_alignment_passed:false,valuation_saved:false},409);
  let valueUsd:number|null=null,snapshot:any=null;
  if(chain==="solana"&&token===NBD.toLowerCase()){
   const result=await callFunction("nbd-independent-inventory-evaluator","?valuation_amount_raw="+encodeURIComponent(raw));
   const exact=result.data?.exact_amount_valuation,gecko=exact?.market_cross_check?.geckoterminal;
   const passed=result.ok&&result.data?.ok!==false&&exact?.input_nbd_raw===raw&&exact?.valuation_eligible===true&&exact?.provider_quotes_agree_within_50bps===true&&exact?.market_cross_check?.passed===true&&gecko?.provider==="GeckoTerminal"&&gecko?.accepted===true;
   valueUsd=num(exact?.conservative_value_usdc);
   if(!passed||valueUsd===null||valueUsd<=0)return reply({ok:false,error:"NBD_EXACT_AMOUNT_JUPITER_METEORA_AND_GECKOTERMINAL_VALIDATION_FAILED",detail:{http_status:result.status,exact_amount_valuation:exact},valuation_saved:false},409);
   snapshot={provider:"Jupiter exact-in + Meteora DBC SDK minimum-output + DexScreener + GeckoTerminal",chain:"solana",token_address:NBD,input_amount_raw:raw,input_amount:exact.input_nbd,valuation_usd:valueUsd,independent_sources_passed:true,time_alignment_passed:true,deposit_block_time:receiptTime,valuation_age_seconds:ageSeconds,observed_at:observedAt,exact_amount_valuation:exact};
  }else if(["robinhood","robinhood_chain","4663"].includes(chain)&&token===NBB.toLowerCase()){
   const [quote,market]=await Promise.all([
    callFunction("pons-v3-usdg-nbb-route-quote","?nbb_amount="+encodeURIComponent(String(fee.fee_amount))+"&usdg_amount=1"),
    callFunction("nbd-independent-inventory-evaluator","")
   ]);
   const q=quote.data,route=q?.quotes?.nbb_to_usdg,usd=market.data?.market_prices?.usdg,nbb=market.data?.market_prices?.nbb;
   const quoteRaw=String(route?.output_usdg_raw??""),usdPrice=num(usd?.usd),nbbPrice=num(nbb?.usd),nbbAmount=num(fee.fee_amount);
   const usdgAmount=/^\d+$/.test(quoteRaw)?Number(BigInt(quoteRaw))/1e6:null;
   const impliedValue=usdgAmount!==null&&usdPrice!==null?usdgAmount*usdPrice:null;
   const impliedPrice=impliedValue!==null&&nbbAmount!==null&&nbbAmount>0?impliedValue/nbbAmount:null;
   const priceDiffBps=impliedPrice!==null&&nbbPrice!==null&&nbbPrice>0?Math.round(Math.abs(impliedPrice-nbbPrice)/nbbPrice*10000):null;
   const quotePassed=quote.ok&&q?.chain_id===4663&&q?.pool_identity_verified===true&&route?.ok===true&&String(route.input_amount_raw)===raw&&/^\d+$/.test(quoteRaw)&&BigInt(quoteRaw)>0n;
   const marketPassed=market.ok&&market.data?.ok!==false&&usd?.ok===true&&usd?.confidence==="high"&&usd?.thin_liquidity===false&&Number(usd?.lag_ms)<=15000&&usdPrice!==null&&usdPrice>=0.98&&usdPrice<=1.02&&nbb?.ok===true&&nbb?.confidence==="high"&&nbb?.thin_liquidity===false&&Number(nbb?.lag_ms)<=15000&&nbbPrice!==null;
   const passed=quotePassed&&marketPassed&&priceDiffBps!==null&&priceDiffBps<=100&&impliedValue!==null&&impliedValue>0;
   valueUsd=impliedValue;
   if(!passed||valueUsd===null)return reply({ok:false,error:"NBB_EXACT_PONS_V3_AND_INDEPENDENT_MARKET_VALUATION_FAILED",detail:{quote_status:quote.status,market_status:market.status,route,usdg_market:usd,nbb_market:nbb,implied_price_usd:impliedPrice,price_difference_bps:priceDiffBps},valuation_saved:false},409);
   snapshot={provider:"Pons V3 exact NBB-to-USDG route + independent Crius NBB/USDG market references",chain:"robinhood_chain",token_address:NBB,input_amount_raw:raw,input_amount:String(fee.fee_amount),output_usdg_raw:quoteRaw,output_usdg:usdgAmount,usdg_usd:usdPrice,nbb_market_usd:nbbPrice,valuation_usd:valueUsd,implied_nbb_price_usd:impliedPrice,price_difference_bps:priceDiffBps,independent_sources_passed:true,time_alignment_passed:true,deposit_block_time:receiptTime,valuation_age_seconds:ageSeconds,observed_at:observedAt,pons_quote:route,market_sources:{usdg,nbb}};
  }else return reply({ok:false,error:"UNSUPPORTED_CREATOR_FEE_TOKEN_FOR_INDEPENDENT_USD_VALUATION",chain,token_address:token},409);
  const value=Number(valueUsd.toFixed(12));
  if(!Number.isFinite(value)||value<=0)return reply({ok:false,error:"INDEPENDENT_USD_VALUE_INVALID"},409);
  const reserveShare=Number((value*0.7).toFixed(12)),workingShare=Number((value-reserveShare).toFixed(12));
  const updated=await write("creator_fee_revenue_ledger?id=eq."+encodeURIComponent(id)+"&deposit_status=eq.verified&deposit_valuation_status=eq.pending&deposit_amount_verified_raw=eq."+encodeURIComponent(raw),{fee_value_usd:value,valuation_source:"independent_exact_amount_deposit_valuation",allocation_bps:7000,reserve_allocation_usd:reserveShare,platform_retained_usd:workingShare,deposit_valuation_status:"verified",deposit_valuation_snapshot:snapshot,deposit_value_verified_at:observedAt});
  if(!updated.ok||!Array.isArray(updated.data)||updated.data.length!==1)return reply({ok:false,error:"CREATOR_FEE_VALUATION_PERSIST_FAILED",detail:updated.data},502);
  const allocation=await allocate(id);
  return reply({ok:true,decision:allocation.ok?"CREATOR_FEE_DEPOSIT_VALUED_AND_TREASURY_ALLOCATED":"CREATOR_FEE_DEPOSIT_VALUED_TREASURY_ALLOCATION_PENDING",creator_fee_id:id,fee_value_usd:value,valuation_snapshot:snapshot,treasury_allocation:allocation.data,treasury_allocation_posted:allocation.ok,internal_accounting_only:true,wallet_transfer_enabled:false,signing_enabled:false,broadcasting_enabled:false,funds_moved:false});
 }catch(e){return reply({ok:false,error:e instanceof Error?e.message:String(e),valuation_saved:false,treasury_allocation_posted:false,funds_moved:false},502);}
});