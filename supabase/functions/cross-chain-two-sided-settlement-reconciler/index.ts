import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { fromRawAmount, toRawAmount, withinToleranceBps } from "../_shared/nbd-nbb-route-contract.ts";
import { verifySixLegRoundTripLinkage, verifyTwoSidedSettlement } from "../_shared/nbd-nbb-evidence-contract.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")??"",KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"",ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"",RELAY_KEY=Deno.env.get("RELAY_API_KEY")??"";
const SOL_RPC="https://api.mainnet-beta.solana.com",RH_RPC="https://rpc.mainnet.chain.robinhood.com";
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const TRANSFER="0xddf252ad1be2c89b69c2b068fc378daa952adf163c4a11628f55a4df523b3ef";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const solHash=(v:string)=>/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(v);
const evmHash=(v:string)=>/^0x[0-9a-f]{64}$/i.test(v);
const addr=(v:string)=>/^0x[0-9a-f]{40}$/i.test(v);
const ui=(n:bigint,d:number)=>fromRawAmount(n.toString(),d);
const raw=(v:string,d:number)=>BigInt(toRawAmount(v,d));
const within=withinToleranceBps;
async function rpc(url:string,method:string,params:unknown[]){const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(25000)});const j:any=await r.json().catch(()=>({}));if(!r.ok||j.error)throw new Error("RPC_"+method+":"+(j.error?.message??r.status));return j.result;}
async function db(path:string,method="GET",body?:unknown){const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="return=representation";}const r=await fetch(SUPABASE_URL+"/rest/v1/"+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const t=await r.text();let data:any=null;try{data=t?JSON.parse(t):null;}catch{data=t;}return {ok:r.ok,status:r.status,data};}
async function loadSixLegLinkage(roundTripKey:string,settlement:any){
 const ar=await db("round_trip_accounting?round_trip_key=eq."+encodeURIComponent(roundTripKey)+"&select=id,round_trip_key,cycle_1_id,cycle_2_id,usdg_link_amount&limit=2");
 if(!ar.ok||!Array.isArray(ar.data)||ar.data.length!==1)return {verified:false,failedChecks:["UNIQUE_SIX_LEG_ACCOUNTING_PARENT_MISSING_OR_AMBIGUOUS"]};
 const rt=ar.data[0];
 const [c1r,c2r,l1r,l2r]=await Promise.all([
  db("cycle_accounting?id=eq."+encodeURIComponent(rt.cycle_1_id)+"&select=id,cycle_type,status,start_asset,end_asset,start_amount,end_amount&limit=2"),
  db("cycle_accounting?id=eq."+encodeURIComponent(rt.cycle_2_id)+"&select=id,cycle_type,status,start_asset,end_asset,start_amount,end_amount&limit=2"),
  db("cycle_leg_accounting?cycle_id=eq."+encodeURIComponent(rt.cycle_1_id)+"&select=cycle_id,leg_number,from_asset,to_asset,input_amount,output_amount,status,tx_hash,source_tx_hash,destination_tx_hash&order=leg_number.asc"),
  db("cycle_leg_accounting?cycle_id=eq."+encodeURIComponent(rt.cycle_2_id)+"&select=cycle_id,leg_number,from_asset,to_asset,input_amount,output_amount,status,tx_hash,source_tx_hash,destination_tx_hash&order=leg_number.asc")
 ]);
 if([c1r,c2r,l1r,l2r].some(x=>!x.ok)||![c1r,c2r,l1r,l2r].every(x=>Array.isArray(x.data)))return {verified:false,failedChecks:["SIX_LEG_ACCOUNTING_RECORD_READ_FAILED"]};
 if(c1r.data.length!==1||c2r.data.length!==1)return {verified:false,failedChecks:["SIX_LEG_CYCLE_PARENT_MISSING_OR_AMBIGUOUS"]};
 return { ...verifySixLegRoundTripLinkage({cycle1:c1r.data[0],cycle2:c2r.data[0],cycle1Legs:l1r.data,cycle2Legs:l2r.data,roundTrip:rt,settlement}), accounting_round_trip_id:rt.id };
}

