import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const BASE=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const RELAY_KEY=Deno.env.get("RELAY_API_KEY")??"";
const CHAIN_IDS:Record<string,number>={solana:792703809,robinhood:4663};
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"GET,OPTIONS"};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const eq=(a:unknown,b:unknown)=>String(a??"").toLowerCase()===String(b??"").toLowerCase();
function decimal(v:unknown):bigint|null{
 const s=String(v??"").trim(); if(!/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(s))return null;
 const [w,f=""]=s.split("."); return BigInt(w)*1000000000000000000n+BigInt((f+"0".repeat(18)).slice(0,18));
}
function within(actual:unknown,expected:unknown,bps=50){
 const a=decimal(actual),e=decimal(expected); if(a===null||e===null||e<=0n)return false;
 const d=a>=e?a-e:e-a; return d*10000n<=e*BigInt(bps);
}
async function rows(table:string,params:Record<string,string>){
 const q=new URLSearchParams(params);
 const r=await fetch(BASE+"/rest/v1/"+table+"?"+q,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(12000)});
 const t=await r.text(); if(!r.ok)throw new Error("DB_"+table+"_"+r.status+":"+t.slice(0,160));
 const j=t?JSON.parse(t):[]; if(!Array.isArray(j))throw new Error("DB_RESPONSE_NOT_ARRAY_"+table); return j;
}
function hashMatches(chain:string,a:unknown,b:unknown){
 if(typeof a!=="string"||typeof b!=="string")return false;
 return chain==="solana"?a===b:a.toLowerCase()===b.toLowerCase();
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET_ONLY",read_only:true},405);
 if(!(req.headers.get("authorization")??"").startsWith("Bearer "))return out({ok:false,error:"AUTH_REQUIRED"},401);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return out({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 if(!BASE||!KEY)return out({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 try{
  const u=new URL(req.url),legId=u.searchParams.get("leg_id")??"";
  if(!uuid(legId))return out({ok:false,error:"VALID_LEG_ID_REQUIRED"},400);
  const legs=await rows("cycle_leg_accounting",{select:"id,cycle_id,leg_number,from_chain,from_asset,from_token_address,input_amount,to_chain,to_asset,to_token_address,output_amount,tx_hash,source_tx_hash,destination_tx_hash,status",id:"eq."+legId,limit:"2"});
  if(legs.length!==1)return out({ok:true,status:"leg_missing_or_duplicated",qualified_for_recovery_review:false,read_only:true},404);
  const l=legs[0],from=String(l.from_chain??"").toLowerCase(),to=String(l.to_chain??"").toLowerCase();
  if(!CHAIN_IDS[from]||!CHAIN_IDS[to]||from===to)return out({ok:true,status:"unsupported_or_non_cross_chain_leg",qualified_for_recovery_review:false,read_only:true},422);
  const sourceHash=String(l.source_tx_hash??l.tx_hash??""),destHash=String(l.destination_tx_hash??"");
  if(!sourceHash||!destHash)return out({ok:true,status:"both_transaction_hashes_required",qualified_for_recovery_review:false,read_only:true});
  const [cycles,maps,intents,bridge,pairs,settlements,reservations]=await Promise.all([
   rows("cycle_accounting",{select:"id,cycle_key,status,start_chain,start_asset,start_token_address,start_amount",id:"eq."+l.cycle_id,limit:"2"}),
   rows("relay_request_cycle_leg_map",{select:"relay_request_id,leg_id,expected_origin_chain_id,expected_destination_chain_id,mapped_at",leg_id:"eq."+legId,limit:"2"}),
   rows("relay_execution_intents",{select:"relay_request_id,leg_id,quote_provider,origin_chain_id,destination_chain_id,input_asset,input_token_address,input_amount,output_asset,output_token_address,expected_output_amount,intent_status",leg_id:"eq."+legId,limit:"2"}),
   rows("cross_chain_bridge_evidence",{select:"leg_id,bridge_provider,bridge_message_id,relay_request_id,source_chain,destination_chain,source_tx_hash,destination_tx_hash,source_asset,destination_asset,source_amount_raw,destination_amount_raw,correlation_status,evidence_digest,source_event_finalized,destination_event_finalized",leg_id:"eq."+legId,limit:"2"}),
   rows("cross_chain_settlement_pairs",{select:"cycle_id,leg_id,source_chain,destination_chain,source_tx_hash,destination_tx_hash,source_confirmed,destination_confirmed,source_actual_input,source_actual_output,destination_actual_input,destination_actual_output,pair_status,linkage_proven,counted_as_recovered_capital",leg_id:"eq."+legId,limit:"2"}),
   rows("settlement_reconciliation",{select:"cycle_id,leg_id,chain,tx_hash,evidence_source,confirmations,chain_confirmed,expected_input,actual_input,expected_output,actual_output,amount_tolerance_bps,reconciliation_status",leg_id:"eq."+legId,limit:"10"}),
   rows("platform_operating_capital_reservations",{select:"cycle_key,amount_usd,status,wallet_balance_evidence,authorization_ref,settlement_tx_hash",cycle_key:"eq."+String((await rows("cycle_accounting",{select:"cycle_key",id:"eq."+l.cycle_id,limit:"1"}))[0]?.cycle_key??""),limit:"3"})
  ]);
  const cycle=cycles[0]??null,pair=pairs.length===1?pairs[0]:null,intent=intents.length===1?intents[0]:null,map=maps.length===1?maps[0]:null,e=bridge.length===1?bridge[0]:null;
  const requestId=String(map?.relay_request_id??"");
  let relay:any=null,relayHttp=0,webhooks:any[]=[];
  if(/^0x[0-9a-f]{64}$/i.test(requestId)){
   const result=await Promise.all([
    rows("relay_webhook_inbox",{select:"relay_request_id,event_name,relay_status,event_timestamp_ms,origin_chain_id,destination_chain_id,in_tx_hashes,tx_hashes,payload_sha256,signature_verified_at,received_at",relay_request_id:"eq."+requestId,order:"event_timestamp_ms.desc",limit:"20"}),
    fetch("https://api.relay.link/intents/status/v3?requestId="+encodeURIComponent(requestId),{headers:RELAY_KEY?{"accept":"application/json","x-api-key":RELAY_KEY}:{"accept":"application/json"},signal:AbortSignal.timeout(20000)})
   ]);
   webhooks=result[0]; const response=result[1]; relayHttp=response.status;
   const raw=await response.text();try{relay=JSON.parse(raw);}catch{}
  }
  const sourceSet=settlements.filter((x:any)=>String(x.chain).toLowerCase()===from&&hashMatches(from,x.tx_hash,sourceHash));
  const destSet=settlements.filter((x:any)=>String(x.chain).toLowerCase()===to&&hashMatches(to,x.tx_hash,destHash));
  const ss=sourceSet.length===1?sourceSet[0]:null,ds=destSet.length===1?destSet[0]:null;
  const latest=webhooks[0]??null;
  const listHas=(v:unknown,chain:string,h:unknown)=>Array.isArray(v)&&v.some(x=>hashMatches(chain,x,h));
  const checks:Record<string,boolean>={
   cycle_record_unique:cycles.length===1,
   cycle_is_settled:String(cycle?.status??"").toLowerCase()==="settled",
   leg_is_confirmed:String(l.status??"").toLowerCase()==="confirmed",
   relay_mapping_unique:maps.length===1,
   relay_intent_unique:intents.length===1,
   bridge_evidence_unique:bridge.length===1,
   relay_provider:String(intent?.quote_provider??"").toLowerCase()==="relay"&&String(e?.bridge_provider??"").toLowerCase()==="relay",
   relay_request_id_consistent:/^0x[0-9a-f]{64}$/i.test(requestId)&&eq(intent?.relay_request_id,requestId)&&eq(e?.relay_request_id,requestId)&&eq(e?.bridge_message_id,requestId),
   mapping_leg_matches:map?.leg_id===legId&&intent?.leg_id===legId&&e?.leg_id===legId,
   chain_ids_match:Number(map?.expected_origin_chain_id)===CHAIN_IDS[from]&&Number(map?.expected_destination_chain_id)===CHAIN_IDS[to]&&Number(intent?.origin_chain_id)===CHAIN_IDS[from]&&Number(intent?.destination_chain_id)===CHAIN_IDS[to],
   bridge_chains_match:String(e?.source_chain).toLowerCase()===from&&String(e?.destination_chain).toLowerCase()===to,
   token_addresses_match:!!l.from_token_address&&!!l.to_token_address&&eq(intent?.input_token_address,l.from_token_address)&&eq(intent?.output_token_address,l.to_token_address)&&eq(e?.source_asset,l.from_token_address)&&eq(e?.destination_asset,l.to_token_address),
   both_hashes_match_leg:hashMatches(from,e?.source_tx_hash,sourceHash)&&hashMatches(to,e?.destination_tx_hash,destHash),
   bridge_amount_evidence_present:decimal(e?.source_amount_raw)!==null&&decimal(e?.destination_amount_raw)!==null&&decimal(e?.source_amount_raw)!==0n&&decimal(e?.destination_amount_raw)!==0n&&typeof e?.evidence_digest==="string"&&/^[0-9a-f]{64}$/i.test(e.evidence_digest),
   relay_live_status_success:relayHttp>=200&&relayHttp<300&&String(relay?.status??"").toLowerCase()==="success",
   relay_live_chains_match:Number(relay?.originChainId)===CHAIN_IDS[from]&&Number(relay?.destinationChainId)===CHAIN_IDS[to],
   relay_live_source_hash_match:listHas(relay?.inTxHashes,from,sourceHash),
   relay_live_destination_hash_match:listHas(relay?.txHashes,to,destHash),
   signed_webhook_verified:!!latest?.signature_verified_at&&typeof latest?.payload_sha256==="string"&&/^[0-9a-f]{64}$/i.test(latest.payload_sha256),
   signed_webhook_matches:String(latest?.event_name)==="request.status.updated"&&String(latest?.relay_status).toLowerCase()==="success"&&eq(latest?.relay_request_id,requestId),
   signed_webhook_chains_match:Number(latest?.origin_chain_id)===CHAIN_IDS[from]&&Number(latest?.destination_chain_id)===CHAIN_IDS[to],
   signed_webhook_hashes_match:listHas(latest?.in_tx_hashes,from,sourceHash)&&listHas(latest?.tx_hashes,to,destHash),
   settlement_source_unique:sourceSet.length===1,
   settlement_destination_unique:destSet.length===1,
   source_chain_final_and_matched:!!ss&&ss.chain_confirmed===true&&Number(ss.confirmations)>0&&ss.reconciliation_status==="matched"&&ss.evidence_source===(from==="solana"?"solana_rpc":"robinhood_rpc"),
   destination_chain_final_and_matched:!!ds&&ds.chain_confirmed===true&&Number(ds.confirmations)>0&&ds.reconciliation_status==="matched"&&ds.evidence_source===(to==="solana"?"solana_rpc":"robinhood_rpc"),
   source_amounts_reconciled:!!ss&&ss.actual_input!==null&&ss.actual_output!==null&&within(ss.actual_input,l.input_amount,Number(ss.amount_tolerance_bps??50))&&within(ss.expected_input,l.input_amount,Number(ss.amount_tolerance_bps??50))&&decimal(ss.actual_output)!==null&&decimal(ss.actual_output)!==0n,
   destination_amounts_reconciled:!!ds&&ds.actual_input!==null&&ds.actual_output!==null&&within(ds.actual_output,l.output_amount,Number(ds.amount_tolerance_bps??50))&&within(ds.expected_output,l.output_amount,Number(ds.amount_tolerance_bps??50))&&decimal(ds.actual_input)!==null&&decimal(ds.actual_input)!==0n,
   pair_evidence_unique:pairs.length===1,
   pair_chains_and_hashes_match:!!pair&&String(pair.source_chain).toLowerCase()===from&&String(pair.destination_chain).toLowerCase()===to&&hashMatches(from,pair.source_tx_hash,sourceHash)&&hashMatches(to,pair.destination_tx_hash,destHash),
   pair_both_sides_confirmed:!!pair&&pair.source_confirmed===true&&pair.destination_confirmed===true&&pair.pair_status==="awaiting_linkage",
   pair_amounts_present:!!pair&&decimal(pair.source_actual_input)!==null&&decimal(pair.source_actual_output)!==null&&decimal(pair.destination_actual_input)!==null&&decimal(pair.destination_actual_output)!==null,
   pair_source_input_matches:!!pair&&within(pair.source_actual_input,l.input_amount,50),
   pair_destination_output_matches:!!pair&&within(pair.destination_actual_output,l.output_amount,50),
   capital_reservation_unique:reservations.length===1,
   capital_reservation_valid:reservations.length===1&&decimal(reservations[0].amount_usd)!==null&&decimal(reservations[0].amount_usd)!==0n&&["reserved","released","settled"].includes(String(reservations[0].status))&&!!reservations[0].authorization_ref&&reservations[0].wallet_balance_evidence!==null
  };
  const failed=Object.entries(checks).filter(([,v])=>!v).map(([k])=>k);
  const qualified=failed.length===0;
  return out({ok:true,gate:"cross-chain-recovery-qualification-gate",version:1,read_only:true,status:qualified?"qualified_for_recovery_review":"not_qualified",qualified_for_recovery_review:qualified,leg_id:legId,cycle_id:l.cycle_id,provider:"Relay",relay_request_id:requestId||null,source_chain:from,destination_chain:to,source_tx_hash:sourceHash,destination_tx_hash:destHash,settlement_rows:{source:sourceSet.length,destination:destSet.length},pair_rows:pairs.length,reservation_rows:reservations.length,checks,failed_checks:failed,decision_scope:"Qualification for a separate human-reviewed recovery-accounting step only. This gate does not mark funds recovered.",linkage_proven:false,counted_as_recovered_capital:false,database_write:false,cycle_status_changed:false,signing:false,broadcasting:false,swaps:false,funds_moved:false,frontend_changed:false});
 }catch(err){return out({ok:false,gate:"cross-chain-recovery-qualification-gate",version:1,error:err instanceof Error?err.message:String(err),read_only:true,funds_moved:false},502);}
});