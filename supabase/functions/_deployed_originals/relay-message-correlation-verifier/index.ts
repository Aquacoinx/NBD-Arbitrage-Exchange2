import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const BASE=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const RELAY_KEY=Deno.env.get("RELAY_API_KEY")??"";
const CHAIN_IDS:Record<string,number>={solana:792703809,robinhood:4663};
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"GET,OPTIONS"};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
function sameHash(chain:string,a:unknown,b:unknown){
 if(typeof a!=="string"||typeof b!=="string")return false;
 return chain==="solana"?a===b:a.toLowerCase()===b.toLowerCase();
}
async function rows(table:string,params:Record<string,string>){
 const q=new URLSearchParams(params);
 const r=await fetch(BASE+"/rest/v1/"+table+"?"+q.toString(),{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(12000)});
 const body=await r.text();if(!r.ok)throw new Error("DB_"+table+"_"+r.status+":"+body.slice(0,180));
 const data=body?JSON.parse(body):[];if(!Array.isArray(data))throw new Error("DB_RESPONSE_NOT_ARRAY_"+table);return data;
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
  const [legs,maps,intents,evidence]=await Promise.all([
   rows("cycle_leg_accounting",{select:"id,cycle_id,from_chain,to_chain,from_token_address,to_token_address,input_amount,output_amount,source_tx_hash,destination_tx_hash,tx_hash",id:"eq."+legId,limit:"2"}),
   rows("relay_request_cycle_leg_map",{select:"relay_request_id,leg_id,expected_origin_chain_id,expected_destination_chain_id,mapped_at",leg_id:"eq."+legId,limit:"2"}),
   rows("relay_execution_intents",{select:"relay_request_id,leg_id,quote_provider,quote_reference,origin_chain_id,destination_chain_id,input_asset,input_token_address,input_amount,output_asset,output_token_address,expected_output_amount,intent_status",leg_id:"eq."+legId,limit:"2"}),
   rows("cross_chain_bridge_evidence",{select:"leg_id,bridge_provider,bridge_message_id,relay_request_id,source_chain,destination_chain,source_tx_hash,destination_tx_hash,source_asset,destination_asset,correlation_status,evidence_digest",leg_id:"eq."+legId,limit:"2"})
  ]);
  if(legs.length!==1)return out({ok:true,status:"leg_missing_or_duplicated",read_only:true,correlation_proven:false},404);
  if(maps.length!==1||intents.length!==1||evidence.length!==1)return out({ok:true,status:"unique_relay_mapping_intent_and_bridge_evidence_required",counts:{maps:maps.length,intents:intents.length,evidence:evidence.length},read_only:true,correlation_proven:false});
  const l=legs[0],m=maps[0],i=intents[0],e=evidence[0];
  const from=String(l.from_chain??"").toLowerCase(),to=String(l.to_chain??"").toLowerCase();
  if(!CHAIN_IDS[from]||!CHAIN_IDS[to]||from===to)return out({ok:true,status:"unsupported_or_non_cross_chain_leg",read_only:true,correlation_proven:false});
  const requestId=String(m.relay_request_id??"");
  if(!/^0x[0-9a-f]{64}$/i.test(requestId))return out({ok:true,status:"invalid_relay_request_id",read_only:true,correlation_proven:false});
  const staticChecks={
   map_leg_matches:m.leg_id===legId,
   intent_leg_matches:i.leg_id===legId,
   intent_provider_is_relay:String(i.quote_provider).toLowerCase()==="relay",
   intent_request_matches_map:sameHash("robinhood",i.relay_request_id,requestId),
   evidence_provider_is_relay:String(e.bridge_provider).toLowerCase()==="relay",
   evidence_relay_request_matches:sameHash("robinhood",e.relay_request_id,requestId),
   evidence_message_id_matches:sameHash("robinhood",e.bridge_message_id,requestId),
   source_chain_matches:String(e.source_chain).toLowerCase()===from,
   destination_chain_matches:String(e.destination_chain).toLowerCase()===to,
   intent_chains_match:Number(i.origin_chain_id)===CHAIN_IDS[from]&&Number(i.destination_chain_id)===CHAIN_IDS[to],
   mapped_chains_match:Number(m.expected_origin_chain_id)===CHAIN_IDS[from]&&Number(m.expected_destination_chain_id)===CHAIN_IDS[to],
   source_hash_matches_leg:sameHash(from,e.source_tx_hash,l.source_tx_hash??l.tx_hash),
   destination_hash_matches_leg:sameHash(to,e.destination_tx_hash,l.destination_tx_hash),
   source_asset_matches:String(e.source_asset).toLowerCase()===String(l.from_token_address).toLowerCase(),
   destination_asset_matches:String(e.destination_asset).toLowerCase()===String(l.to_token_address).toLowerCase(),
   intent_input_asset_matches:String(i.input_token_address).toLowerCase()===String(l.from_token_address).toLowerCase(),
   intent_output_asset_matches:String(i.output_token_address).toLowerCase()===String(l.to_token_address).toLowerCase()
  };
  const [webhooks,relayResponse]=await Promise.all([
   rows("relay_webhook_inbox",{select:"relay_request_id,event_name,relay_status,event_timestamp_ms,origin_chain_id,destination_chain_id,in_tx_hashes,tx_hashes,payload_sha256,signature_verified_at,received_at",relay_request_id:"eq."+requestId,order:"event_timestamp_ms.desc",limit:"20"}),
   fetch("https://api.relay.link/intents/status/v3?requestId="+encodeURIComponent(requestId),{headers:RELAY_KEY?{"accept":"application/json","x-api-key":RELAY_KEY}:{"accept":"application/json"},signal:AbortSignal.timeout(20000)})
  ]);
  const relayText=await relayResponse.text();let relay:any=null;try{relay=JSON.parse(relayText);}catch{}
  const latest=webhooks[0]??null;
  const listHas=(v:unknown,chain:string,hash:unknown)=>Array.isArray(v)&&v.some(x=>sameHash(chain,x,hash));
  const providerChecks={
   relay_http_success:relayResponse.ok,
   relay_request_status_success:String(relay?.status??"").toLowerCase()==="success",
   relay_request_origin_chain:Number(relay?.originChainId)===CHAIN_IDS[from],
   relay_request_destination_chain:Number(relay?.destinationChainId)===CHAIN_IDS[to],
   relay_source_hash_in_provider_status:listHas(relay?.inTxHashes,from,l.source_tx_hash??l.tx_hash),
   relay_destination_hash_in_provider_status:listHas(relay?.txHashes,to,l.destination_tx_hash),
   signed_webhook_present:!!latest,
   signed_webhook_signature_verified:!!latest?.signature_verified_at,
   signed_webhook_payload_digest_present:typeof latest?.payload_sha256==="string"&&/^[0-9a-f]{64}$/i.test(latest.payload_sha256),
   signed_webhook_latest_status_success:String(latest?.relay_status??"").toLowerCase()==="success",
   signed_webhook_event_name:latest?.event_name==="request.status.updated",
   signed_webhook_request_matches:sameHash("robinhood",latest?.relay_request_id,requestId),
   signed_webhook_origin_chain:Number(latest?.origin_chain_id)===CHAIN_IDS[from],
   signed_webhook_destination_chain:Number(latest?.destination_chain_id)===CHAIN_IDS[to],
   signed_webhook_source_hash_matches:listHas(latest?.in_tx_hashes,from,l.source_tx_hash??l.tx_hash),
   signed_webhook_destination_hash_matches:listHas(latest?.tx_hashes,to,l.destination_tx_hash)
  };
  const checks={...staticChecks,...providerChecks};
  const passed=Object.values(checks).every(Boolean);
  return out({
   ok:true,verifier:"relay-message-correlation-verifier",version:1,
   status:passed?"provider_message_and_both_transaction_hashes_correlated":"correlation_incomplete_or_mismatch",
   correlation_proven:passed,provider:"Relay",relay_request_id:requestId,leg_id:legId,
   source_chain:from,destination_chain:to,source_tx_hash:l.source_tx_hash??l.tx_hash,destination_tx_hash:l.destination_tx_hash,
   relay_status:relay?.status??null,relay_http_status:relayResponse.status,
   signed_webhook_status:latest?.relay_status??null,signed_webhook_received_at:latest?.received_at??null,
   checks,failed_checks:Object.entries(checks).filter(([,v])=>!v).map(([k])=>k),
   onchain_finality_still_required:true,token_amount_match_still_required:true,
   settlement_accepted:false,counted_as_recovered_capital:false,
   database_write:false,cycle_status_changed:false,signing:false,broadcasting:false,swaps:false,funds_moved:false,
   note:"This verifies the same Relay request ID maps to the cycle leg and that Relay's live status plus a signature-verified webhook both carry the exact source and destination transaction hashes. It does not replace independent on-chain finality, token-delta, or asset checks."
  });
 }catch(err){return out({ok:false,verifier:"relay-message-correlation-verifier",version:1,error:err instanceof Error?err.message:String(err),read_only:true,funds_moved:false},502);}
});