async function solSide(hash:string,mint:string,side:"source"|"destination"){
 const tx=await rpc(SOL_RPC,"getTransaction",[hash,{encoding:"jsonParsed",commitment:"finalized",maxSupportedTransactionVersion:0}]);
 if(!tx)return {ok:false,found:false,confirmed:false,error:"SOLANA_TRANSACTION_NOT_FINALIZED"};
 if(tx.meta?.err!==null)return {ok:false,found:true,confirmed:true,success:false,error:tx.meta?.err};
 let pre=0n,post=0n,decimals:number|null=null;
 for(const x of tx.meta?.preTokenBalances??[])if(x.owner===SOL_WALLET&&x.mint===mint){pre=BigInt(x.uiTokenAmount?.amount??"0");decimals=Number(x.uiTokenAmount?.decimals??0);}
 for(const x of tx.meta?.postTokenBalances??[])if(x.owner===SOL_WALLET&&x.mint===mint){post=BigInt(x.uiTokenAmount?.amount??"0");decimals=Number(x.uiTokenAmount?.decimals??0);}
 const delta=post-pre,amount=side==="source"?(delta<0n?-delta:0n):(delta>0n?delta:0n);
 return {ok:amount>0n,found:true,confirmed:true,success:true,slot:tx.slot,wallet:SOL_WALLET,mint,side,raw_amount:amount.toString(),amount:decimals===null?null:ui(amount,decimals),decimals,delta_raw:delta.toString(),evidence_scope:"FINALIZED_SOLANA_WALLET_TOKEN_BALANCE_DELTA"};
}
async function rhSide(hash:string,token:string,side:"source"|"destination"){
 const [chain,receipt,tx,latest]=await Promise.all([rpc(RH_RPC,"eth_chainId",[]),rpc(RH_RPC,"eth_getTransactionReceipt",[hash]),rpc(RH_RPC,"eth_getTransactionByHash",[hash]),rpc(RH_RPC,"eth_blockNumber",[])]);
 if(String(chain).toLowerCase()!=="0x1237")throw new Error("WRONG_ROBINHOOD_CHAIN");
 if(!receipt||!tx)return {ok:false,found:false,confirmed:false,error:"ROBINHOOD_TRANSACTION_NOT_MINED"};
 const confirmations=Number(BigInt(latest)-BigInt(receipt.blockNumber)+1n),success=String(receipt.status).toLowerCase()==="0x1";
 if(!success)return {ok:false,found:true,confirmed:confirmations>=12,success:false,confirmations,error:"ROBINHOOD_TRANSACTION_FAILED"};
 let amount=0n;
 for(const log of receipt.logs??[]){
  if(!addr(String(log.address??""))||String(log.address).toLowerCase()!==token.toLowerCase()||String(log.topics?.[0]??"").toLowerCase()!==TRANSFER)continue;
  const from="0x"+String(log.topics?.[1]??"").slice(-40).toLowerCase(),to="0x"+String(log.topics?.[2]??"").slice(-40).toLowerCase();
  if(side==="source"&&from===RH_WALLET.toLowerCase())amount+=BigInt(log.data??"0x0");
  if(side==="destination"&&to===RH_WALLET.toLowerCase())amount+=BigInt(log.data??"0x0");
 }
 const decimals=token.toLowerCase()===NBB.toLowerCase()?18:6;
 return {ok:amount>0n&&confirmations>=12,found:true,confirmed:confirmations>=12,success:true,confirmations,block_number:receipt.blockNumber,wallet:RH_WALLET,token,side,raw_amount:amount.toString(),amount:ui(amount,decimals),decimals,evidence_scope:"ROBINHOOD_FINALIZED_ERC20_TRANSFER_TO_OR_FROM_CENTRAL_WALLET"};
}
async function relayEvidence(requestId:string,origin:number,destination:number,sourceHash:string,destinationHash:string){
 const [statusResponse,webhook]=await Promise.all([
  fetch("https://api.relay.link/intents/status/v3?requestId="+encodeURIComponent(requestId),{headers:RELAY_KEY?{"accept":"application/json","x-api-key":RELAY_KEY}:{"accept":"application/json"},signal:AbortSignal.timeout(20000)}),
  db("relay_webhook_inbox?select=relay_request_id,event_name,relay_status,event_timestamp_ms,origin_chain_id,destination_chain_id,in_tx_hashes,tx_hashes,payload_sha256,signature_verified_at,received_at&relay_request_id=eq."+encodeURIComponent(requestId)+"&order=event_timestamp_ms.desc&limit=20")
 ]);
 const text=await statusResponse.text();let status:any=null;try{status=JSON.parse(text);}catch{}
 const events=Array.isArray(webhook.data)?webhook.data:[],latest=events[0]??null;
 const has=(v:any,chain:number,hash:string)=>Array.isArray(v)&&v.some(x=>chain===SOL?String(x)===hash:String(x).toLowerCase()===hash.toLowerCase());
 const checks={
  relay_status_http_ok:statusResponse.ok,
  relay_status_success:String(status?.status??"").toLowerCase()==="success",
  relay_origin_chain_matches:Number(status?.originChainId)===origin,
  relay_destination_chain_matches:Number(status?.destinationChainId)===destination,
  relay_source_hash_matches:has(status?.inTxHashes,origin,sourceHash),
  relay_destination_hash_matches:has(status?.txHashes,destination,destinationHash),
  webhook_lookup_ok:webhook.ok,
  signed_webhook_present:!!latest,
  webhook_signature_verified:!!latest?.signature_verified_at,
  webhook_digest_valid:typeof latest?.payload_sha256==="string"&&/^[0-9a-f]{64}$/i.test(latest.payload_sha256),
  webhook_success:String(latest?.relay_status??"").toLowerCase()==="success",
  webhook_event_name:latest?.event_name==="request.status.updated",
  webhook_request_matches:String(latest?.relay_request_id??"").toLowerCase()===requestId.toLowerCase(),
  webhook_origin_chain_matches:Number(latest?.origin_chain_id)===origin,
  webhook_destination_chain_matches:Number(latest?.destination_chain_id)===destination,
  webhook_source_hash_matches:has(latest?.in_tx_hashes,origin,sourceHash),
  webhook_destination_hash_matches:has(latest?.tx_hashes,destination,destinationHash)
 };
 return {ok:Object.values(checks).every(Boolean),request_id:requestId,provider_status:status?.status??null,provider_http_status:statusResponse.status,webhook_event_count:events.length,latest_webhook_at:latest?.received_at??null,checks,failed_checks:Object.entries(checks).filter(([,v])=>!v).map(([k])=>k),provider_status_snapshot:status??null,webhook_snapshot:latest??null};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return out({ok:false,error:"POST_ONLY"},405);
 if(!(req.headers.get("authorization")??"").startsWith("Bearer "))return out({ok:false,error:"AUTH_REQUIRED"},401);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return out({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 if(!SUPABASE_URL||!KEY||!RELAY_KEY)return out({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 try{
  const b=await req.json(),id=String(b?.round_trip_id??""),stage=String(b?.stage??""),sourceHash=String(b?.source_tx_hash??""),destHash=String(b?.destination_tx_hash??"");
  if(!uuid(id)||!["forward","return"].includes(stage)||!sourceHash||!destHash)return out({ok:false,error:"ROUND_TRIP_STAGE_AND_BOTH_TX_HASHES_REQUIRED"},400);
  const qr=await db("nbd_nbb_round_trips?id=eq."+id+"&select=id,round_trip_key,status,initial_nbd_amount,forward_quoted_nbb_amount,forward_nbb_amount,forward_quote_reference,return_quoted_nbd_amount,return_quote_reference,forward_source_tx_hash,forward_destination_tx_hash,return_source_tx_hash,return_destination_tx_hash,forward_linkage_verified,return_linkage_verified,forward_settled_at,return_settled_at&limit=1");
  const t=Array.isArray(qr.data)?qr.data[0]:null;if(!qr.ok||!t)return out({ok:false,error:"ROUND_TRIP_NOT_FOUND",status:qr.status},404);
  const forward=stage==="forward";
  const expectedStatus=forward?"forward_quoted":"return_quoted";
  if(t.status!==expectedStatus)return out({ok:false,error:"ROUND_TRIP_STAGE_STATUS_MISMATCH",expected_status:expectedStatus,actual_status:t.status},409);
  if(!forward&&(!t.forward_settled_at||!t.forward_linkage_verified||!t.forward_nbb_amount))return out({ok:false,error:"FORWARD_LEG_MUST_BE_VERIFIED_BEFORE_RETURN"},409);
  const requestId=String(forward?t.forward_quote_reference:t.return_quote_reference??"");
  if(!/^0x[0-9a-f]{64}$/i.test(requestId))return out({ok:false,error:"QUOTE_RELAY_REQUEST_ID_MISSING_OR_INVALID"},409);
  const origin=forward?SOL:RH,destination=forward?RH:SOL;
  const sourceToken=forward?NBD:NBB,destToken=forward?NBB:NBD;
  const expectedInput=forward?String(t.initial_nbd_amount):String(t.forward_nbb_amount);
  const expectedOutput=forward?String(t.forward_quoted_nbb_amount):String(t.return_quoted_nbd_amount);
  const decimals=forward?{source:6,destination:18}:{source:18,destination:6};
  const valid=(chain:number,hash:string)=>chain===SOL?solHash(hash):evmHash(hash);
  if(!valid(origin,sourceHash)||!valid(destination,destHash))return out({ok:false,error:"TX_HASH_FORMAT_DOES_NOT_MATCH_EXPECTED_CHAINS"},400);
  const [source,destinationEvidence]=await Promise.all([
   origin===SOL?solSide(sourceHash,sourceToken,"source"):rhSide(sourceHash,sourceToken,"source"),
   destination===SOL?solSide(destHash,destToken,"destination"):rhSide(destHash,destToken,"destination")
  ]);
  const sourceAmount=BigInt(source.raw_amount??"0"),destinationAmount=BigInt(destinationEvidence.raw_amount??"0");
  const expectedInputRaw=raw(expectedInput,decimals.source),expectedOutputRaw=raw(expectedOutput,decimals.destination);
  const sourceAmountMatches=within(sourceAmount,expectedInputRaw,50),destinationAmountMatches=within(destinationAmount,expectedOutputRaw,50);
  const relay=await relayEvidence(requestId,origin,destination,sourceHash,destHash);
  const settlementGate=verifyTwoSidedSettlement({source,destination:destinationEvidence,expectedInputRaw,expectedOutputRaw,sourceTxHash:sourceHash,destinationTxHash:destHash,relayLinked:relay.ok===true,toleranceBps:50});
  const bothChainSides=source.ok===true&&destinationEvidence.ok===true&&sourceAmountMatches&&destinationAmountMatches;
  const verified=settlementGate.verified;
  const evidence={stage,relay_request_id:requestId,source,destination:destinationEvidence,relay,expected:{input_amount:expectedInput,output_amount:expectedOutput,input_token:sourceToken,output_token:destToken},actual:{input_amount:source.amount??null,output_amount:destinationEvidence.amount??null},amount_tolerance_bps:50,both_chain_sides_confirmed:bothChainSides,relay_linkage_verified:relay.ok,verified,observed_at:new Date().toISOString()};
  if(!verified)return out({ok:true,stage,settlement_verified:false,source_confirmed:source.confirmed===true,destination_confirmed:destinationEvidence.confirmed===true,source_amount_matches:sourceAmountMatches,destination_amount_matches:destinationAmountMatches,relay_linkage_verified:relay.ok,failed_checks:[...settlementGate.failedChecks,...(source.ok?[]:["SOURCE_CHAIN_TX_OR_AMOUNT_UNVERIFIED"]),...(destinationEvidence.ok?[]:["DESTINATION_CHAIN_TX_OR_AMOUNT_UNVERIFIED"]),...relay.failed_checks],evidence,read_only:true,database_updated:false,cycle_execution_authorized:false,funds_moved:false});
  
  if(!forward){
   const sixLegSettlement={
    forward_source_tx_hash:String(t.forward_source_tx_hash??""),forward_destination_tx_hash:String(t.forward_destination_tx_hash??""),
    forward_nbb_amount:String(t.forward_nbb_amount??""),return_source_tx_hash:sourceHash,
    return_destination_tx_hash:destHash,return_nbd_amount:String(destinationEvidence.amount??""),settlement_evidence_verified:true
   };
   const sixLeg=await loadSixLegLinkage(String(t.round_trip_key??""),sixLegSettlement);
   if(!sixLeg.verified)return out({ok:false,error:"SIX_LEG_ACCOUNTING_LINKAGE_NOT_VERIFIED",failed_checks:sixLeg.failedChecks,read_only:true,database_updated:false,funds_moved:false},409);
  }
  if(forward){
   const ar=await db("round_trip_accounting?round_trip_key=eq."+encodeURIComponent(String(t.round_trip_key))+"&select=cycle_1_id&limit=2");
   if(!ar.ok||!Array.isArray(ar.data)||ar.data.length!==1)return out({ok:false,error:"SIX_LEG_ACCOUNTING_PARENT_MISSING_OR_AMBIGUOUS"},409);
   const lr=await db("cycle_leg_accounting?cycle_id=eq."+encodeURIComponent(String(ar.data[0].cycle_1_id))+"&leg_number=eq.2&select=from_asset,to_asset,output_amount,status,source_tx_hash,destination_tx_hash&limit=2");
   const leg=Array.isArray(lr.data)&&lr.data.length===1?lr.data[0]:null;
   if(!lr.ok||!leg||leg.status!=="confirmed"||leg.from_asset!=="NBD"||leg.to_asset!=="NBB"||String(leg.source_tx_hash??"").toLowerCase()!==sourceHash.toLowerCase()||String(leg.destination_tx_hash??"").toLowerCase()!==destHash.toLowerCase()||!within(raw(String(leg.output_amount),18),destinationAmount,50))return out({ok:false,error:"FORWARD_SETTLEMENT_DOES_NOT_MATCH_SIX_LEG_CYCLE_1_LEG_2",read_only:true,database_updated:false,funds_moved:false},409);
  }
  const patch=forward?{
   status:"waiting_for_return",forward_nbb_amount:destinationEvidence.amount,
   forward_source_tx_hash:sourceHash,forward_destination_tx_hash:destHash,
   forward_settlement_evidence:evidence,forward_settled_at:new Date().toISOString(),forward_linkage_verified:true
  }:{
   status:"return_settled",return_nbd_amount:destinationEvidence.amount,participant_payout_nbd_amount:destinationEvidence.amount,
   return_source_tx_hash:sourceHash,return_destination_tx_hash:destHash,
   return_settlement_evidence:evidence,return_settled_at:new Date().toISOString(),return_linkage_verified:true,
   settlement_evidence_verified:t.forward_linkage_verified===true&&!!t.forward_settled_at
  };
  
  const saved=await db("nbd_nbb_round_trips?id=eq."+id+"&status=eq."+expectedStatus,"PATCH",patch);
  if(!saved.ok||!Array.isArray(saved.data)||saved.data.length!==1)return out({ok:false,error:"SETTLEMENT_EVIDENCE_DATABASE_UPDATE_FAILED",status:saved.status,detail:saved.data},502);
  const event=await db("nbd_nbb_round_trip_events","POST",{round_trip_id:id,event_type:forward?"forward_settlement_verified":"return_settlement_verified",evidence});
  if(!event.ok)return out({ok:false,error:"SETTLEMENT_EVENT_WRITE_FAILED",settlement_record:saved.data[0],status:event.status},502);
  return out({ok:true,pipeline:"nbd_nbb_two_cycle_settlement_verifier",version:1,stage,direction:forward?"NBD_TO_NBB":"NBB_TO_NBD",settlement_verified:true,actual_input_amount:source.amount,actual_output_amount:destinationEvidence.amount,relay_linkage_verified:true,round_trip:saved.data[0],safeguards:{database_evidence_written:true,signing:false,broadcasting:false,swaps:false,transfers:false,payouts:false,funds_moved:false},checked_at:new Date().toISOString()});
 }catch(e){return out({ok:false,pipeline:"nbd_nbb_two_cycle_settlement_verifier",version:1,error:e instanceof Error?e.message:String(e),read_only:true,funds_moved:false},502);}
});