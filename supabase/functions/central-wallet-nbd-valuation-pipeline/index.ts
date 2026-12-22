import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";
const BASE=Deno.env.get("SUPABASE_URL")!;
const SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization, apikey, content-type","access-control-allow-methods":"POST,OPTIONS"};
async function call(path:string,req:Request){const r=await fetch(BASE+"/functions/v1/"+path,{method:"POST",headers:forwardedAdminHeaders(req),body:"{}",signal:AbortSignal.timeout(65000)});const body=await r.json().catch(()=>({error:"Non-JSON response"}));return {http_status:r.status,ok:r.ok&&body?.ok===true,body};}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return new Response(JSON.stringify({ok:false,error:"POST required"}),{status:405,headers:H});
 const authFailure=await adminAuthFailure(req);if(authFailure)return authFailure;
 try{
  if(!BASE)throw new Error("Supabase URL is not configured");
  const balance=await call("central-wallet-nbd-balance-refresh",req);
  if(!balance.ok)return new Response(JSON.stringify({ok:false,stage:"balance_refresh",balance,valuation_skipped:true,topup_available:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false}),{status:409,headers:H});
  const valuation=await call("central-wallet-sell-valuation",req);
  const results=Array.isArray(valuation.body?.results)?valuation.body.results:[];
  const nbd=results.find((x:any)=>x.chain==="solana"&&String(x.token??"").toUpperCase()==="NBD");
  let capacity:any={ok:false,topup_available:false,blocker:"capacity_check_not_run"};
  if(valuation.ok&&nbd?.status==="verified"&&SERVICE){
   const cr=await fetch(BASE+"/rest/v1/rpc/get_verified_nbd_topup_capacity",{method:"POST",headers:{apikey:SERVICE,authorization:"Bearer "+SERVICE,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage"},body:"{}",signal:AbortSignal.timeout(15000)});
   const ct=await cr.text();
   try{capacity=JSON.parse(ct);}catch{capacity={ok:false,error:ct.slice(0,500)};}
   if(!cr.ok)capacity={ok:false,http_status:cr.status,error:capacity};
  }else if(!SERVICE){capacity={ok:false,topup_available:false,blocker:"service_role_key_missing"};}
  return new Response(JSON.stringify({ok:valuation.ok&&nbd?.status==="verified",pipeline:"central_wallet_nbd_valuation_pipeline",version:2,balance_refresh:balance.body,valuation:{http_status:valuation.http_status,ok:valuation.ok,nbd_result:nbd??null,assets_checked:valuation.body?.assets_checked??null,verified_assets:valuation.body?.verified_assets??null},topup_capacity:capacity,next_step:capacity?.topup_available?"Capacity checked. Obtain a fresh six-leg return quote before optimizer calculation.":"Valuation completed, but top-up capacity is unavailable or expired; do not calculate a subsidy.",trading_enabled:false,signing_enabled:false,approvals_enabled:false,broadcasting_enabled:false,swaps_enabled:false,transfers_enabled:false,funds_moved:false}),{status:valuation.ok&&nbd?.status==="verified"?200:409,headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e),trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,funds_moved:false}),{status:500,headers:H});}
});