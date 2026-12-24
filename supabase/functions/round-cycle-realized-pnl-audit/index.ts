import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { calculateVerifiedNetPnl, isZeroSponsorshipComponent, verifySixLegRoundTripLinkage } from "../_shared/nbd-nbb-evidence-contract.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")??"",KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"",ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"GET,POST,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
async function rows(path:string){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(20000)});
 const body=await r.text();if(!r.ok)throw new Error("DB_READ_"+r.status+":"+body.slice(0,300));return body?JSON.parse(body):[];
}

async function loadSixLegLinkage(trip:any){
 try{
  const parents=await rows("round_trip_accounting?round_trip_key=eq."+encodeURIComponent(String(trip.round_trip_key??""))+"&select=id,round_trip_key,cycle_1_id,cycle_2_id,usdg_link_amount&limit=2");
  if(!Array.isArray(parents)||parents.length!==1)return {verified:false,failedChecks:["UNIQUE_SIX_LEG_ACCOUNTING_PARENT_MISSING_OR_AMBIGUOUS"]};
  const rt=parents[0];
  const [c1,c2,l1,l2]=await Promise.all([
   rows("cycle_accounting?id=eq."+encodeURIComponent(rt.cycle_1_id)+"&select=id,cycle_type,status,start_asset,end_asset,start_amount,end_amount&limit=2"),
   rows("cycle_accounting?id=eq."+encodeURIComponent(rt.cycle_2_id)+"&select=id,cycle_type,status,start_asset,end_asset,start_amount,end_amount&limit=2"),
   rows("cycle_leg_accounting?cycle_id=eq."+encodeURIComponent(rt.cycle_1_id)+"&select=cycle_id,leg_number,from_asset,to_asset,input_amount,output_amount,status,tx_hash,source_tx_hash,destination_tx_hash&order=leg_number.asc"),
   rows("cycle_leg_accounting?cycle_id=eq."+encodeURIComponent(rt.cycle_2_id)+"&select=cycle_id,leg_number,from_asset,to_asset,input_amount,output_amount,status,tx_hash,source_tx_hash,destination_tx_hash&order=leg_number.asc")
  ]);
  if(c1.length!==1||c2.length!==1)return {verified:false,failedChecks:["SIX_LEG_CYCLE_PARENT_MISSING_OR_AMBIGUOUS"]};
  return verifySixLegRoundTripLinkage({cycle1:c1[0],cycle2:c2[0],cycle1Legs:l1,cycle2Legs:l2,roundTrip:rt,settlement:{
   forward_source_tx_hash:String(trip.forward_source_tx_hash??""),forward_destination_tx_hash:String(trip.forward_destination_tx_hash??""),
   forward_nbb_amount:String(trip.forward_nbb_amount??""),return_source_tx_hash:String(trip.return_source_tx_hash??""),
   return_destination_tx_hash:String(trip.return_destination_tx_hash??""),return_nbd_amount:String(trip.return_nbd_amount??""),
   settlement_evidence_verified:trip.settlement_evidence_verified===true
  }});
 }catch{return {verified:false,failedChecks:["SIX_LEG_ACCOUNTING_RECORD_READ_FAILED"]};}
}
const num=(v:any)=>{if(v===null||v===undefined||v==="")return null;const n=Number(v);return Number.isFinite(n)?n:null;};
const close=(a:number,b:number)=>Math.abs(a-b)<=0.0000001;

