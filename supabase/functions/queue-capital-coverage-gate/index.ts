import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!,KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD");
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"GET,OPTIONS"};
const out=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:H});
async function get(path:string){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(15000)});
 const t=await r.text();if(!r.ok)throw new Error("Queue data read failed: "+t.slice(0,250));return t?JSON.parse(t):[];
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET_required",read_only:true},405);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return out({ok:false,error:"Admin_authentication_failed"},401);
 try{
  const allocatorResponse=await fetch(SUPABASE_URL+"/functions/v1/central-wallet-capital-allocator",{headers:{apikey:KEY,authorization:"Bearer "+KEY,"x-admin-password":ADMIN},signal:AbortSignal.timeout(25000)});
  const allocator=await allocatorResponse.json().catch(()=>null);
  if(!allocatorResponse.ok||allocator?.ok!==true)throw new Error("Central-wallet capital allocator unavailable: "+String(allocator?.error??allocatorResponse.status));
  const [batches,members,queueRows,controls]=await Promise.all([
   get("round_cycle_batches?select=id,lane,batch_number,status,total_requested_usd,member_count,created_at&lane=eq.return&status=in.(collecting,ready_for_preflight,preflight_blocked,awaiting_confirmations,processing)&order=batch_number.asc,created_at.asc&limit=100"),
   get("round_cycle_batch_members?select=batch_id,queue_id,requested_amount_usd,member_position,lane&lane=eq.return&order=member_position.asc&limit=1000"),
   get("trade_queue?select=id,status,cycle_direction,original_usdc,refund_due_usdc,round_cycle_batch_id,created_at&cycle_direction=eq.return&limit=1000"),
   get("queue_controls?select=queue_enabled,max_concurrent_cycles,max_trade_usd,max_daily_volume_usd&singleton=eq.true")
  ]);
  const head=batches?.[0]??null;
  const cap=Number(allocator.capital?.eligible_verified_unreserved_wallet_value_usd??0);
  const headMembers=head?(members??[]).filter((m:any)=>m.batch_id===head.id):[];
  const byId=new Map((queueRows??[]).map((q:any)=>[q.id,q]));
  const detail=headMembers.map((m:any)=>{const q:any=byId.get(m.queue_id);return {queue_id:m.queue_id,position:m.member_position,requested_usd:Number(m.requested_amount_usd??0),queue_status:q?.status??"missing",principal_verified_record_present:Number(q?.refund_due_usdc??q?.original_usdc??0)>0};});
  const requested=head?detail.reduce((s:number,m:any)=>s+m.requested_usd,0):0;
  const allMembersPresent=detail.length>0&&detail.every((m:any)=>m.queue_status!=="missing");
  const allStatusesEligible=detail.length>0&&detail.every((m:any)=>["queued","awaiting_review","ready"].includes(String(m.queue_status).toLowerCase()));
  const enough=cap>0&&cap>=requested;
  const queueEnabled=controls?.[0]?.queue_enabled===true;
  const blockers:string[]=[];
  if(!head)blockers.push("no_open_return_batch");
  if(!queueEnabled)blockers.push("queue_disabled");
  if(!allocator.capital?.assets?.length||cap<=0)blockers.push("no_fresh_verified_unreserved_central_wallet_capital");
  if(head&&!allMembersPresent)blockers.push("batch_member_or_queue_record_missing");
  if(head&&!allStatusesEligible)blockers.push("one_or_more_queue_items_not_in_allocatable_status");
  if(head&&!enough)blockers.push("central_wallet_capital_below_fifo_batch_requirement");
  return out({ok:true,gate:"fifo_queue_central_wallet_capital_coverage",version:1,read_only:true,fifo:{policy:"oldest unresolved return batch only",head_batch:head?{batch_id:head.id,batch_number:head.batch_number,status:head.status,member_count:head.member_count,requested_usd:requested.toFixed(6),members:detail}:null,later_batches_examined:false},capital:{eligible_verified_unreserved_usd:cap.toFixed(6),source:"central-wallet-capital-allocator",participant_principal_counted_as_working_capital:false},coverage:{status:blockers.length===0?"CAPITAL_COVERAGE_READY_FOR_OTHER_GATES":"BLOCKED",enough_verified_wallet_capital:enough,requested_usd:requested.toFixed(6),shortfall_usd:Math.max(0,requested-cap).toFixed(6),blockers},controls:{queue_enabled:queueEnabled,allocation_or_reservation_performed:false,participant_funds_used:false,central_wallet_funds_moved:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,execution_enabled:false},generated_at:new Date().toISOString()});
 }catch(e){return out({ok:false,error:e instanceof Error?e.message:String(e),read_only:true,allocation_performed:false,funds_moved:false,execution_enabled:false},200);}
});