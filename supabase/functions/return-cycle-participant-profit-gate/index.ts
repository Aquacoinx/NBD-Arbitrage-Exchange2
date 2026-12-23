import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { targetReturnMet } from "../_shared/nbd-nbb-route-contract.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!,KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type","access-control-allow-methods":"GET,OPTIONS"};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
async function db(path:string,method="GET",body?:unknown){
 const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{method,headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage",...(method==="POST"?{prefer:"return=minimal"}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 return {ok:r.ok,status:r.status,data:await r.json().catch(()=>null)};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET_ONLY",read_only:true},405);
 try{
  const auth=req.headers.get("authorization")??"";
  if(!auth.startsWith("Bearer "))return out({ok:false,error:"AUTHENTICATION_REQUIRED"},401);
  const internal=auth==="Bearer "+KEY&&req.headers.get("x-internal-scheduler")==="return-cycle-scheduler-worker";
  let user:any=null;
  if(!internal){const r=await fetch(SUPABASE_URL+"/auth/v1/user",{headers:{apikey:KEY,authorization:auth},signal:AbortSignal.timeout(12000)});user=r.ok?await r.json().catch(()=>null):null;if(!user?.id)return out({ok:false,error:"INVALID_USER_SESSION"},401);}
  const queueId=new URL(req.url).searchParams.get("queue_id")??"";
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(queueId))return out({ok:false,error:"VALID_QUEUE_ID_REQUIRED"},400);
  const [qR,tR,eR,rtR]=await Promise.all([
   db("trade_queue?id=eq."+encodeURIComponent(queueId)+"&select=id,user_id,cycle_direction,original_usdc,refund_due_usdc,return_wait_window_number&limit=1"),
   db("rpc/return_cycle_wait_terms","POST",{p_queue_id:queueId}),
   db("rpc/get_return_cycle_eta","POST",{p_queue_id:queueId}),
   db("nbd_nbb_round_trips?queue_id=eq."+encodeURIComponent(queueId)+"&select=id,round_trip_key,status,initial_nbd_amount,initial_value_usdc,initial_valuation_verified,forward_nbb_amount,forward_settled_at,return_nbd_amount,return_settled_at,final_nbd_value_usdc,final_valuation_snapshot,final_valuation_verified,return_quote_snapshot,return_quote_expires_at,return_quote_at,return_quote_reference,return_quoted_nbd_amount,final_nbd_value_usdc,final_valuation_verified,settlement_evidence_verified,verified_costs_complete,net_pnl_usdc,net_return_bps,net_pnl_verified,target_return_bps,participant_payout_usdc,participant_payout_asset,participant_payout_nbd_amount,participant_payout_destination,payout_status,central_wallet_available_usdc,central_wallet_available_nbd,central_wallet_verified_at,central_wallet_snapshot,payout_tx_hash,payout_verified_at,treasury_reconciliation_status&limit=1")
  ]);
  const q=Array.isArray(qR.data)?qR.data[0]:null;
  if(!qR.ok)return out({ok:false,error:"QUEUE_LOOKUP_FAILED",read_only:true},502);
  if(!q||q.cycle_direction!=="return")return out({ok:false,error:"RETURN_QUEUE_ITEM_NOT_FOUND"},404);
  if(!internal&&q.user_id!==user.id)return out({ok:false,error:"QUEUE_ITEM_NOT_OWNED_BY_USER"},403);
  if(!tR.ok||!tR.data?.ok)return out({ok:false,error:"WAIT_TERMS_UNAVAILABLE",detail:tR.data},502);
  const terms=tR.data,eta=eR.ok?eR.data:null,trip=Array.isArray(rtR.data)?rtR.data[0]:null;
  const base={evaluator:"return_cycle_participant_profit_gate",version:3,checked_at:new Date().toISOString(),participant:{queue_id:queueId,principal_usdc_reference:q.refund_due_usdc??q.original_usdc??null,wait_window_number:q.return_wait_window_number??1},terms,eta,strategy:"NBD_TO_NBB_WAIT_NBB_TO_NBD",safeguards:{read_only:true,six_leg_engine_used:false,queue_record_changed:false,participant_funds_moved:false,central_wallet_funds_moved:false,trade_authorized:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false}};
  if(!rtR.ok)return out({ok:false,...base,error:"TWO_CYCLE_ACCOUNTING_LOOKUP_FAILED",status:rtR.status},502);
  if(!trip)return out({ok:true,...base,decision:"WAIT",reason:"TWO_CYCLE_ACCOUNTING_RECORD_NOT_CREATED",next_required:"Verify the participant's starting NBD amount and USDC value, then record the NBD-to-NBB settlement."});
  const pnlVerified=trip.status==="valued"&&trip.initial_valuation_verified===true&&trip.final_valuation_verified===true&&trip.settlement_evidence_verified===true&&trip.verified_costs_complete===true&&trip.net_pnl_verified===true&&trip.net_pnl_usdc!==null&&trip.net_return_bps!==null;
  if(pnlVerified){
   const bps=Number(trip.net_return_bps),required=Number(terms.required_net_profit_bps),band=bps>=200&&bps<=500,target=targetReturnMet(bps,required);
   const wallet=trip.payout_status==="wallet_funds_verified"&&!!trip.central_wallet_verified_at&&Date.now()-Date.parse(trip.central_wallet_verified_at)<=60000&&trip.participant_payout_asset==="NBD"&&!!trip.participant_payout_destination&&Number(trip.central_wallet_available_nbd)>=Number(trip.participant_payout_nbd_amount??0)&&trip.central_wallet_snapshot?.creator_fee_reserve_sufficient===true&&Number(trip.central_wallet_snapshot?.creator_fee_working_capital_reserve_available_usd)>=Number(trip.participant_payout_usdc??0);
   const paid=trip.payout_status==="paid"&&!!trip.payout_tx_hash&&!!trip.payout_verified_at;
   let walletRefresh:any=null;
   if(target&&!wallet&&!paid){
    const adminPassword=Deno.env.get("NBD_ADMIN_PASSWORD");
    if(adminPassword){
     try{
      const wr=await fetch(SUPABASE_URL+"/functions/v1/central-wallet-balance-snapshot",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","x-admin-password":adminPassword},body:JSON.stringify({round_trip_id:trip.id}),signal:AbortSignal.timeout(95000)});
      walletRefresh=await wr.json().catch(()=>({ok:false,error:"WALLET_SNAPSHOT_RESPONSE_NOT_JSON"}));
      walletRefresh.http_status=wr.status;
     }catch(e){walletRefresh={ok:false,error:e instanceof Error?e.message:String(e)};}
    }
   }
   const refreshSucceeded=walletRefresh?.payout_readiness?.payout_status==="wallet_funds_verified";
   return out({ok:true,...base,decision:paid?"PARTICIPANT_PAYOUT_VERIFIED":!target?"BLOCKED_RETURN_OUTSIDE_2_TO_5_PERCENT_TARGET":wallet?"PAYOUT_READY_REQUIRES_APPROVED_TRANSFER":refreshSucceeded?"CENTRAL_WALLET_PAYOUT_FUNDS_VERIFIED_REQUIRES_TRANSFER_APPROVAL":"REALIZED_RETURN_VERIFIED_CENTRAL_WALLET_CHECK_REQUIRED",reason:paid?"PAYOUT_TRANSACTION_INDEPENDENTLY_VERIFIED":!target?"VERIFIED_RETURN_OUTSIDE_CONFIGURED_TARGET":"NO_TRANSFER_EXECUTED",target_check:{required_net_profit_bps:required,observed_net_return_bps:bps,observed_net_return_percent:bps/100,within_2_to_5_percent_band:band,target_met:target},payout:{asset:trip.participant_payout_asset,amount_nbd:trip.participant_payout_nbd_amount,destination:trip.participant_payout_destination,status:trip.payout_status,central_wallet_available_nbd:trip.central_wallet_available_nbd,central_wallet_verified_at:trip.central_wallet_verified_at,payout_tx_hash:trip.payout_tx_hash,payout_verified_at:trip.payout_verified_at,treasury_reconciliation_status:trip.treasury_reconciliation_status},wallet_refresh:walletRefresh,round_trip:trip});
  }
  if(trip.status==="blocked")return out({ok:true,...base,decision:"BLOCKED",reason:"ROUND_TRIP_REVIEW_REJECTED_OR_VERIFIED_RETURN_OUTSIDE_CONFIGURED_TARGET",round_trip:trip});
  if(trip.status==="return_settled"){
   let finalValuation:any=null;
   if(!trip.final_valuation_snapshot?.exact_amount_valuation){
    const adminPassword=Deno.env.get("NBD_ADMIN_PASSWORD");
    if(adminPassword){
     try{
      const vr=await fetch(SUPABASE_URL+"/functions/v1/central-wallet-nbd-valuation-pipeline",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","x-admin-password":adminPassword},body:JSON.stringify({round_trip_id:trip.id,stage:"final"}),signal:AbortSignal.timeout(95000)});
      finalValuation=await vr.json().catch(()=>({ok:false,error:"VALUATION_RESPONSE_NOT_JSON"}));
      finalValuation.http_status=vr.status;
     }catch(e){finalValuation={ok:false,error:e instanceof Error?e.message:String(e)};}
    }
   }
   let costAudit:any=null;
   if(trip.final_valuation_snapshot?.exact_amount_valuation&&trip.verified_costs_complete!==true){
    const lastCost=await db("nbd_nbb_round_trip_events?round_trip_id=eq."+encodeURIComponent(String(trip.id))+"&event_type=in.(cost_evidence_observed,cost_evidence_verified)&select=observed_at&order=observed_at.desc&limit=1");
    const lastAt=Array.isArray(lastCost.data)?lastCost.data[0]?.observed_at:null;
    const shouldAudit=!lastAt||!Number.isFinite(Date.parse(lastAt))||Date.now()-Date.parse(lastAt)>300000;
    const adminPassword=Deno.env.get("NBD_ADMIN_PASSWORD");
    if(shouldAudit&&adminPassword){
     try{
      const cr=await fetch(SUPABASE_URL+"/functions/v1/transaction-settlement-evidence-reader",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","x-admin-password":adminPassword},body:JSON.stringify({action:"audit_nbd_nbb_round_trip_costs",round_trip_id:trip.id}),signal:AbortSignal.timeout(95000)});
      costAudit=await cr.json().catch(()=>({ok:false,error:"COST_AUDIT_RESPONSE_NOT_JSON"}));
      costAudit.http_status=cr.status;
     }catch(e){costAudit={ok:false,error:e instanceof Error?e.message:String(e)};}
    }
   }
   return out({ok:true,...base,decision:"WAIT",reason:"ROUND_TRIP_SETTLED_USDC_VALUATION_CANDIDATE_CAPTURED_BUT_INDEPENDENT_ATTESTATION_AND_VERIFIED_COSTS_ARE_STILL_REQUIRED",final_valuation_candidate:finalValuation,cost_audit:costAudit,round_trip:trip});
  }
  if(trip.status==="valued"&&!pnlVerified)return out({ok:true,...base,decision:"WAIT",reason:"VALUED_ROUND_TRIP_STILL_MISSING_VERIFIED_NET_PNL_OR_COST_EVIDENCE",round_trip:trip});
  if(terms.window_expired)return out({ok:true,...base,decision:"PARTICIPANT_DECISION_REQUIRED",reason:"RETURN_WAIT_WINDOW_EXPIRED",round_trip:trip});
  if(trip.status==="return_quoted"&&trip.return_quote_snapshot?.quote_found===true&&((trip.return_quote_expires_at&&Date.parse(trip.return_quote_expires_at)>Date.now())||(!trip.return_quote_expires_at&&trip.return_quote_at&&Date.now()-Date.parse(trip.return_quote_at)<=60000))){
   return out({ok:true,...base,decision:"RETURN_QUOTE_OBSERVED_AWAITING_USDC_VALUATION_AND_SETTLEMENT",reason:"The current return quote is still within its provider expiry window; it is not realized profit.",return_quote:{provider:"Relay",input_nbb_amount:String(trip.forward_nbb_amount),indicative_output_nbd_amount:trip.return_quoted_nbd_amount??trip.return_quote_snapshot?.output?.amount,request_id:trip.return_quote_reference??trip.return_quote_snapshot?.request_id,quote_expires_at:trip.return_quote_expires_at,quote_only:true},target_check:{required_net_profit_bps:Number(terms.required_net_profit_bps),realized_return_bps:null,target_met:false},round_trip:trip});
  }
  const forwardSettled=!!trip.forward_settled_at&&Number(trip.forward_nbb_amount)>0&&!["planned","forward_quoted"].includes(trip.status);
  if(!forwardSettled)return out({ok:true,...base,decision:"WAIT",reason:"FORWARD_NBD_TO_NBB_SETTLEMENT_NOT_VERIFIED",round_trip:trip,next_required:"Verify both settlement sides and persist the actual NBB received."});
  const quoteUrl=SUPABASE_URL+"/functions/v1/nbd-relay-crosschain-quote-check?stage=return&nbb_amount="+encodeURIComponent(String(trip.forward_nbb_amount))+"&round_trip_id="+encodeURIComponent(String(trip.id));
  const headers:Record<string,string>={apikey:KEY,authorization:internal?"Bearer "+KEY:auth};
  if(internal)headers["x-internal-scheduler"]="return-cycle-scheduler-worker";
  const qr=await fetch(quoteUrl,{headers,signal:AbortSignal.timeout(35000)}),quote=await qr.json().catch(()=>null);
  if(!qr.ok||quote?.quote_found!==true||quote?.output?.amount==null)return out({ok:true,...base,decision:"WAIT",reason:"NBB_TO_NBD_RETURN_QUOTE_NOT_AVAILABLE",quote_http_status:qr.status,return_quote:quote,round_trip:trip});
  return out({ok:true,...base,decision:"RETURN_QUOTE_OBSERVED_AWAITING_USDC_VALUATION_AND_SETTLEMENT",reason:"A quote is not settlement or realized participant profit.",return_quote:{provider:quote.provider,input_nbb_amount:String(trip.forward_nbb_amount),indicative_output_nbd_amount:quote.output.amount,request_id:quote.request_id,quote_expires_at:quote.quote_expires_at,quote_only:true},target_check:{required_net_profit_bps:Number(terms.required_net_profit_bps),realized_return_bps:null,target_met:false},round_trip:trip});
 }catch(e){return out({ok:false,evaluator:"return_cycle_participant_profit_gate",version:3,decision:"WAIT",read_only:true,six_leg_engine_used:false,execution_authorized:false,funds_moved:false,error:e instanceof Error?e.message:String(e)},500);}
});