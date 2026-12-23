import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const BASE=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,""),KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"",ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
function raw(v:string,d=6){if(!/^\d+(\.\d+)?$/.test(v))throw new Error("INVALID_NBD_AMOUNT");const [w,f=""]=v.split(".");if(f.length>d)throw new Error("NBD_AMOUNT_DECIMALS_EXCEEDED");return (BigInt(w)*10n**BigInt(d)+BigInt((f+"0".repeat(d)).slice(0,d)||"0")).toString();}
async function db(path:string,method="GET",body?:unknown){
 const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};
 if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="return=representation";}
 const r=await fetch(BASE+"/rest/v1/"+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 const t=await r.text();let data:any=null;try{data=t?JSON.parse(t):null;}catch{data=t;}return {ok:r.ok,status:r.status,data};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return reply({ok:false,error:"POST_ONLY"},405);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 if(!BASE||!KEY)return reply({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 try{
  const body=await req.json().catch(()=>({})),id=String(body?.round_trip_id??""),stage=String(body?.stage??"");
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)||!["initial","final"].includes(stage))return reply({ok:false,error:"ROUND_TRIP_ID_AND_INITIAL_OR_FINAL_STAGE_REQUIRED"},400);
  const q=await db("nbd_nbb_round_trips?id=eq."+encodeURIComponent(id)+"&select=id,status,initial_nbd_amount,initial_value_usdc,created_at,forward_settled_at,return_nbd_amount,return_settled_at,settlement_evidence_verified&limit=1");
  const trip=Array.isArray(q.data)?q.data[0]:null;if(!q.ok||!trip)return reply({ok:false,error:"ROUND_TRIP_NOT_FOUND",status:q.status},404);
  if(stage==="final"&&(trip.status!=="return_settled"||trip.settlement_evidence_verified!==true||!trip.return_settled_at||!trip.return_nbd_amount))return reply({ok:false,error:"FINAL_VALUATION_REQUIRES_BOTH_SETTLED_CROSS_CHAIN_LEGS"},409);
  if(stage==="initial"&&!["planned","forward_quoted"].includes(trip.status))return reply({ok:false,error:"INITIAL_VALUATION_MUST_BE_CAPTURED_BEFORE_FORWARD_SETTLEMENT"},409);
  const amount=String(stage==="initial"?trip.initial_nbd_amount:trip.return_nbd_amount);
  const amountRaw=raw(amount,6);
  const url=BASE+"/functions/v1/nbd-independent-inventory-evaluator?valuation_amount_raw="+encodeURIComponent(amountRaw);
  const response=await fetch(url,{headers:{apikey:KEY,authorization:"Bearer "+KEY},signal:AbortSignal.timeout(90000)});
  const evaluator:any=await response.json().catch(()=>null);
  const exact=evaluator?.exact_amount_valuation??null;
  if(!response.ok||!evaluator?.ok||!exact)return reply({ok:false,error:"EXACT_AMOUNT_NBD_USDC_VALUATION_UNAVAILABLE",http_status:response.status,evaluator},502);
  const value=exact.conservative_value_usdc;
  const timeAnchor=stage==="initial"?trip.created_at:trip.return_settled_at;
  const ageMs=timeAnchor?Date.now()-Date.parse(timeAnchor):Number.POSITIVE_INFINITY;
  const timeAligned=Number.isFinite(ageMs)&&ageMs>=0&&ageMs<=60000;
  const geckoAttestation=exact.market_cross_check?.geckoterminal??null;
  const independentMarketPassed=geckoAttestation?.provider==="GeckoTerminal"&&geckoAttestation?.accepted===true&&Number.isFinite(Number(exact.market_cross_check?.gecko_dexscreener_price_difference_bps))&&Number(exact.market_cross_check.gecko_dexscreener_price_difference_bps)<=100;
  const snapshot={stage,round_trip_id:id,input_nbd_amount:amount,input_nbd_raw:amountRaw,conservative_value_usdc:value,exact_amount_valuation:exact,market_data:evaluator.market_prices?.solana_nbd??null,independent_market_attestation:geckoAttestation,independent_market_source_passed:independentMarketPassed,valuation_eligible:exact.valuation_eligible===true&&independentMarketPassed,time_alignment_passed:timeAligned,attestation_status:independentMarketPassed?"INDEPENDENT_MARKET_SOURCE_PASSED_PENDING_TWO_PERSON_REVIEW":"INDEPENDENT_MARKET_SOURCE_FAILED",observed_at:new Date().toISOString()};
  const patch=stage==="initial"?{initial_value_usdc:value,initial_valuation_source:"Jupiter exact-in sell quote + Meteora DBC SDK minimum-output cross-check; candidate only",initial_valuation_snapshot:snapshot,initial_valuation_verified:false}:{final_nbd_value_usdc:value,final_valuation_source:"Jupiter exact-in sell quote + Meteora DBC SDK minimum-output cross-check; candidate only",final_valuation_snapshot:snapshot,final_valued_at:new Date().toISOString(),final_valuation_verified:false};
  if(value!==null&&value!==undefined){
   const saved=await db("nbd_nbb_round_trips?id=eq."+encodeURIComponent(id),"PATCH",patch);
   if(!saved.ok||!Array.isArray(saved.data)||saved.data.length!==1)return reply({ok:false,error:"VALUATION_CANDIDATE_PERSIST_FAILED",status:saved.status,detail:saved.data},502);
  }
  const event=await db("nbd_nbb_round_trip_events","POST",{round_trip_id:id,event_type:"valuation_candidate_observed",evidence:snapshot});
  if(!event.ok)return reply({ok:false,error:"VALUATION_EVENT_PERSIST_FAILED",status:event.status},502);
  const blockers:string[]=[];
  if(exact.valuation_eligible!==true||!independentMarketPassed)blockers.push("EXACT_QUOTES_OR_INDEPENDENT_GECKOTERMINAL_MARKET_CROSS_CHECK_FAILED");
  if(!timeAligned)blockers.push("VALUATION_NOT_CAPTURED_WITHIN_60_SECONDS_OF_ROUND_TRIP_BOUNDARY");
  blockers.push("TWO_PERSON_HUMAN_VALUATION_REVIEW_REQUIRED");
  return reply({ok:true,pipeline:"central_wallet_nbd_round_trip_valuation",version:1,stage,round_trip_id:id,input_nbd_amount:amount,candidate_value_usdc:value,exact_quote_cross_check_eligible:exact.valuation_eligible===true,time_alignment_passed:timeAligned,valuation_verified:false,net_pnl_calculated:false,blockers,snapshot,read_only_on_chain:true,database_candidate_snapshot_written:value!==null&&value!==undefined,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false,checked_at:new Date().toISOString()});
 }catch(e){return reply({ok:false,pipeline:"central_wallet_nbd_round_trip_valuation",version:1,error:e instanceof Error?e.message:String(e),funds_moved:false},500);}
});