async function write(path:string,method:string,body:unknown){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{method,headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage","prefer":"return=representation"},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 const t=await r.text();let data:any=null;try{data=t?JSON.parse(t):null;}catch{data=t;}return {ok:r.ok,status:r.status,data};
}
async function digestEvidence(t:any,events:any[]){
 const relevant=events.filter((e:any)=>["forward_quote_observed","forward_settlement_verified","return_quote_observed","return_settlement_verified","valuation_candidate_observed","cost_evidence_observed","cost_evidence_verified"].includes(e.event_type)).sort((a:any,b:any)=>String(a.observed_at).localeCompare(String(b.observed_at)));
 const payload={
  round_trip_id:t.id,round_trip_key:t.round_trip_key,queue_id:t.queue_id,
  initial_nbd_amount:t.initial_nbd_amount,initial_value_usdc:t.initial_value_usdc,initial_valuation_snapshot:t.initial_valuation_snapshot,
  forward_quoted_nbb_amount:t.forward_quoted_nbb_amount,forward_quote_reference:t.forward_quote_reference,forward_quote_snapshot:t.forward_quote_snapshot,
  forward_nbb_amount:t.forward_nbb_amount,forward_source_tx_hash:t.forward_source_tx_hash,forward_destination_tx_hash:t.forward_destination_tx_hash,forward_settlement_evidence:t.forward_settlement_evidence,forward_settled_at:t.forward_settled_at,forward_linkage_verified:t.forward_linkage_verified,
  return_quoted_nbd_amount:t.return_quoted_nbd_amount,return_quote_reference:t.return_quote_reference,return_quote_snapshot:t.return_quote_snapshot,
  return_nbd_amount:t.return_nbd_amount,return_source_tx_hash:t.return_source_tx_hash,return_destination_tx_hash:t.return_destination_tx_hash,return_settlement_evidence:t.return_settlement_evidence,return_settled_at:t.return_settled_at,return_linkage_verified:t.return_linkage_verified,
  final_nbd_value_usdc:t.final_nbd_value_usdc,final_valuation_snapshot:t.final_valuation_snapshot,final_valued_at:t.final_valued_at,
  verified_cost_usdc:t.verified_cost_usdc,verified_costs_complete:t.verified_costs_complete,settlement_evidence_verified:t.settlement_evidence_verified,
  evidence_events:relevant.map((e:any)=>({event_type:e.event_type,evidence:e.evidence,observed_at:e.observed_at}))
 };
 const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(payload)));
 return Array.from(new Uint8Array(bytes)).map(x=>x.toString(16).padStart(2,"0")).join("");
}
async function authenticatedUser(req:Request){
 const auth=req.headers.get("authorization")??"";
 if(!auth.startsWith("Bearer "))return {error:"REVIEWER_SESSION_REQUIRED",status:401};
 const r=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:KEY,authorization:auth},signal:AbortSignal.timeout(12000)});
 if(!r.ok)return {error:"REVIEWER_SESSION_INVALID",status:401};
 const user=await r.json().catch(()=>null);
 return user?.id?{user}:{error:"REVIEWER_ID_UNAVAILABLE",status:401};
}
async function registerReviewer(req:Request,body:any){
 const identity=await authenticatedUser(req);
 if(identity.error)return reply({ok:false,error:identity.error},identity.status);
 const caller=identity.user,userId=String(caller.id);
 const action=String(body?.action??"");
 if(action==="bootstrap_project_admin"){
  if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"BOOTSTRAP_ADMIN_SECRET_REQUIRED"},401);
  if(!(caller.email_confirmed_at||caller.phone_confirmed_at)||(caller.banned_until&&Date.parse(caller.banned_until)>Date.now()))return reply({ok:false,error:"BOOTSTRAP_ACCOUNT_MUST_BE_CONFIRMED_AND_ACTIVE"},403);
  const active=await rows("nbd_nbb_round_trip_admin_registry?reviewer_role=eq.project_admin&is_active=eq.true&select=user_id&limit=1");
  if(Array.isArray(active)&&active.length)return reply({ok:false,error:"PROJECT_ADMIN_ALREADY_BOOTSTRAPPED"},409);
  const result=await write("nbd_nbb_round_trip_admin_registry","POST",{user_id:userId,reviewer_role:"project_admin",is_active:true,activated_at:new Date().toISOString(),activated_by:userId});
  if(!result.ok)return reply({ok:false,error:"PROJECT_ADMIN_REGISTRATION_FAILED",detail:result.data},502);
  return reply({ok:true,decision:"PROJECT_ADMIN_BOOTSTRAPPED",reviewer_user_id:userId,reviewer_role:"project_admin"});
 }
 if(action==="register_independent_reviewer"){
  const callerRole=await rows("nbd_nbb_round_trip_admin_registry?user_id=eq."+encodeURIComponent(userId)+"&is_active=eq.true&select=reviewer_role&limit=1");
  if(!Array.isArray(callerRole)||callerRole[0]?.reviewer_role!=="project_admin")return reply({ok:false,error:"ACTIVE_PROJECT_ADMIN_REQUIRED"},403);
  const target=String(body?.reviewer_user_id??"");
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target)||target===userId)return reply({ok:false,error:"DISTINCT_VALID_REVIEWER_USER_ID_REQUIRED"},400);
  const targetResponse=await fetch(SUPABASE_URL+"/auth/v1/admin/users/"+encodeURIComponent(target),{headers:{apikey:KEY,authorization:"Bearer "+KEY},signal:AbortSignal.timeout(12000)});
  const targetData=await targetResponse.json().catch(()=>null);
  const targetUser=targetData?.user??targetData;
  if(!targetResponse.ok||String(targetUser?.id??"")!==target)return reply({ok:false,error:"TARGET_SUPABASE_AUTH_USER_NOT_FOUND"},404);
  if(!(targetUser.email_confirmed_at||targetUser.phone_confirmed_at)||targetUser.banned_until&&Date.parse(targetUser.banned_until)>Date.now())return reply({ok:false,error:"TARGET_REVIEWER_MUST_HAVE_CONFIRMED_ACTIVE_AUTH_ACCOUNT"},409);
  const result=await write("nbd_nbb_round_trip_admin_registry","POST",{user_id:target,reviewer_role:"independent_reviewer",is_active:true,activated_at:new Date().toISOString(),activated_by:userId});
  if(!result.ok)return reply({ok:false,error:"INDEPENDENT_REVIEWER_REGISTRATION_FAILED",detail:result.data},502);
  return reply({ok:true,decision:"INDEPENDENT_REVIEWER_REGISTERED",reviewer_user_id:target,reviewer_role:"independent_reviewer",activated_by:userId});
 }
 return reply({ok:false,error:"UNSUPPORTED_REGISTRATION_ACTION"},400);
}
async function allocateCreatorFeeTreasury(req:Request,body:any){
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED",treasury_allocation_posted:false},401);
 const id=String(body?.creator_fee_id??"");
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))return reply({ok:false,error:"VALID_CREATOR_FEE_ID_REQUIRED"},400);
 const result=await write("rpc/allocate_verified_creator_fee_treasury","POST",{p_creator_fee_id:id});
 if(!result.ok||result.data?.ok!==true)return reply({ok:false,error:"VERIFIED_CREATOR_FEE_TREASURY_ALLOCATION_FAILED",detail:result.data},409);
 return reply({ok:true,decision:"CREATOR_FEE_TREASURY_ALLOCATION_POSTED",allocation:result.data,internal_accounting_only:true,wallet_transfer_enabled:false,funds_moved:false});
}
async function submitTwoPersonReview(req:Request,body:any){
 const auth=req.headers.get("authorization")??"";
 if(!auth.startsWith("Bearer "))return reply({ok:false,error:"REVIEWER_SESSION_REQUIRED"},401);
 const userResponse=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:KEY,authorization:auth},signal:AbortSignal.timeout(12000)});
 if(!userResponse.ok)return reply({ok:false,error:"REVIEWER_SESSION_INVALID"},401);
 const user=await userResponse.json().catch(()=>null),userId=String(user?.id??"");
 if(!userId)return reply({ok:false,error:"REVIEWER_ID_UNAVAILABLE"},401);
 const roundTripId=String(body?.round_trip_id??""),decision=String(body?.decision??""),suppliedDigest=String(body?.evidence_digest??"");
 if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roundTripId)||!["approve","reject"].includes(decision)||!/^[0-9a-f]{64}$/.test(suppliedDigest))return reply({ok:false,error:"ROUND_TRIP_ID_DECISION_AND_CURRENT_EVIDENCE_DIGEST_REQUIRED"},400);
 const registry=await rows("nbd_nbb_round_trip_admin_registry?user_id=eq."+encodeURIComponent(userId)+"&is_active=eq.true&select=user_id,reviewer_role&limit=1");
 const reviewer=Array.isArray(registry)?registry[0]:null;
 if(!reviewer||!["project_admin","independent_reviewer"].includes(reviewer.reviewer_role))return reply({ok:false,error:"REVIEWER_NOT_REGISTERED_OR_NOT_ACTIVE"},403);
 const tripRows=await rows("nbd_nbb_round_trips?id=eq."+encodeURIComponent(roundTripId)+"&select=*&limit=1");
 const trip=Array.isArray(tripRows)?tripRows[0]:null;
 if(!trip)return reply({ok:false,error:"ROUND_TRIP_NOT_FOUND"},404);
 const sixLegLinkage=await loadSixLegLinkage(trip);
 if(!sixLegLinkage.verified)return reply({ok:false,error:"SIX_LEG_ACCOUNTING_LINKAGE_NOT_VERIFIED",failed_checks:sixLegLinkage.failedChecks},409);
 if(trip.status==="valued"&&trip.net_pnl_verified===true&&trip.net_pnl_evidence_digest===suppliedDigest)return reply({ok:true,idempotent:true,decision:"ROUND_TRIP_PNL_ALREADY_VERIFIED",round_trip_id:roundTripId,net_pnl_usdc:trip.net_pnl_usdc,net_return_bps:trip.net_return_bps});
 if(trip.status!=="return_settled"||trip.settlement_evidence_verified!==true||trip.forward_linkage_verified!==true||trip.return_linkage_verified!==true||trip.verified_costs_complete!==true)return reply({ok:false,error:"SETTLEMENT_AND_ALL_VERIFIED_COSTS_REQUIRED_BEFORE_REVIEW"},409);
 const events=await rows("nbd_nbb_round_trip_events?round_trip_id=eq."+encodeURIComponent(roundTripId)+"&select=event_type,evidence,observed_at&order=observed_at.asc&limit=1000");
 const currentDigest=await digestEvidence(trip,events);
 if(currentDigest!==suppliedDigest)return reply({ok:false,error:"EVIDENCE_DIGEST_MISMATCH_REFRESH_AUDIT_BEFORE_REVIEW",current_evidence_digest:currentDigest},409);
 const initialSnapshot=trip.initial_valuation_snapshot?.exact_amount_valuation;
 const finalSnapshot=trip.final_valuation_snapshot?.exact_amount_valuation;
 const initialValue=num(trip.initial_value_usdc),finalValue=num(trip.final_nbd_value_usdc),costs=num(trip.verified_cost_usdc);
 const marketAttested=(snapshot:any)=>snapshot?.independent_market_source_passed===true&&snapshot?.independent_market_attestation?.provider==="GeckoTerminal"&&snapshot?.independent_market_attestation?.accepted===true&&Number.isFinite(Number(snapshot?.exact_amount_valuation?.market_cross_check?.gecko_dexscreener_price_difference_bps))&&Number(snapshot.exact_amount_valuation.market_cross_check.gecko_dexscreener_price_difference_bps)<=100;
 if(!initialSnapshot||!finalSnapshot||trip.initial_valuation_snapshot?.stage!=="initial"||trip.final_valuation_snapshot?.stage!=="final"||trip.initial_valuation_snapshot?.valuation_eligible!==true||trip.final_valuation_snapshot?.valuation_eligible!==true||!marketAttested(trip.initial_valuation_snapshot)||!marketAttested(trip.final_valuation_snapshot)||trip.initial_valuation_snapshot?.time_alignment_passed!==true||trip.final_valuation_snapshot?.time_alignment_passed!==true||initialValue===null||initialValue<=0||finalValue===null||finalValue<=0||costs===null||costs<0||!close(Number(initialSnapshot.conservative_value_usdc),initialValue)||!close(Number(finalSnapshot.conservative_value_usdc),finalValue)||!close(Number(initialSnapshot.input_nbd),Number(trip.initial_nbd_amount))||!close(Number(finalSnapshot.input_nbd),Number(trip.return_nbd_amount)))return reply({ok:false,error:"BOTH_TIME_ALIGNED_EXACT_AMOUNT_VALUATIONS_REQUIRE_GECKOTERMINAL_ATTESTATION_AND_MUST_MATCH_SETTLED_NBD_AMOUNTS"},409);
 const targetBps=Number(trip.target_return_bps);
 if(!Number.isInteger(targetBps)||targetBps<200||targetBps>500)return reply({ok:false,error:"ROUND_TRIP_TARGET_MUST_REMAIN_WITHIN_200_TO_500_BPS"},409);
 const noPlatformSubsidy=isZeroSponsorshipComponent(trip.forward_quote_snapshot?.fees?.sponsored)&&isZeroSponsorshipComponent(trip.return_quote_snapshot?.fees?.sponsored);
 const pnlGate=calculateVerifiedNetPnl({initialValueUsd:initialValue??NaN,finalValueUsd:finalValue??NaN,verifiedCostUsd:costs??NaN,initialValuationVerified:trip.initial_valuation_snapshot?.valuation_eligible===true&&trip.initial_valuation_snapshot?.time_alignment_passed===true,finalValuationVerified:trip.final_valuation_snapshot?.valuation_eligible===true&&trip.final_valuation_snapshot?.time_alignment_passed===true,settlementEvidenceVerified:trip.settlement_evidence_verified===true&&trip.forward_linkage_verified===true&&trip.return_linkage_verified===true,verifiedCostsComplete:trip.verified_costs_complete===true,noPlatformSubsidy,targetReturnBps:targetBps});
 if(!pnlGate.verified)return reply({ok:false,error:"VERIFIED_NET_PNL_GATES_NOT_SATISFIED",failed_checks:pnlGate.failedChecks},409);
 const existing=await rows("nbd_nbb_round_trip_reviews?round_trip_id=eq."+encodeURIComponent(roundTripId)+"&reviewer_user_id=eq."+encodeURIComponent(userId)+"&evidence_digest=eq."+suppliedDigest+"&select=id,decision,reviewer_role&limit=1");
 if(Array.isArray(existing)&&existing.length){
  if(existing[0].decision!==decision)return reply({ok:false,error:"REVIEWER_ALREADY_SUBMITTED_DIFFERENT_DECISION_FOR_THIS_EVIDENCE_DIGEST"},409);
 }else{
  const inserted=await write("nbd_nbb_round_trip_reviews","POST",{round_trip_id:roundTripId,reviewer_user_id:userId,reviewer_role:reviewer.reviewer_role,decision,evidence_digest:suppliedDigest});
  if(!inserted.ok||!Array.isArray(inserted.data)||inserted.data.length!==1)return reply({ok:false,error:"REVIEW_RECORD_INSERT_FAILED",status:inserted.status,detail:inserted.data},502);
 }
 await write("nbd_nbb_round_trip_events","POST",{round_trip_id:roundTripId,event_type:"round_trip_review_submitted",evidence:{reviewer_user_id:userId,reviewer_role:reviewer.reviewer_role,decision,evidence_digest:suppliedDigest}});
 const reviews=await rows("nbd_nbb_round_trip_reviews?round_trip_id=eq."+encodeURIComponent(roundTripId)+"&evidence_digest=eq."+suppliedDigest+"&select=reviewer_user_id,reviewer_role,decision&limit=10");
 const rejected=(reviews??[]).some((x:any)=>x.decision==="reject");
 if(rejected){
  const updated=await write("nbd_nbb_round_trips?id=eq."+encodeURIComponent(roundTripId),"PATCH",{status:"blocked",payout_status:"blocked",net_pnl_evidence_digest:suppliedDigest});
  await write("nbd_nbb_round_trip_events","POST",{round_trip_id:roundTripId,event_type:"blocked",evidence:{reason:"TWO_PERSON_REVIEW_REJECTED",evidence_digest:suppliedDigest,reviews}});
  return reply({ok:true,decision:"ROUND_TRIP_REVIEW_REJECTED",round_trip_id:roundTripId,reviews,round_trip_update:updated.data});
 }
 const projectApproval=(reviews??[]).find((x:any)=>x.reviewer_role==="project_admin"&&x.decision==="approve");
 const independentApproval=(reviews??[]).find((x:any)=>x.reviewer_role==="independent_reviewer"&&x.decision==="approve");
 if(!projectApproval||!independentApproval||projectApproval.reviewer_user_id===independentApproval.reviewer_user_id)return reply({ok:true,decision:"WAITING_FOR_SECOND_DISTINCT_REVIEWER",round_trip_id:roundTripId,reviewer_role_submitted:reviewer.reviewer_role,approved_roles:(reviews??[]).filter((x:any)=>x.decision==="approve").map((x:any)=>x.reviewer_role),evidence_digest:suppliedDigest});
 const netPnl=pnlGate.netPnlUsd!,netBps=pnlGate.netReturnBps!,withinBand=netBps>=200&&netBps<=500,targetMet=pnlGate.targetMet,now=new Date().toISOString();
 const returnNbdRaw=BigInt(Math.floor(Number(trip.return_nbd_amount)*1e6));
 const finalValueRaw=BigInt(Math.round(finalValue*1e10));
 const netPnlRaw=BigInt(Math.floor(Math.max(0,netPnl)*1e10));
 const payoutNbdRaw=targetMet&&finalValueRaw>0n?(netPnlRaw*returnNbdRaw)/finalValueRaw:0n;
 const payoutNbd=Number(payoutNbdRaw)/1e6;
 const patch={status:"valued",initial_valuation_verified:true,final_valuation_verified:true,net_pnl_usdc:netPnl,net_return_bps:netBps,net_pnl_verified:true,net_pnl_verified_at:now,net_pnl_evidence_digest:suppliedDigest,participant_payout_usdc:targetMet?netPnl:0,participant_payout_nbd_amount:payoutNbd,payout_status:targetMet&&payoutNbdRaw>0n?"eligible_pending_wallet_check":"not_eligible",treasury_reconciliation_status:targetMet&&payoutNbdRaw>0n?"pending":"not_started"};
 const updated=await write("nbd_nbb_round_trips?id=eq."+encodeURIComponent(roundTripId)+"&status=eq.return_settled","PATCH",patch);
 if(!updated.ok||!Array.isArray(updated.data)||updated.data.length!==1)return reply({ok:false,error:"REALIZED_PNL_FINALIZATION_UPDATE_FAILED",status:updated.status,detail:updated.data},502);
 await write("nbd_nbb_round_trip_events","POST",{round_trip_id:roundTripId,event_type:"net_pnl_verified",evidence:{evidence_digest:suppliedDigest,initial_value_usdc:initialValue,final_value_usdc:finalValue,verified_cost_usdc:costs,net_pnl_usdc:netPnl,net_return_bps:netBps,target_return_bps:targetBps,within_2_to_5_percent_band:withinBand,target_met:targetMet,participant_payout_nbd_amount:payoutNbd,participant_payout_usdc:targetMet?netPnl:0,reviewers:[projectApproval,independentApproval],verified_at:now}});
 return reply({ok:true,decision:targetMet?"REALIZED_RETURN_VERIFIED_PAYOUT_FUNDING_CHECK_REQUIRED":"REALIZED_RETURN_VERIFIED_BUT_OUTSIDE_2_TO_5_PERCENT_TARGET",round_trip:updated.data[0],reviewers:[projectApproval,independentApproval],evidence_digest:suppliedDigest,net_pnl_usdc:netPnl,net_return_bps:netBps,participant_payout_nbd_amount:payoutNbd,participant_payout_usdc:targetMet?netPnl:0,within_2_to_5_percent_band:withinBand,target_met:targetMet,transfer_executed:false,payout_executed:false,funds_moved:false});
}

Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET"&&req.method!=="POST")return reply({ok:false,error:"GET_OR_POST_ONLY",read_only:true},405);
 if(req.method==="POST"){
  try{
   const body=await req.json().catch(()=>({}));
   if(body?.action==="submit_two_person_review")return await submitTwoPersonReview(req,body);
   if(body?.action==="bootstrap_project_admin"||body?.action==="register_independent_reviewer")return await registerReviewer(req,body);
   if(body?.action==="allocate_verified_creator_fee_treasury"){
    return await allocateCreatorFeeTreasury(req,body);
   }
   return reply({ok:false,error:"UNSUPPORTED_POST_ACTION"},400);
  }catch(e){return reply({ok:false,error:e instanceof Error?e.message:String(e),review_submitted:false,funds_moved:false},500);}
 }
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED",read_only:true},401);
 if(!SUPABASE_URL||!KEY)return reply({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE",read_only:true},503);
 try{
  const [trips,events,fees,reserve,funding,startup,feeRecoveryTarget,feeRecoveryLedger,reviewers,reviewRecords]=await Promise.all([
   rows("nbd_nbb_round_trips?select=*&order=created_at.desc&limit=500"),
   rows("nbd_nbb_round_trip_events?select=id,round_trip_id,event_type,evidence,evidence_digest,observed_at&order=observed_at.desc&limit=2000"),
   rows("creator_fee_revenue_ledger?select=id,fee_value_usd,allocation_bps,reserve_allocation_usd,platform_retained_usd,deposit_status,deposit_amount_verified_raw,deposit_amount_verified_at,deposit_valuation_status,deposit_valuation_snapshot,deposit_value_verified_at,treasury_allocation_status,treasury_allocation_snapshot,central_wallet_deposit_tx_hash,deposit_verified_at,deposit_verification_source,launchpad_source,claim_tx_hash&order=created_at.desc&limit=2000"),
   rows("creator_payout_reserve_ledger?select=id,source_type,source_id,direction,amount_usd,status,description,posted_at&order=created_at.desc&limit=2000"),
   rows("central_wallet_funding_deposits?select=id,chain,token_symbol,token_amount,value_usd,deposit_status,deposit_tx_hash,verification_source,verified_at,valuation_status,valuation_verified_at,valuation_expires_at&order=created_at.desc&limit=2000"),
   rows("startup_capital_status?select=verified_sellable_wallet_usd,allocated_usd,returned_usd,outstanding_startup_capital_usd,realized_loss_usd,available_startup_capital_usd,new_startup_cycle_allowed,startup_allocation_bps,protected_wallet_bps,require_full_principal_replenishment"),
   rows("creator_fee_startup_recovery_target?select=id,target_usd,recovered_usd,updated_at"),
   rows("creator_fee_startup_recovery_ledger?select=creator_fee_id,amount_usd,central_wallet_deposit_tx_hash,created_at&order=created_at.asc&limit=2000"),
   rows("nbd_nbb_round_trip_admin_registry?select=user_id,reviewer_role,is_active"),
   rows("nbd_nbb_round_trip_reviews?select=round_trip_id,reviewer_user_id,reviewer_role,decision,evidence_digest,created_at&order=created_at.desc&limit=1000")
  ]);
  const linkagePairs=await Promise.all(trips.map(async (t:any)=>[t.id,await loadSixLegLinkage(t)] as const));
  const linkageMap=new Map(linkagePairs);
  const digestPairs=await Promise.all(trips.map(async (t:any)=>[t.id,await digestEvidence(t,events.filter((e:any)=>e.round_trip_id===t.id))] as const));
  const digestMap=new Map(digestPairs);
  const audited=trips.map((t:any)=>{
   const blockers:string[]=[];
   const sixLeg=linkageMap.get(t.id);
   if(!sixLeg?.verified)blockers.push("SIX_LEG_ACCOUNTING_LINKAGE_NOT_VERIFIED");
   const initial=num(t.initial_value_usdc),final=num(t.final_nbd_value_usdc),costs=num(t.verified_cost_usdc),storedPnl=num(t.net_pnl_usdc),storedBps=num(t.net_return_bps);
   if(!["valued","payout_eligible","payout_pending","paid"].includes(String(t.status)))blockers.push("ROUND_TRIP_NOT_IN_VERIFIED_VALUED_STATE");
   const bothSettled=!!t.forward_settled_at&&!!t.return_settled_at&&!!t.forward_source_tx_hash&&!!t.forward_destination_tx_hash&&!!t.return_source_tx_hash&&!!t.return_destination_tx_hash;
   if(!bothSettled||t.settlement_evidence_verified!==true)blockers.push("BOTH_CROSS_CHAIN_LEGS_NOT_INDEPENDENTLY_SETTLED");
   if(t.initial_valuation_verified!==true||initial===null||initial<=0)blockers.push("INITIAL_NBD_USDC_VALUATION_NOT_VERIFIED");
   if(t.final_valuation_verified!==true||final===null||final<=0)blockers.push("FINAL_NBD_USDC_VALUATION_NOT_VERIFIED");
   if(t.verified_costs_complete!==true||costs===null||costs<0)blockers.push("ALL_VERIFIED_COSTS_NOT_COMPLETE");
   const candidateGrossChange=initial!==null&&final!==null?Number((final-initial).toFixed(10)):null;
   const candidateGrossReturnBps=initial!==null&&initial>0&&final!==null?Math.round((final-initial)/initial*10000):null;
   let computedPnl:number|null=null,computedBps:number|null=null;
   if(t.verified_costs_complete===true&&initial!==null&&initial>0&&final!==null&&costs!==null){computedPnl=Number((final-initial-costs).toFixed(10));computedBps=Math.round(computedPnl/initial*10000);}
   if(computedPnl===null||storedPnl===null||!close(computedPnl,storedPnl))blockers.push("STORED_NET_PNL_DOES_NOT_MATCH_VERIFIED_BOUNDARIES");
   if(computedBps===null||storedBps===null||computedBps!==storedBps)blockers.push("STORED_RETURN_BPS_DOES_NOT_MATCH_VERIFIED_PNL");
   if(t.net_pnl_verified!==true)blockers.push("INDEPENDENT_NET_PNL_VERIFICATION_MISSING");
   if(t.status==="paid"&&(t.payout_status!=="paid"||!t.payout_tx_hash||!t.payout_verified_at))blockers.push("PAYOUT_NOT_INDEPENDENTLY_VERIFIED");
   if(t.payout_status==="wallet_funds_verified"&&(!t.participant_payout_destination||num(t.central_wallet_available_nbd)===null||num(t.participant_payout_nbd_amount)===null||Number(t.central_wallet_available_nbd)<Number(t.participant_payout_nbd_amount)||!t.central_wallet_verified_at||Date.now()-Date.parse(t.central_wallet_verified_at)>60000))blockers.push("CENTRAL_WALLET_NBD_PAYOUT_FUNDS_OR_DESTINATION_NOT_CURRENTLY_VERIFIED");
   if(t.payout_status==="paid"&&!reserve.some((r:any)=>r.source_type==="payout"&&r.source_id===t.id&&r.direction==="debit"&&r.status==="posted"))blockers.push("PAID_PAYOUT_MISSING_POSTED_PAYOUT_LEDGER_DEBIT");
   const returnBand=computedBps!==null&&computedBps>=200&&computedBps<=500;
   if(["valued","payout_eligible","payout_pending","paid"].includes(t.status)&&!returnBand)blockers.push("PARTICIPANT_RETURN_OUTSIDE_2_TO_5_PERCENT");
   const linkedEvents=events.filter((e:any)=>e.round_trip_id===t.id);
   return {round_trip_id:t.id,round_trip_key:t.round_trip_key,queue_id:t.queue_id,status:t.status,evidence_digest:digestMap.get(t.id)??null,initial_nbd_amount:num(t.initial_nbd_amount),initial_value_usdc:initial,forward_nbb_amount:num(t.forward_nbb_amount),return_nbd_amount:num(t.return_nbd_amount),final_nbd_value_usdc:final,candidate_gross_change_usdc:candidateGrossChange,candidate_gross_return_bps:candidateGrossReturnBps,verified_cost_usdc:costs,computed_net_pnl_usdc:computedPnl,stored_net_pnl_usdc:storedPnl,computed_net_return_bps:computedBps,stored_net_return_bps:storedBps,within_2_to_5_percent:returnBand,settlement_evidence_verified:t.settlement_evidence_verified===true,payout_status:t.payout_status,payout_asset:t.participant_payout_asset,payout_amount_nbd:num(t.participant_payout_nbd_amount),payout_destination:t.participant_payout_destination,central_wallet_available_nbd:num(t.central_wallet_available_nbd),central_wallet_verified_at:t.central_wallet_verified_at,payout_tx_hash:t.payout_tx_hash,payout_verified_at:t.payout_verified_at,treasury_reconciliation_status:t.treasury_reconciliation_status,event_count:linkedEvents.length,blockers,realized_round_trip_verified:blockers.length===0};
  });
  const verifiedFees=fees.filter((f:any)=>f.deposit_status==="verified"&&!!f.central_wallet_deposit_tx_hash&&!!f.deposit_verified_at&&f.deposit_verification_source==="independent_chain_receipt_verifier"&&!!f.deposit_amount_verified_raw&&!!f.deposit_amount_verified_at&&f.deposit_valuation_status==="verified"&&!!f.deposit_value_verified_at&&f.deposit_valuation_snapshot?.independent_sources_passed===true&&f.deposit_valuation_snapshot?.time_alignment_passed===true&&String(f.deposit_valuation_snapshot?.input_amount_raw??"")===String(f.deposit_amount_verified_raw));
  const feeTotals=verifiedFees.reduce((a:any,f:any)=>({verified_deposit_value_usd:a.verified_deposit_value_usd+(num(f.fee_value_usd)??0),startup_recovery_share_usd:a.startup_recovery_share_usd+(num(f.reserve_allocation_usd)??0),working_capital_share_usd:a.working_capital_share_usd+(num(f.platform_retained_usd)??0)}),{verified_deposit_value_usd:0,startup_recovery_share_usd:0,working_capital_share_usd:0});
  const posted=reserve.filter((r:any)=>r.status==="posted");
  const reserveTotals=posted.reduce((a:any,r:any)=>{const v=num(r.amount_usd)??0;if(r.direction==="credit")a.credits_usd+=v;else if(r.direction==="debit")a.debits_usd+=v;return a;},{credits_usd:0,debits_usd:0});
  const verifiedFunding=funding.filter((d:any)=>d.deposit_status==="verified"&&!!d.deposit_tx_hash&&!!d.verified_at);
  const verifiedFeeIds=new Set(verifiedFees.map((f:any)=>String(f.id)));
  const allocatedFees=verifiedFees.filter((f:any)=>f.treasury_allocation_status==="posted");
  const allocatedFeeIds=new Set(allocatedFees.map((f:any)=>String(f.id)));
  const unallocatedVerifiedFees=verifiedFees.filter((f:any)=>f.treasury_allocation_status!=="posted");
  const actualWorkingCapitalPosted=allocatedFees.reduce((n:number,f:any)=>n+(num(f.treasury_allocation_snapshot?.working_capital_posted_usd)??0),0);
  const feeReserveCredits=posted.filter((x:any)=>x.source_type==="creator_fee_allocation"&&x.direction==="credit"&&allocatedFeeIds.has(String(x.source_id)));
  const unverifiedFeeReserveCredits=posted.filter((x:any)=>x.source_type==="creator_fee_allocation"&&x.direction==="credit"&&!allocatedFeeIds.has(String(x.source_id)));
  const payoutDebits=posted.filter((x:any)=>x.source_type==="payout"&&x.direction==="debit");
  const sumAmount=(xs:any[])=>xs.reduce((n:number,x:any)=>n+(num(x.amount_usd)??0),0);
  const reserveMismatches=allocatedFees.filter((f:any)=>{
   const actual=sumAmount(feeReserveCredits.filter((x:any)=>String(x.source_id)===String(f.id)));
   const expected=num(f.treasury_allocation_snapshot?.working_capital_posted_usd);
   return expected===null||!close(actual,expected);
  }).map((f:any)=>f.id);
  const validReserveFeeIds=new Set(allocatedFees.filter((f:any)=>!reserveMismatches.includes(f.id)).map((f:any)=>String(f.id)));
  const validFeeReserveCredits=feeReserveCredits.filter((x:any)=>validReserveFeeIds.has(String(x.source_id)));
  const verifiedCreatorFeeReserveAvailable=Math.max(0,sumAmount(validFeeReserveCredits)-sumAmount(payoutDebits));
  const pendingPayoutRequirement=audited.filter((t:any)=>["eligible_pending_wallet_check","wallet_funds_verified"].includes(t.payout_status)).reduce((n:number,t:any)=>n+(num(t.participant_payout_usdc)??0),0);
  const activeReviewers=(reviewers??[]).filter((x:any)=>x.is_active===true);
  const activeProjectAdminCount=activeReviewers.filter((x:any)=>x.reviewer_role==="project_admin").length;
  const activeIndependentReviewerCount=activeReviewers.filter((x:any)=>x.reviewer_role==="independent_reviewer").length;
  const reviewerGateReady=activeProjectAdminCount===1&&activeIndependentReviewerCount===1&&activeReviewers.length===2&&activeReviewers[0]?.user_id!==activeReviewers[1]?.user_id;
  const startupRow=Array.isArray(startup)?startup[0]??null:null;
  const feeRecoveryTargetRow=Array.isArray(feeRecoveryTarget)?feeRecoveryTarget[0]??null:null;
  const feeStartupTarget=num(feeRecoveryTargetRow?.target_usd);
  const feeStartupRecovered=num(feeRecoveryTargetRow?.recovered_usd);
  const feeStartupOutstanding=feeStartupTarget!==null&&feeStartupRecovered!==null?Math.max(0,feeStartupTarget-feeStartupRecovered):null;
  const feeRecoveryLedgerTotal=(feeRecoveryLedger??[]).reduce((n:number,x:any)=>n+(num(x.amount_usd)??0),0);
  const feeRecoveryLedgerMismatch=feeStartupRecovered===null||!close(feeRecoveryLedgerTotal,feeStartupRecovered);
  const startupOutstanding=feeStartupOutstanding;
  const allocationMismatches=startupOutstanding!==null&&startupOutstanding>0?verifiedFees.filter((f:any)=>{
   const value=num(f.fee_value_usd),reserveShare=num(f.reserve_allocation_usd),workingShare=num(f.platform_retained_usd);
   return Number(f.allocation_bps)!==7000||value===null||reserveShare===null||workingShare===null||!close(reserveShare,value*0.7)||!close(workingShare,value*0.3);
  }).map((f:any)=>f.id):[];
  const blockers:string[]=[];
  if(!trips.length)blockers.push("NO_NBD_NBB_TWO_CYCLE_RECORDS");
  if(trips.some((t:any)=>t.status==="return_settled")&&!reviewerGateReady)blockers.push("TWO_PERSON_REVIEWER_REGISTRY_NOT_READY");
  if(audited.some((t:any)=>!t.realized_round_trip_verified))blockers.push("ONE_OR_MORE_ROUND_TRIPS_NOT_FULLY_VERIFIED");
  if(fees.some((f:any)=>f.deposit_status==="verified"&&(!f.central_wallet_deposit_tx_hash||!f.deposit_verified_at)))blockers.push("CREATOR_FEE_MARKED_VERIFIED_WITHOUT_CENTRAL_DEPOSIT_EVIDENCE");
  if(!feeRecoveryTargetRow)blockers.push("CREATOR_FEE_STARTUP_RECOVERY_TARGET_NOT_CONFIGURED");
  if(feeRecoveryLedgerMismatch)blockers.push("CREATOR_FEE_STARTUP_RECOVERY_LEDGER_DOES_NOT_RECONCILE_TO_TARGET");
  if(allocationMismatches.length)blockers.push("VERIFIED_CREATOR_FEE_DEPOSITS_DO_NOT_MATCH_70_30_STARTUP_RECOVERY_WORKING_CAPITAL_SPLIT");
  if(unallocatedVerifiedFees.length)blockers.push("VERIFIED_CREATOR_FEE_DEPOSITS_NOT_ALLOCATED_TO_70_30_TREASURY");
  if(reserveMismatches.length)blockers.push("CREATOR_FEE_WORKING_CAPITAL_LEDGER_CREDIT_DOES_NOT_MATCH_VERIFIED_TREASURY_ALLOCATION");
  if(unverifiedFeeReserveCredits.length)blockers.push("PAYOUT_RESERVE_CREDIT_NOT_BACKED_BY_FULLY_VERIFIED_AND_ALLOCATED_CREATOR_FEE_DEPOSIT");
  if(verifiedCreatorFeeReserveAvailable+0.00000001<pendingPayoutRequirement)blockers.push("VERIFIED_CREATOR_FEE_WORKING_CAPITAL_RESERVE_INSUFFICIENT_FOR_PENDING_PARTICIPANT_PAYOUTS");
  return reply({
   ok:true,audit:"nbd_nbb_two_cycle_realized_pnl_and_treasury_audit",version:1,read_only:true,
   strategy:"NBD_TO_NBB_WAIT_NBB_TO_NBD",
   status:blockers.length===0?"TWO_CYCLE_ACCOUNTING_EVIDENCE_COMPLETE_REQUIRES_FINAL_ADMIN_REVIEW":"BLOCKED_INCOMPLETE_TWO_CYCLE_OR_TREASURY_EVIDENCE",
   counts:{round_trips:trips.length,events:events.length,creator_fee_records:fees.length,verified_creator_fee_central_deposits:verifiedFees.length,creator_payout_reserve_entries:reserve.length,posted_reserve_entries:posted.length,verified_general_central_wallet_deposits:verifiedFunding.length},
   round_trips:audited,
   reviewer_gate:{ready:reviewerGateReady,active_project_admin_count:activeProjectAdminCount,active_independent_reviewer_count:activeIndependentReviewerCount,review_records_count:(reviewRecords??[]).length,required_distinct_roles:["project_admin","independent_reviewer"]},
   creator_fee_treasury:{
    separate_from_arbitrage_pnl:true,
    only_actual_verified_central_wallet_deposits_count:true,
    verified_deposit_value_usd:Number(feeTotals.verified_deposit_value_usd.toFixed(10)),
    startup_recovery_70_percent_share_usd:Number(feeTotals.startup_recovery_share_usd.toFixed(10)),
    working_capital_30_percent_share_usd:Number(feeTotals.working_capital_share_usd.toFixed(10)),
    actual_startup_recovery_posted_usd:Number(feeRecoveryLedgerTotal.toFixed(10)),
    actual_working_capital_posted_usd:Number(actualWorkingCapitalPosted.toFixed(10)),
    allocation_policy_validation:{creator_fee_startup_recovery_outstanding_usd:startupOutstanding,"70_30_required":startupOutstanding!==null&&startupOutstanding>0,mismatched_verified_deposit_ids:allocationMismatches},
    unverified_or_claim_only_records_excluded:fees.length-verifiedFees.length,
    amount_verified_but_usd_valuation_pending:fees.filter((f:any)=>f.deposit_status==="verified"&&!!f.deposit_amount_verified_at&&f.deposit_valuation_status!=="verified").length,
    treasury_allocation_pending:unallocatedVerifiedFees.length,
    verified_records:verifiedFees.map((f:any)=>({id:f.id,launchpad_source:f.launchpad_source,claim_tx_hash:f.claim_tx_hash,central_wallet_deposit_tx_hash:f.central_wallet_deposit_tx_hash,deposit_verified_at:f.deposit_verified_at,deposit_amount_verified_raw:f.deposit_amount_verified_raw,deposit_value_verified_at:f.deposit_value_verified_at,fee_value_usd:f.fee_value_usd,reserve_allocation_usd:f.reserve_allocation_usd,platform_retained_usd:f.platform_retained_usd,treasury_allocation_status:f.treasury_allocation_status,treasury_allocation_snapshot:f.treasury_allocation_snapshot}))
   },
   payout_reserve_ledger:{posted_credits_usd:Number(reserveTotals.credits_usd.toFixed(10)),posted_debits_usd:Number(reserveTotals.debits_usd.toFixed(10)),net_posted_reserve_usd:Number((reserveTotals.credits_usd-reserveTotals.debits_usd).toFixed(10)),verified_creator_fee_working_capital_available_usd:Number(verifiedCreatorFeeReserveAvailable.toFixed(10)),pending_participant_payout_requirement_usd:Number(pendingPayoutRequirement.toFixed(10)),unverified_creator_fee_credit_count:unverifiedFeeReserveCredits.length,reserve_allocation_mismatch_fee_ids:reserveMismatches,entries:posted},
   other_verified_central_wallet_funding:verifiedFunding.map((d:any)=>({id:d.id,chain:d.chain,token_symbol:d.token_symbol,token_amount:d.token_amount,value_usd:d.value_usd,deposit_tx_hash:d.deposit_tx_hash,verified_at:d.verified_at})),
   startup_capital:startupRow,
   blockers,
   accounting_rules:{trade_pnl_excludes_creator_fee_revenue:true,creator_fee_treasury_excludes_participant_principal:true,creator_fee_counted_only_after_central_wallet_deposit_verification:true,treasury_allocation:"70% startup-capital recovery and 30% working-capital replenishment until startup capital is recovered",participant_payout_is_separate_ledger_flow:true},
   controls:{read_only:true,trade_execution:false,signing:false,broadcasting:false,transfers:false,payouts:false,funds_moved:false},
   generated_at:new Date().toISOString()
  });
 }catch(e){return reply({ok:false,audit:"nbd_nbb_two_cycle_realized_pnl_and_treasury_audit",version:1,read_only:true,error:e instanceof Error?e.message:String(e),funds_moved:false},500);}
});