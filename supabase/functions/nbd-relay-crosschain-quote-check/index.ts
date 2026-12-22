import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const SOL=792703809,RH=4663;
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const URL=Deno.env.get("SUPABASE_URL")??"",KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-internal-scheduler","access-control-allow-methods":"GET,POST,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
function raw(value:string,decimals:number){if(!/^\d+(\.\d+)?$/.test(value))throw new Error("INVALID_DECIMAL_AMOUNT");const [w,f=""]=value.split(".");if(f.length>decimals)throw new Error("AMOUNT_EXCEEDS_TOKEN_DECIMALS");return (BigInt(w)*10n**BigInt(decimals)+BigInt((f+"0".repeat(decimals)).slice(0,decimals)||"0")).toString();}
function ui(value:string,decimals:number){const n=BigInt(value),b=10n**BigInt(decimals),w=n/b,f=(n%b).toString().padStart(decimals,"0").replace(/0+$/,"");return w.toString()+(f?"."+f:"");}
function outputOf(b:any):string|null{const xs=[b?.details?.currencyOut?.amount,b?.quote?.currencyOut?.amount,b?.details?.amountOut,b?.amountOut,...(Array.isArray(b?.steps)?b.steps.flatMap((s:any)=>(s?.items??[]).map((i:any)=>i?.data?.amountOut)):[])];const v=xs.find(x=>x!==undefined&&x!==null);if(v==null)return null;const s=String(v);return /^\d+$/.test(s)&&BigInt(s)>0n?s:null;}
async function db(path:string,method="GET",body?:unknown){
 const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};
 if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="return=representation";}
 const r=await fetch(URL+"/rest/v1/"+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 const t=await r.text();let data:any=null;try{data=t?JSON.parse(t):null;}catch{data=t;}
 return {ok:r.ok,status:r.status,data};
}
async function userId(req:Request){
 const auth=req.headers.get("authorization")??"";
 if(!auth.startsWith("Bearer "))return null;
 if(auth==="Bearer "+KEY&&req.headers.get("x-internal-scheduler")==="return-cycle-scheduler-worker")return "internal_scheduler";
 const r=await fetch(URL+"/auth/v1/user",{headers:{apikey:KEY,authorization:auth},signal:AbortSignal.timeout(12000)});
 if(!r.ok)return null;const u=await r.json().catch(()=>null);return typeof u?.id==="string"?u.id:null;
}
async function quote(stage:"forward"|"return",amount:string){
 const isForward=stage==="forward",inDec=isForward?6:18,outDec=isForward?18:6;
 const amountRaw=raw(amount,inDec),key=Deno.env.get("RELAY_API_KEY");
 if(BigInt(amountRaw)<=0n)throw new Error("AMOUNT_MUST_BE_POSITIVE");
 if(!key)throw new Error("RELAY_API_KEY_MISSING");
 const body=isForward?{user:SOL_WALLET,recipient:RH_WALLET,originChainId:SOL,destinationChainId:RH,originCurrency:NBD,destinationCurrency:NBB,amount:amountRaw,tradeType:"EXACT_INPUT"}:{user:RH_WALLET,recipient:SOL_WALLET,originChainId:RH,destinationChainId:SOL,originCurrency:NBB,destinationCurrency:NBD,amount:amountRaw,tradeType:"EXACT_INPUT"};
 const r=await fetch("https://api.relay.link/quote/v3",{method:"POST",headers:{"content-type":"application/json","accept":"application/json","x-api-key":key},body:JSON.stringify(body),signal:AbortSignal.timeout(25000)});
 const provider=await r.json().catch(()=>({}));const outRaw=outputOf(provider),steps=Array.isArray(provider?.steps)?provider.steps.length:0;
 return {http_status:r.status,http_ok:r.ok,quote_found:r.ok&&steps>0&&outRaw!==null,stage,direction:isForward?"NBD_TO_NBB":"NBB_TO_NBD",input:{asset:isForward?"NBD":"NBB",amount,amount_raw:amountRaw,decimals:inDec,token_address:isForward?NBD:NBB,chain_id:isForward?SOL:RH},output:{asset:isForward?"NBB":"NBD",amount:outRaw?ui(outRaw,outDec):null,amount_raw:outRaw,decimals:outDec,token_address:isForward?NBB:NBD,chain_id:isForward?RH:SOL},provider:"Relay",request_id:provider?.requestId??provider?.id??provider?.quoteId??null,quote_expires_at:provider?.details?.quoteExpiresAt??provider?.quote?.expiresAt??provider?.expiresAt??null,fees:provider?.fees??provider?.details?.fees??provider?.quote?.fees??null,steps_found:steps,provider_error:r.ok?null:String(provider?.message??provider?.error?.message??JSON.stringify(provider)).slice(0,500),raw_provider_response:provider};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET"&&req.method!=="POST")return reply({ok:false,error:"GET_OR_POST_ONLY"},405);
 try{
  const uid=await userId(req);if(!uid)return reply({ok:false,error:"AUTHENTICATION_REQUIRED"},401);
  if(req.method==="POST"){
   if(uid==="internal_scheduler")return reply({ok:false,error:"PARTICIPANT_AUTH_REQUIRED"},403);
   const b=await req.json().catch(()=>({}));
   if(b?.action!=="create_round_trip")return reply({ok:false,error:"ACTION_MUST_BE_CREATE_ROUND_TRIP"},400);
   const queueId=String(b?.queue_id??""),nbdAmount=String(b?.initial_nbd_amount??""),value=Number(b?.initial_value_usdc),target=Number(b?.target_return_bps??200);
   if(!uuid(queueId)||!Number.isFinite(value)||value<=0||!Number.isInteger(target)||target<200||target>500)return reply({ok:false,error:"VALID_QUEUE_ID_INITIAL_USDC_VALUE_AND_200_TO_500_BPS_TARGET_REQUIRED"},400);
   const amountRaw=raw(nbdAmount,6);if(BigInt(amountRaw)<=0n)return reply({ok:false,error:"INITIAL_NBD_AMOUNT_MUST_BE_POSITIVE"},400);
   const q=await db("trade_queue?id=eq."+queueId+"&select=id,user_id,cycle_direction&limit=1");
   const queue=Array.isArray(q.data)?q.data[0]:null;
   if(!q.ok)return reply({ok:false,error:"QUEUE_LOOKUP_FAILED",status:q.status},502);
   if(!queue||queue.cycle_direction!=="return"||queue.user_id!==uid)return reply({ok:false,error:"OWNED_RETURN_QUEUE_ITEM_REQUIRED"},403);
   const prior=await db("nbd_nbb_round_trips?queue_id=eq."+queueId+"&select=id,round_trip_key,status&limit=1");
   if(!prior.ok)return reply({ok:false,error:"EXISTING_ROUND_TRIP_LOOKUP_FAILED",status:prior.status},502);
   if(Array.isArray(prior.data)&&prior.data.length)return reply({ok:true,idempotent:true,round_trip:prior.data[0],read_only:false,funds_moved:false});
   const insert=await db("nbd_nbb_round_trips","POST",{round_trip_key:"nbd-nbb-"+queueId,queue_id:queueId,participant_user_id:uid,status:"planned",initial_nbd_amount:ui(amountRaw,6),initial_value_usdc:value,initial_valuation_source:String(b?.initial_valuation_source??"participant_supplied_pending_verification"),initial_valuation_snapshot:b?.initial_valuation_snapshot&&typeof b.initial_valuation_snapshot==="object"?b.initial_valuation_snapshot:{},initial_valuation_verified:false,target_return_bps:target});
   const trip=Array.isArray(insert.data)?insert.data[0]:null;
   if(!insert.ok||!trip)return reply({ok:false,error:"ROUND_TRIP_RECORD_CREATE_FAILED",status:insert.status,detail:insert.data},502);
   const ev=await db("nbd_nbb_round_trip_events","POST",{round_trip_id:trip.id,event_type:"round_trip_created",evidence:{queue_id:queueId,initial_nbd_amount:ui(amountRaw,6),initial_value_usdc:value,initial_valuation_verified:false,target_return_bps:target,created_by:"authenticated_participant"}});
   if(!ev.ok)return reply({ok:false,error:"ROUND_TRIP_CREATED_EVENT_WRITE_FAILED",round_trip:trip,funds_moved:false},502);
   let initialValuation:any=null;
   const adminPassword=Deno.env.get("NBD_ADMIN_PASSWORD");
   if(adminPassword){
    try{
     const vr=await fetch(URL+"/functions/v1/central-wallet-nbd-valuation-pipeline",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","x-admin-password":adminPassword},body:JSON.stringify({round_trip_id:trip.id,stage:"initial"}),signal:AbortSignal.timeout(95000)});
     initialValuation=await vr.json().catch(()=>({ok:false,error:"VALUATION_RESPONSE_NOT_JSON"}));
     initialValuation.http_status=vr.status;
    }catch(e){initialValuation={ok:false,error:e instanceof Error?e.message:String(e)};}
   }
   return reply({ok:true,round_trip:trip,initial_valuation:initialValuation,next_step:"Request stage=forward with this round_trip_id to persist the NBD-to-NBB quote. Initial valuation is stored as a candidate only until independent attestation.",read_only:false,quote_only:true,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false});
  }
  const u=new URL(req.url),stage=u.searchParams.get("stage");
  if(stage!=="forward"&&stage!=="return")return reply({ok:false,error:"STAGE_MUST_BE_FORWARD_OR_RETURN"},400);
  const isForward=stage==="forward",amount=u.searchParams.get(isForward?"nbd_amount":"nbb_amount")??"",roundTripId=u.searchParams.get("round_trip_id");
  const result=await quote(stage,amount);
  if(!result.http_ok||!result.quote_found)return reply({ok:false,engine:"nbd-nbb-two-cycle-engine",...result,read_only:true,quote_only:true,funds_moved:false},502);
  if(roundTripId){
   if(!uuid(roundTripId))return reply({ok:false,error:"INVALID_ROUND_TRIP_ID"},400);
   const query=await db("nbd_nbb_round_trips?id=eq."+roundTripId+"&select=id,queue_id,participant_user_id,status,initial_nbd_amount,forward_nbb_amount,return_quote_expires_at,return_quote_at&limit=1");
   const trip=Array.isArray(query.data)?query.data[0]:null;
   if(!query.ok||!trip)return reply({ok:false,error:"ROUND_TRIP_LOOKUP_FAILED",status:query.status},404);
   if(uid!=="internal_scheduler"&&trip.participant_user_id!==uid)return reply({ok:false,error:"ROUND_TRIP_NOT_OWNED_BY_USER"},403);
   if(isForward&&(trip.status!=="planned"||raw(String(trip.initial_nbd_amount),6)!==raw(amount,6)))return reply({ok:false,error:"FORWARD_QUOTE_MUST_MATCH_PLANNED_INITIAL_NBD_AMOUNT"},409);
   const expiry=trip.return_quote_expires_at?Date.parse(String(trip.return_quote_expires_at)):NaN;
   const quoteAt=trip.return_quote_at?Date.parse(String(trip.return_quote_at)):NaN;
   const returnQuoteExpired=trip.status==="return_quoted"&&(Number.isFinite(expiry)?expiry<=Date.now():(!Number.isFinite(quoteAt)||Date.now()-quoteAt>60000));
   if(!isForward&&(!["waiting_for_return","return_quoted"].includes(trip.status)||raw(String(trip.forward_nbb_amount),18)!==raw(amount,18)||(trip.status==="return_quoted"&&!returnQuoteExpired)))return reply({ok:false,error:"RETURN_QUOTE_MUST_MATCH_SETTLED_FORWARD_NBB_AMOUNT_AND_BE_DUE"},409);
   const patch=isForward?{status:"forward_quoted",forward_quoted_nbb_amount:result.output.amount,forward_quote_provider:"Relay",forward_quote_reference:result.request_id,forward_quote_snapshot:result,forward_quote_at:new Date().toISOString(),forward_quote_expires_at:result.quote_expires_at}:{status:"return_quoted",return_quoted_nbd_amount:result.output.amount,return_quote_provider:"Relay",return_quote_reference:result.request_id,return_quote_snapshot:result,return_quote_at:new Date().toISOString(),return_quote_expires_at:result.quote_expires_at};
   const saved=await db("nbd_nbb_round_trips?id=eq."+roundTripId+"&status=eq."+trip.status,"PATCH",patch);
   if(!saved.ok||!Array.isArray(saved.data)||saved.data.length!==1)return reply({ok:false,error:"QUOTE_SNAPSHOT_PERSIST_FAILED",status:saved.status,detail:saved.data},502);
   const ev=await db("nbd_nbb_round_trip_events","POST",{round_trip_id:roundTripId,event_type:isForward?"forward_quote_observed":"return_quote_observed",evidence:{direction:result.direction,input:result.input,output:result.output,provider:result.provider,request_id:result.request_id,quote_expires_at:result.quote_expires_at,read_only:true,settlement_verified:false,profitability_verified:false}});
   if(!ev.ok)return reply({ok:false,error:"QUOTE_EVENT_PERSIST_FAILED",status:ev.status},502);
  }
  return reply({ok:true,engine:"nbd-nbb-two-cycle-engine",version:2,...result,authenticated_user_id:uid,read_only:true,quote_only:true,transaction_payload_requested:false,transaction_built:false,approval_requested:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false,profitability_verified:false,participant_return_verified:false,checked_at:new Date().toISOString()});
 }catch(e){return reply({ok:false,engine:"nbd-nbb-two-cycle-engine",version:2,read_only:true,quote_only:true,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false,error:e instanceof Error?e.message:String(e)},502);}
});