import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";
const BASE=Deno.env.get("SUPABASE_URL")??"";
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type","access-control-allow-methods":"GET,OPTIONS"};
const out=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:H});
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET required",read_only:true},405);
 try{
  if(!BASE||!KEY)throw new Error("Server configuration unavailable.");
  const authFailure=await adminAuthFailure(req);if(authFailure)return authFailure;
  const u=new URL(req.url);
  const principal=Number(u.searchParams.get("principal_usdc")??"10");
  if(!Number.isFinite(principal)||principal<=0||principal>1000) return out({ok:false,error:"principal_usdc must be greater than 0 and at most 1000"},400);
  const refresh=await fetch(BASE+"/functions/v1/central-wallet-balance-snapshot",{method:"POST",headers:forwardedAdminHeaders(req),body:"{}",signal:AbortSignal.timeout(60000)});
  const refreshBody=await refresh.json().catch(()=>null);
  if(!refresh.ok||refreshBody?.ok!==true)throw new Error("Central wallet live balance refresh failed: "+JSON.stringify(refreshBody).slice(0,500));
  const headers={apikey:KEY,Authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};
  const [invRes,policyRes]=await Promise.all([
   fetch(BASE+"/rest/v1/inventory?select=chain,token_symbol,token_address,available_amount,reserved_amount,verification_status,observed_at,valuation_status,value_usd,valuation_expires_at,wallet_address&order=chain,token_symbol",{headers,signal:AbortSignal.timeout(20000)}),
   fetch(BASE+"/rest/v1/return_cycle_wait_policy?select=tier_1_seconds,tier_2_seconds,tier_3_seconds,tier_1_profit_bps,tier_2_profit_bps,tier_3_profit_bps,tier_4_profit_bps,maximum_wait_seconds&singleton=eq.true",{headers:{...headers,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(15000)})
  ]);
  if(!invRes.ok||!policyRes.ok)throw new Error("Could not load verified wallet inventory or wait policy.");
  const inventory=await invRes.json(),pRows=await policyRes.json(),policy=pRows?.[0];
  if(!policy)throw new Error("Return wait policy is missing.");
  const now=Date.now();
  const assets=(inventory??[]).map((x:any)=>{
   const reserved=Number(x.reserved_amount??0),available=Number(x.available_amount??0);
   const valuationFresh=x.valuation_status==="verified"&&x.valuation_expires_at&&Date.parse(x.valuation_expires_at)>now;
   const balanceFresh=x.verification_status==="verified"&&x.observed_at&&now-Date.parse(x.observed_at)<=60000;
   return {...x,unreserved_amount:Math.max(0,available-reserved),balance_fresh:!!balanceFresh,valuation_fresh:!!valuationFresh,eligible_working_value_usd:balanceFresh&&valuationFresh?Math.max(0,available-reserved)*Number(x.value_usd??0)/Math.max(available,0.0000000001):0};
  });
  const eligible=assets.reduce((n:number,x:any)=>n+Number(x.eligible_working_value_usd??0),0);
  const tiers=[
   {wait_from_hours:0,wait_to_hours:6,profit_bps:policy.tier_1_profit_bps},
   {wait_from_hours:6,wait_to_hours:12,profit_bps:policy.tier_2_profit_bps},
   {wait_from_hours:12,wait_to_hours:18,profit_bps:policy.tier_3_profit_bps},
   {wait_from_hours:18,wait_to_hours:24,profit_bps:policy.tier_4_profit_bps}
  ].map((t:any)=>({...t,estimated_profit_usdc:(principal*t.profit_bps/10000).toFixed(6),estimated_total_return_usdc:(principal*(1+t.profit_bps/10000)).toFixed(6),estimate_only:true}));
  return out({ok:true,planner:"central_wallet_available_capital_and_wait_return_plan",version:1,live_balance_refresh:{ok:true,assets_observed:refreshBody.assets_observed,observed_at:refreshBody.observed_at},central_wallet_working_capital:{eligible_verified_unreserved_value_usd:eligible.toFixed(6),assets,valuation_rule:"Only fresh, verified USD valuations count toward eligible working capital. Unvalued or stale assets remain visible but count as zero eligible USD.",no_funds_moved:true},participant_estimate:{principal_usdc:principal.toFixed(6),wait_tiers:tiers,maximum_wait_hours:24,estimate_is_not_guaranteed_profit:true,final_return_must_be_covered_by_realized_cycle_profit:true},fee_allocation:{cycle_support_reserve_percent:70,platform_percent:30},controls:{read_only:true,queue_enabled:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false},generated_at:new Date().toISOString()});
 }catch(e){return out({ok:false,error:e instanceof Error?e.message:String(e),read_only:true,funds_moved:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false},200);}
});