import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!,KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization, apikey, content-type","access-control-allow-methods":"GET,OPTIONS"};
const out=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:H});
async function get(path:string){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(15000)});
 const t=await r.text();if(!r.ok)throw new Error("Recovery gate data read failed: "+t.slice(0,250));return t?JSON.parse(t):[];
}
function recoveryPathValid(e:any){
 const p=e?.recovery_path;
 if(!p||typeof p!=="object")return {ok:false,reason:"recovery_path_evidence_missing"};
 const required=["route_id","source_chain","source_asset","destination_chain","destination_asset","expected_recovery_amount_usd","max_slippage_bps","deadline_at","verification_source","verified_at","independent_quote_id"];
 const missing=required.filter(k=>p[k]===undefined||p[k]===null||p[k]==="");
 if(missing.length)return {ok:false,reason:"recovery_path_fields_missing",missing};
 const deadline=Date.parse(String(p.deadline_at)),verified=Date.parse(String(p.verified_at));
 if(!Number.isFinite(deadline)||deadline<=Date.now())return {ok:false,reason:"recovery_path_expired_or_invalid"};
 if(!Number.isFinite(verified)||verified>Date.now()||Date.now()-verified>60000)return {ok:false,reason:"recovery_path_verification_stale"};
 const amount=Number(p.expected_recovery_amount_usd),slip=Number(p.max_slippage_bps);
 if(!(amount>0)||!(slip>=0&&slip<=10000))return {ok:false,reason:"recovery_path_amount_or_slippage_invalid"};
 return {ok:true,route_id:p.route_id,expected_recovery_amount_usd:amount,max_slippage_bps:slip,deadline_at:p.deadline_at,verification_source:p.verification_source,independent_quote_id:p.independent_quote_id};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET_required",read_only:true},405);
 const authFailure=await adminAuthFailure(req);if(authFailure)return authFailure;
 try{
  const [reservations,settlements]=await Promise.all([
   get("platform_operating_capital_reservations?select=id,operating_capital_id,cycle_key,amount_usd,status,wallet_balance_evidence,authorization_ref,reserved_at,released_at,settlement_tx_hash,settled_at&order=created_at.desc&limit=100"),
   get("settlement_reconciliation?select=id,cycle_id,leg_id,chain,tx_hash,confirmations,chain_confirmed,expected_input,actual_input,expected_output,actual_output,actual_network_fee_usd,reconciliation_status,observed_at&order=observed_at.desc&limit=200")
  ]);
  const active=(reservations??[]).filter((r:any)=>["reserved","in_flight","pending_settlement"].includes(String(r.status).toLowerCase()));
  const evaluated=active.map((r:any)=>{
   const path=recoveryPathValid(r.wallet_balance_evidence);
   const auth=typeof r.authorization_ref==="string"&&r.authorization_ref.trim().length>0;
   const settlementTx=typeof r.settlement_tx_hash==="string"&&r.settlement_tx_hash.trim().length>0;
   const settled=String(r.status).toLowerCase()==="settled"&&settlementTx&&!!r.settled_at;
   const blockers:string[]=[];
   if(!auth)blockers.push("explicit_authorization_reference_missing");
   if(!path.ok)blockers.push(path.reason ?? "recovery_path_evidence_invalid");
   else if(Number(path.expected_recovery_amount_usd)<Number(r.amount_usd??0))blockers.push("recovery_amount_below_outgoing_capital_amount");
   if(!settled&&String(r.status).toLowerCase()==="pending_settlement")blockers.push("outgoing_transfer_not_settled");
   return {reservation_id:r.id,cycle_key:r.cycle_key,amount_usd:Number(r.amount_usd??0),status:r.status,authorization_reference_present:auth,recovery_path:path,settlement_tx_present:settlementTx,settled_at:r.settled_at??null,decision:blockers.length===0?"RECOVERY_PATH_EVIDENCE_PRESENT_NOT_EXECUTION_AUTHORIZATION":"BLOCKED",blockers};
  });
  const settlementSummary=(settlements??[]).slice(0,50).map((s:any)=>({id:s.id,cycle_id:s.cycle_id,leg_id:s.leg_id,chain:s.chain,tx_hash_present:!!s.tx_hash,confirmations:Number(s.confirmations??0),chain_confirmed:s.chain_confirmed===true,reconciliation_status:s.reconciliation_status,actual_network_fee_usd:s.actual_network_fee_usd===null?null:Number(s.actual_network_fee_usd),observed_at:s.observed_at}));
  const blockers:string[]=[];
  if(active.length===0)blockers.push("no_active_operating_capital_reservations_to_validate");
  if(evaluated.some((x:any)=>x.decision==="BLOCKED"))blockers.push("one_or_more_outgoing_reservations_lack_complete_recovery_evidence");
  return out({ok:true,gate:"outgoing_funds_recovery_and_settlement_evidence",version:1,read_only:true,decision:blockers.length===0?"EVIDENCE_PRESENT_REQUIRES_SEPARATE_EXECUTION_GATE":"BLOCKED",reservations_examined:active.length,reservations:evaluated,settlement_records_examined:settlementSummary.length,settlement_records:settlementSummary,blockers,limitations:["This gate validates stored evidence only; it does not independently prove a route will recover funds.","Settlement records are listed separately because the current schema does not expose a verified reservation-to-settlement foreign-key mapping here.","A passing result is not permission to transfer, swap, sign, broadcast, or pay out."],controls:{funds_moved:false,transfers_enabled:false,swaps_enabled:false,signing_enabled:false,broadcasting_enabled:false,payouts_enabled:false,execution_authorized:false},generated_at:new Date().toISOString()});
 }catch(e){return out({ok:false,error:e instanceof Error?e.message:String(e),read_only:true,funds_moved:false,execution_authorized:false},200);}
});