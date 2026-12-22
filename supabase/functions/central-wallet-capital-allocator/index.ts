import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!, KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD");
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"GET,OPTIONS"};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
async function rows(path:string){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(15000)});
 const t=await r.text();if(!r.ok)throw new Error("Database read failed: "+t.slice(0,250));return t?JSON.parse(t):[];
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET_required",read_only:true},405);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return out({ok:false,error:"Admin_authentication_failed"},401);
 try{
  if(!SUPABASE_URL||!KEY)throw new Error("Supabase server configuration unavailable");
  const [policyRows,inventory,fees,ledger,queue]=await Promise.all([
   rows("startup_capital_policy?select=singleton,startup_allocation_bps,protected_wallet_bps,require_full_principal_replenishment,max_valuation_age_seconds,enabled,max_startup_budget_usd&singleton=eq.true"),
   rows("inventory?select=chain,token_symbol,token_address,available_amount,reserved_amount,verification_status,observed_at,valuation_status,value_usd,valuation_expires_at,wallet_address"),
   rows("creator_fee_revenue_ledger?select=id,idempotency_key,fee_value_usd,valuation_source,collection_status,deposit_status,deposit_verified_at,central_wallet_deposit_tx_hash,reserve_allocation_usd,platform_retained_usd"),
   rows("startup_capital_ledger?select=cycle_key,idempotency_key,event_type,amount_usd,recorded_at&order=recorded_at.asc"),
   rows("trade_queue?select=id,status,requested_amount_usd,created_at,round_cycle_batch_id&order=created_at.asc&limit=500")
  ]);
  const policy=policyRows?.[0];if(!policy)throw new Error("Startup capital policy is missing");
  const now=Date.now(),maxAge=Number(policy.max_valuation_age_seconds??60);
  const assets=(inventory??[]).map((a:any)=>{
   const available=Number(a.available_amount??0),reserved=Number(a.reserved_amount??0),unreserved=Math.max(0,available-reserved);
   const balanceFresh=a.verification_status==="verified"&&a.observed_at&&now-Date.parse(a.observed_at)<=maxAge*1000;
   const valuationFresh=a.valuation_status==="verified"&&a.valuation_expires_at&&Date.parse(a.valuation_expires_at)>now;
   const usd=balanceFresh&&valuationFresh&&available>0?unreserved*Number(a.value_usd??0)/available:0;
   return {chain:a.chain,token_symbol:a.token_symbol,token_address:a.token_address,available_amount:String(available),reserved_amount:String(reserved),unreserved_amount:String(unreserved),eligible_working_value_usd:usd,balance_fresh:!!balanceFresh,valuation_fresh:!!valuationFresh,exclusion_reason:!balanceFresh?"balance_not_fresh_verified":!valuationFresh?"valuation_not_fresh_verified":null};
  });
  const depositedFees=(fees??[]).filter((f:any)=>f.collection_status==="confirmed"&&f.deposit_status==="verified"&&f.deposit_verified_at&&f.central_wallet_deposit_tx_hash);
  const verifiedFees=depositedFees.filter((f:any)=>String(f.valuation_source??"").startsWith("independent_"));
  const valuationPendingFeeCount=depositedFees.length-verifiedFees.length;
  const feeTotal=verifiedFees.reduce((s:number,f:any)=>s+Math.max(0,Number(f.fee_value_usd??0)),0);
  const startupTarget=Math.max(0,Number(policy.max_startup_budget_usd??0));
  const postedRecovery=(ledger??[]).filter((x:any)=>["principal_returned","capital_recovered","startup_capital_recovered"].includes(x.event_type)).reduce((s:number,x:any)=>s+Math.max(0,Number(x.amount_usd??0)),0);
  const outstandingBeforeFees=Math.max(0,startupTarget-postedRecovery);
  const recovery70=Math.min(feeTotal*0.70,outstandingBeforeFees);
  const compound30=feeTotal*0.30;
  const recovered=Math.min(startupTarget,postedRecovery+recovery70);
  const outstanding=Math.max(0,startupTarget-recovered);
  const activeStatuses=new Set(["queued","pending","processing","reserved","ready","waiting","in_progress"]);
  const activeQueue=(queue??[]).filter((x:any)=>activeStatuses.has(String(x.status).toLowerCase()));
  const queuedUsd=activeQueue.reduce((s:number,x:any)=>s+Math.max(0,Number(x.requested_amount_usd??0)),0);
  const eligibleUsd=assets.reduce((s:number,a:any)=>s+Number(a.eligible_working_value_usd??0),0);
  return out({ok:true,allocator:"central_wallet_capital_and_startup_recovery_allocator",version:5,read_only:true,capital:{eligible_verified_unreserved_wallet_value_usd:eligibleUsd.toFixed(6),assets},queue:{active_entries:activeQueue.length,active_requested_usd:queuedUsd.toFixed(6),queue_is_not_funded_by_participant_principal:true},creator_fee_policy:{basis:"Only confirmed fees with independently verified central-wallet deposit transaction are counted",verified_fee_deposits:depositedFees.length,independently_valued_fee_deposits:verifiedFees.length,valuation_pending_fee_deposits:valuationPendingFeeCount,verified_fee_value_usd:feeTotal.toFixed(6),startup_capital_recovery_percent:70,working_capital_replenishment_percent:30,startup_recovery_allocation_usd:recovery70.toFixed(6),working_capital_replenishment_usd:compound30.toFixed(6)},startup_capital_recovery:{starting_capital_target_usd:startupTarget.toFixed(6),ledger_verified_recovery_usd:postedRecovery.toFixed(6),fee_recovery_allocation_usd:recovery70.toFixed(6),recovered_toward_target_usd:recovered.toFixed(6),outstanding_usd:outstanding.toFixed(6),other_ledger_recovery_reported_separately_usd:postedRecovery.toFixed(6),fully_recovered:outstanding<=0},controls:{funds_moved:false,fees_claimed:false,transfers_enabled:false,swaps_enabled:false,signing_enabled:false,broadcasting_enabled:false,queue_allocation_enabled:false,execution_enabled:false},generated_at:new Date().toISOString()});
 }catch(e){return out({ok:false,error:e instanceof Error?e.message:String(e),read_only:true,funds_moved:false,execution_enabled:false},200);}
});