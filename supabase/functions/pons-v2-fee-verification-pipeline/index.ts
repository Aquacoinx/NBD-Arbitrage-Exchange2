import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { Interface, id, keccak256 } from "https://esm.sh/ethers@6.14.4";
import { serviceRoleFailure } from "../_shared/service-role-auth.ts";
import { PONS_V2_CURVE_EVENT_ABI, PONS_V2_HOOK_EVENT_ABI } from "../_shared/pons-v2-curve-events.ts";

const RPC = "https://rpc.mainnet.chain.robinhood.com";
const TRANSFER_TOPIC = id("Transfer(address,address,uint256)");
const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: HEADERS });
const isAddress = (v: unknown): v is string =>
  typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHash = (v: unknown): v is string =>
  typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

async function rpc(method: string, params: unknown[]) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(j.error?.message ?? "RPC_HTTP_" + r.status);
  return j.result;
}


const PONS_FACTORY = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";
const PONS_FEE_ESCROW = "0xd3afeb2a57f70ef218aa82451c51b2fb0416ac9e";
const PONS_BUYBACK_VAULT = "0x42df2a798f82289e177311362e8f5ccc45c1219c";
const PONS_HOOK = "0xe5e702641ea86f4ae6cc3cdaed2b886f976be044";
const addrTopic = (a:string) => "0x" + a.toLowerCase().replace(/^0x/,"").padStart(64,"0");
const asText = (v:any):string => typeof v === "bigint" ? v.toString() : String(v);
const bigintText = (v:any):string|null => { if(v===null||v===undefined) return null; try { return BigInt(String(v)).toString(); } catch { return null; } };
function eventTopics(iface:Interface, pattern:RegExp):string[] {
  const out:string[]=[];
  for (const f of Array.from(iface.fragments as any) as any[]) {
    if (f.type !== "event" || !pattern.test(f.name)) continue;
    try { const e=iface.getEvent(f.name); if(e) out.push(e.topicHash); } catch {}
  }
  return [...new Set(out)];
}
let nextLogRequestAt = 0;
const sleep = (ms:number) => new Promise(resolve => setTimeout(resolve,ms));
async function pacedGetLogs(filter:any) {
  const now=Date.now();
  const wait=Math.max(0,nextLogRequestAt-now);
  nextLogRequestAt=Math.max(now,nextLogRequestAt)+120;
  if(wait>0) await sleep(wait);
  return await rpc("eth_getLogs",[filter]);
}
async function inspectErc20Identity(token:string, quoteAsset:string|null) {
  const call = async (selector:string) => {
    try { return await rpc("eth_call",[{to:token,data:selector},"latest"]); } catch(e) { return {error:String(e)}; }
  };
  const decodeString = (v:any):string|null => {
    if(typeof v!=="string" || !/^0x[0-9a-fA-F]+$/.test(v) || v.length<66) return null;
    try {
      const raw=v.slice(2);
      const offset=Number(BigInt("0x"+raw.slice(0,64)))*2;
      const len=Number(BigInt("0x"+raw.slice(offset,offset+64)));
      const hex=raw.slice(offset+64,offset+64+len*2);
      return new TextDecoder().decode(Uint8Array.from(hex.match(/.{2}/g)??[],(b)=>parseInt(b,16)));
    } catch { return null; }
  };
  const decodeBytes32 = (v:any):string|null => {
    if(typeof v!=="string" || !/^0x[0-9a-fA-F]{64,}$/.test(v)) return null;
    try { return new TextDecoder().decode(Uint8Array.from(v.slice(2,66).match(/.{2}/g)??[],(b)=>parseInt(b,16))).replace(/\0+$/g,"").trim() || null; } catch { return null; }
  };
  const [nameRaw,symbolRaw,decimalsRaw,code] = await Promise.all([
    call("0x06fdde03"),call("0x95d89b41"),call("0x313ce567"),
    rpc("eth_getCode",[token,"latest"]).catch((e:any)=>({error:String(e)}))
  ]);
  const name=decodeString(nameRaw)??decodeBytes32(nameRaw);
  const symbol=decodeString(symbolRaw)??decodeBytes32(symbolRaw);
  let decimals:number|null=null;
  try { if(typeof decimalsRaw==="string"&&decimalsRaw.startsWith("0x")) decimals=Number(BigInt(decimalsRaw)); } catch {}
  const codeHex=typeof code==="string"?code:null;
  return {
    token_address:token.toLowerCase(),name,symbol,decimals,
    contract_code_available:!!codeHex&&codeHex!=="0x",
    runtime_bytecode_bytes:codeHex&&codeHex!=="0x"?(codeHex.length-2)/2:null,
    runtime_bytecode_keccak256:codeHex&&codeHex!=="0x"?keccak256(codeHex):null,
    compared_with_quote_asset:!!quoteAsset&&token.toLowerCase()===quoteAsset.toLowerCase(),
    identity_status:name||symbol||decimals!==null?"ONCHAIN_ERC20_METADATA_RETURNED":"TOKEN_CONTRACT_IDENTITY_UNRESOLVED",
    metadata_errors:{name: nameRaw?.error??null,symbol:symbolRaw?.error??null,decimals:decimalsRaw?.error??null,code:code?.error??null}
  };
}

async function scanRpcLogs(address:string, fromBlock:bigint, toBlock:bigint, topics:any[]) {
  const logs:any[]=[]; let cursor=fromBlock; let step=25000n; let requests=0;
  let retries=0; let rateLimitRetries=0; let complete=true; let error:string|null=null;
  while(cursor<=toBlock && requests<500) {
    const end=cursor+step-1n>toBlock?toBlock:cursor+step-1n;
    let attempt=0; let accepted=false;
    while(attempt<6 && !accepted) {
      requests++;
      try {
        const batch=await pacedGetLogs({address,fromBlock:"0x"+cursor.toString(16),toBlock:"0x"+end.toString(16),topics});
        if(!Array.isArray(batch)) throw new Error("ETH_GETLOGS_NON_ARRAY");
        if(batch.length>=1000) {
          if(step>500n) { step=step/2n; retries++; break; }
          throw new Error("ETH_GETLOGS_RESULT_CAP_REACHED");
        }
        logs.push(...batch); cursor=end+1n; accepted=true;
      } catch(e) {
        const message=String(e);
        const limited=/429|Too Many Requests|RATE.?LIMIT/i.test(message);
        if(limited) rateLimitRetries++;
        if(step>1000n && !limited) step=step/2n;
        if(attempt<5) {
          retries++; attempt++;
          await sleep(Math.min(12000,500*Math.pow(2,attempt-1)) + Math.floor(Math.random()*250));
        } else {
          complete=false; error=message; break;
        }
      }
    }
    if(!accepted) {
      if(!error) continue;
      break;
    }
  }
  if(cursor<=toBlock && !error) { complete=false; error="ETH_GETLOGS_CHUNK_LIMIT_REACHED"; }
  logs.sort((a,b)=>{ const ab=BigInt(a.blockNumber),bb=BigInt(b.blockNumber); if(ab!==bb) return ab<bb?-1:1; const al=BigInt(a.logIndex),bl=BigInt(b.logIndex); return al<bl?-1:al>bl?1:0; });
  return {logs,complete,error,requests,retries,rate_limit_retries:rateLimitRetries,
    last_completed_block:(cursor-1n).toString(),next_block:cursor<=toBlock?cursor.toString():null,
    from_block:fromBlock.toString(),to_block:toBlock.toString()};
}
function decodeContractLogs(iface:Interface, logs:any[], role:string) {
  const out:any[]=[];
  for(const log of logs) {
    try {
      const p=iface.parseLog({topics:log.topics,data:log.data});
      if(!p) continue;
      const fields:any={};
      const argumentMetadata=p.fragment.inputs.map((input:any,i:number)=>({
        index:i,name:input.name||("arg"+i),type:input.type,indexed:!!input.indexed,value:asText(p.args[i])
      }));
      argumentMetadata.forEach((arg:any)=>{ fields[arg.name]=arg.value; });
      out.push({role,event_name:p.name,transaction_hash:log.transactionHash,block_number:BigInt(log.blockNumber).toString(),transaction_index:log.transactionIndex?BigInt(log.transactionIndex).toString():null,log_index:BigInt(log.logIndex).toString(),fields,argument_metadata:argumentMetadata,raw_log:log});
    } catch {}
  }
  return out;
}
function pickField(fields:any, pattern:RegExp) {
  const k=Object.keys(fields??{}).find(x=>pattern.test(x));
  return k ? {name:k,value:fields[k]} : null;
}

type CheckpointRow = { scan_key:string; next_block:string|number; target_to_block:string|number; windows_completed:number; last_completed_block:string|number|null };
function checkpointAuthHeaders(): Record<string,string> {
  const legacy=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if(legacy) return {apikey:legacy,Authorization:"Bearer "+legacy,"Content-Type":"application/json"};
  const raw=Deno.env.get("SUPABASE_SECRET_KEYS");
  if(raw) { const keys=JSON.parse(raw); const key=keys.default; if(typeof key==="string"&&key.startsWith("sb_secret_")) return {apikey:key,"Content-Type":"application/json"}; }
  throw new Error("SUPABASE_BACKEND_SECRET_UNAVAILABLE");
}
function checkpointUrl() {
  const base=Deno.env.get("SUPABASE_URL"); if(!base) throw new Error("SUPABASE_URL_UNAVAILABLE");
  return (base.endsWith("/")?base.slice(0,-1):base)+"/rest/v1/pons_fee_scan_checkpoints";
}
async function checkpointRequest(url:string,init:RequestInit={}) {
  const mergedHeaders=new Headers(checkpointAuthHeaders());
  new Headers(init.headers).forEach((value,key)=>mergedHeaders.set(key,value));
  const r=await fetch(url,{...init,headers:mergedHeaders,signal:AbortSignal.timeout(10000)});
  const body=await r.text(); if(!r.ok) throw new Error("CHECKPOINT_DB_HTTP_"+r.status+":"+body.slice(0,500));
  return body?JSON.parse(body):[];
}

const feeCreditTableUrl = () => {
  const base=Deno.env.get("SUPABASE_URL");
  if(!base) throw new Error("SUPABASE_URL_UNAVAILABLE");
  return (base.endsWith("/")?base.slice(0,-1):base)+"/rest/v1/pons_fee_credit_events";
};
async function feeCreditDbRequest(url:string,init:RequestInit={}) {
  const mergedHeaders=new Headers(checkpointAuthHeaders());
  new Headers(init.headers).forEach((value,key)=>mergedHeaders.set(key,value));
  mergedHeaders.set("Accept-Profile","public");
  mergedHeaders.set("Content-Profile","public");
  const r=await fetch(url,{...init,headers:mergedHeaders,signal:AbortSignal.timeout(10000)});
  const body=await r.text();
  if(!r.ok) throw new Error("FEE_CREDIT_DB_HTTP_"+r.status+":"+body.slice(0,500));
  return body?JSON.parse(body):[];
}
async function persistFeeCreditEvents(tradeTxHash:string,events:any[],scanOnly=false) {
  if(scanOnly) return {stored:0,error:null,status:"SKIPPED_SCAN_ONLY"};
  if(!events.length) return {stored:0,error:null};
  const existing=await loadFeeCreditEvents(tradeTxHash).catch(()=>[]);
  const byKey=new Map<string,any>((existing??[]).map((x:any)=>[String(x.event_tx_hash).toLowerCase()+":"+String(x.log_index),x] as [string,any]));
  const rows=events.map((e:any)=>{
    const key=String(e.transaction_hash).toLowerCase()+":"+String(e.log_index),prior:any=byKey.get(key)??{};
    const freshStatus=e.match_status??"PENDING";
    const priorVerified=prior.transfer_match_status==="VERIFIED_EXACT_TRANSFER";
    return {
      trade_tx_hash:tradeTxHash.toLowerCase(),event_tx_hash:String(e.transaction_hash).toLowerCase(),
      block_number:String(e.block_number),transaction_index:e.transaction_index===null?(prior.transaction_index??null):String(e.transaction_index),
      log_index:String(e.log_index),token_address:e.token_address??prior.token_address??null,
      beneficiary_address:e.beneficiary??prior.beneficiary_address??null,
      amount_raw:e.amount_raw??prior.amount_raw??null,sender_address:e.expected_sender??prior.sender_address??null,
      event_fields:Object.keys(e.fields??{}).length?e.fields:(prior.event_fields??{}),
      raw_log:e.raw_log??prior.raw_log??null,
      transfer_match_status:(priorVerified&&freshStatus!=="VERIFIED_EXACT_TRANSFER")?prior.transfer_match_status:freshStatus,
      matched_transfer:e.escrow_incoming_transfer_matches?.[0]??prior.matched_transfer??null,
      last_scanned_at:new Date().toISOString(),updated_at:new Date().toISOString()
    };
  });
  const data=await feeCreditDbRequest(feeCreditTableUrl()+"?on_conflict=trade_tx_hash,event_tx_hash,log_index",{
    method:"POST",headers:{"Content-Type":"application/json","Prefer":"resolution=merge-duplicates,return=representation"},body:JSON.stringify(rows)
  });
  return {stored:Array.isArray(data)?data.length:rows.length,error:null};
}
async function loadFeeCreditEvents(tradeTxHash:string) {
  const q=new URLSearchParams({select:"*",trade_tx_hash:"eq."+tradeTxHash.toLowerCase(),order:"block_number.asc,log_index.asc"});
  return await feeCreditDbRequest(feeCreditTableUrl()+"?"+q.toString());
}

async function loadOrCreateCheckpoint(a:any) {
  const base=checkpointUrl(),canonicalKey=a.scanKey,legacyDefaultKey=canonicalKey+":default";
  const q=new URLSearchParams({select:"*",scan_key:"in.("+canonicalKey+","+legacyDefaultKey+")"});
  let rows=await checkpointRequest(base+"?"+q.toString());
  if(!Array.isArray(rows)) rows=[];
  const canonical=rows.find((x:any)=>x.scan_key===canonicalKey);
  const legacyDefault=rows.find((x:any)=>x.scan_key===legacyDefaultKey);
  const candidates=[canonical,legacyDefault].filter(Boolean);
  const best=candidates.sort((x:any,y:any)=>{ const a=BigInt(String(x.next_block)),b=BigInt(String(y.next_block)); return a>b?-1:a<b?1:0; })[0]??null;
  const targetTo=candidates.reduce((m:any,x:any)=>BigInt(String(x.target_to_block))>m?BigInt(String(x.target_to_block)):m,BigInt(a.targetTo));
  const initialFrom=candidates.reduce((m:any,x:any)=>BigInt(String(x.initial_from_block))<m?BigInt(String(x.initial_from_block)):m,BigInt(a.initialFrom));
  if(!canonical) {
    const payload={scan_key:canonicalKey,trade_tx_hash:a.tradeTxHash,scan_kind:a.scanKind,target_role:a.role,target_address:a.targetAddress.toLowerCase(),asset_address:a.assetAddress?.toLowerCase()??null,initial_from_block:initialFrom.toString(),next_block:best?String(best.next_block):initialFrom.toString(),target_to_block:targetTo.toString(),last_completed_block:best?.last_completed_block??null,last_window_from:best?.last_window_from??null,last_window_to:best?.last_window_to??null,windows_completed:Number(best?.windows_completed??0),status:best?(BigInt(String(best.next_block))>targetTo?"HISTORY_COMPLETE":best.status==="ERROR"?"ERROR":"WINDOW_COMPLETE"):"PENDING",last_error:best?.last_error??null};
    await checkpointRequest(base+"?on_conflict=scan_key",{method:"POST",headers:{Prefer:"resolution=ignore-duplicates,return=minimal"},body:JSON.stringify(payload)});
    rows=await checkpointRequest(base+"?"+new URLSearchParams({select:"*",scan_key:"eq."+canonicalKey}).toString());
    if(!Array.isArray(rows)||!rows.length) throw new Error("CHECKPOINT_CANONICAL_CREATE_OR_READ_FAILED");
    return rows[0] as CheckpointRow;
  }
  if(legacyDefault && (BigInt(String(best.next_block))>BigInt(String(canonical.next_block)) || targetTo>BigInt(String(canonical.target_to_block)) || initialFrom<BigInt(String(canonical.initial_from_block)))) {
    const mergedNext=BigInt(String(best.next_block));
    const patch={initial_from_block:initialFrom.toString(),next_block:mergedNext.toString(),target_to_block:targetTo.toString(),last_completed_block:best.last_completed_block??canonical.last_completed_block??null,last_window_from:best.last_window_from??canonical.last_window_from??null,last_window_to:best.last_window_to??canonical.last_window_to??null,windows_completed:Number(best.windows_completed??canonical.windows_completed??0),status:mergedNext>targetTo?"HISTORY_COMPLETE":best.status==="ERROR"?"ERROR":"WINDOW_COMPLETE",last_error:best.last_error??null,updated_at:new Date().toISOString()};
    const updateQ=new URLSearchParams({scan_key:"eq."+canonicalKey,next_block:"eq."+String(canonical.next_block),select:"*"});
    const updated=await checkpointRequest(base+"?"+updateQ.toString(),{method:"PATCH",headers:{Prefer:"return=representation"},body:JSON.stringify(patch)});
    if(Array.isArray(updated)&&updated.length) return updated[0] as CheckpointRow;
    rows=await checkpointRequest(base+"?"+new URLSearchParams({select:"*",scan_key:"eq."+canonicalKey}).toString());
    if(!Array.isArray(rows)||!rows.length) throw new Error("CHECKPOINT_CANONICAL_RECONCILE_READ_FAILED");
    return rows[0] as CheckpointRow;
  }
  return canonical as CheckpointRow;
}
async function patchCheckpoint(scanKey:string,expectedNext:string,patch:any) {
  const q=new URLSearchParams({scan_key:"eq."+scanKey,next_block:"eq."+expectedNext,select:"scan_key,next_block,status,windows_completed,last_completed_block,target_to_block"});
  return await checkpointRequest(checkpointUrl()+"?"+q.toString(),{method:"PATCH",headers:{Prefer:"return=representation"},body:JSON.stringify({...patch,updated_at:new Date().toISOString()})});
}
async function scanCheckpointWindow(a:any) {
  const baseScanKey=[a.tradeTxHash.toLowerCase(),a.scanKind,a.role,a.targetAddress.toLowerCase(),a.assetAddress?.toLowerCase()??"-"].join(":");
  const scanKey=baseScanKey+(a.scanKeySuffix&&a.scanKeySuffix!=="default"?":"+a.scanKeySuffix:"");
  const row=await loadOrCreateCheckpoint({...a,scanKey}),next=BigInt(String(row.next_block)),target=BigInt(a.targetTo),windows=Number(row.windows_completed??0);
  if(next>target) {
    const updated=await patchCheckpoint(scanKey,next.toString(),{target_to_block:target.toString(),status:"HISTORY_COMPLETE",last_error:null});
    if(!updated.length) throw new Error("CHECKPOINT_CONCURRENT_UPDATE");
    return {scan_key:scanKey,logs:[],complete:true,history_complete:true,window_complete:false,error:null,requests:0,retries:0,rate_limit_retries:0,last_completed_block:row.last_completed_block===null?null:String(row.last_completed_block),next_block:null,from_block:next.toString(),to_block:target.toString(),windows_completed:windows,status:"HISTORY_COMPLETE"};
  }
  const end=next+999n<target?next+999n:target;
  const result=await scanRpcLogs(a.targetAddress,next,end,a.topics);
  if(!result.complete) {
    await patchCheckpoint(scanKey,next.toString(),{target_to_block:target.toString(),status:"ERROR",last_error:String(result.error??"SCAN_WINDOW_FAILED").slice(0,2000)}).catch(()=>[]);
    return {...result,scan_key:scanKey,complete:false,history_complete:false,window_complete:false,checkpoint_advanced:false,windows_completed:windows,status:"ERROR"};
  }
  const newNext=end+1n,historyComplete=newNext>target;
  const updated=await patchCheckpoint(scanKey,next.toString(),{target_to_block:target.toString(),next_block:newNext.toString(),last_completed_block:end.toString(),last_window_from:next.toString(),last_window_to:end.toString(),windows_completed:windows+1,status:historyComplete?"HISTORY_COMPLETE":"WINDOW_COMPLETE",last_error:null});
  if(!updated.length) return {...result,logs:[],scan_key:scanKey,complete:false,history_complete:false,window_complete:false,checkpoint_advanced:false,error:"CHECKPOINT_CONCURRENT_UPDATE",windows_completed:windows,status:"ERROR"};
  return {...result,scan_key:scanKey,complete:historyComplete,history_complete:historyComplete,window_complete:true,checkpoint_advanced:true,last_completed_block:end.toString(),next_block:historyComplete?null:newNext.toString(),from_block:next.toString(),to_block:end.toString(),windows_completed:windows+1,status:historyComplete?"HISTORY_COMPLETE":"WINDOW_COMPLETE"};
}


async function inspectExactFeeCreditReceipt(events:any[], blockscoutBase:string, blockscoutHeaders:Record<string,string>) {
  const txHashes=[...new Set(events.map((e:any)=>String(e.transaction_hash).toLowerCase()))];
  const receiptResults:any[]=[];
  for(const txHash of txHashes) {
    try {
      const [receipt,tx]=await Promise.all([rpc("eth_getTransactionReceipt",[txHash]),rpc("eth_getTransactionByHash",[txHash])]);
      if(!receipt||!tx) { receiptResults.push({transaction_hash:txHash,ok:false,error:"TRANSACTION_OR_RECEIPT_UNAVAILABLE"}); continue; }
      const block=BigInt(receipt.blockNumber).toString();
      const transfers=(receipt.logs??[]).flatMap((l:any)=>{
        try {
          if(String(l.topics?.[0]).toLowerCase()!==TRANSFER_TOPIC.toLowerCase()||(l.topics??[]).length<3) return [];
          return [{source:"EXACT_TRANSACTION_RECEIPT",token:String(l.address).toLowerCase(),from:"0x"+String(l.topics[1]).slice(-40).toLowerCase(),to:"0x"+String(l.topics[2]).slice(-40).toLowerCase(),amount_raw:BigInt(l.data).toString(),transaction_hash:txHash,block_number:block,transaction_index:tx.transactionIndex?BigInt(tx.transactionIndex).toString():null,log_index:BigInt(l.logIndex).toString()}];
        } catch { return []; }
      });
      const eventLogs=(receipt.logs??[]).filter((l:any)=>String(l.address).toLowerCase()===PONS_FEE_ESCROW.toLowerCase()&&events.some((e:any)=>String(e.transaction_hash).toLowerCase()===txHash&&BigInt(e.block_number).toString()===block&&BigInt(e.log_index).toString()===BigInt(l.logIndex).toString())).map((l:any)=>({log_index:BigInt(l.logIndex).toString(),address:String(l.address).toLowerCase(),topics:l.topics,data:l.data}));
      receiptResults.push({transaction_hash:txHash,ok:true,block_number:block,transaction_index:tx.transactionIndex?BigInt(tx.transactionIndex).toString():null,receipt_status:String(receipt.status),receipt_verified:String(receipt.transactionHash).toLowerCase()===txHash&&String(tx.hash).toLowerCase()===txHash,fee_escrow_event_logs:eventLogs,transfer_logs:transfers});
    } catch(e) { receiptResults.push({transaction_hash:txHash,ok:false,error:String(e)}); }
  }
  let sourceEvidence:any={status:"SOURCE_UNAVAILABLE",verified_source:false,event_emit_contexts:[],source_host:null,error:null,source_parser:"COMMENT_AWARE_FUNCTION_BODY_SCAN"};
  const hosts=[{base:blockscoutBase,headers:blockscoutHeaders,label:"configured_blockscout_api"},{base:"https://robinhoodchain.blockscout.com/api/v2",headers:{accept:"application/json"},label:"public_explorer_fallback"}];
  for(const host of hosts) try {
    const r=await fetch(host.base+"/smart-contracts/"+PONS_FEE_ESCROW,{headers:host.headers,signal:AbortSignal.timeout(20000)});
    const body=await r.text(); let j:any=null; try { j=JSON.parse(body); } catch {}
    if(!r.ok||!j||!r.headers.get("content-type")?.toLowerCase().includes("application/json")) { sourceEvidence={status:"SOURCE_LOOKUP_NON_JSON_OR_HTTP_ERROR",verified_source:false,http_status:r.status,content_type:r.headers.get("content-type"),source_host:host.label,source_parser:"COMMENT_AWARE_FUNCTION_BODY_SCAN"}; continue; }
    if(j.is_verified!==true) sourceEvidence={status:"VERIFIED_SOURCE_NOT_CONFIRMED",verified_source:false,http_status:r.status,source_host:host.label,source_parser:"COMMENT_AWARE_FUNCTION_BODY_SCAN"};
    else {
      const files:any[]=[];
      const add=(name:string,content:any)=>{if(typeof content==="string"&&content.trim())files.push({name,content});};
      add(j.file_path??"source",j.source_code);
      if(Array.isArray(j.additional_sources)) for(const x of j.additional_sources)add(x.file_path??"additional_source",x.source_code);
      if(j.source_code&&typeof j.source_code==="object")for(const [name,content] of Object.entries(j.source_code))add(name,content);
      const contexts:any[]=[];
      for(const file of files) {
        // Mask comments and string literals while preserving offsets and braces.
        // This avoids false matches in comments/examples and permits comments between Solidity tokens.
        const code=file.content.split("");
        let state="code";
        for(let i=0;i<code.length;i++) {
          const c=code[i],n=code[i+1];
          if(state==="line_comment"){if(c==="\n")state="code";else if(c!=="\r")code[i]=" ";continue;}
          if(state==="block_comment"){if(c==="*"&&n==="/"){code[i]=" ";code[i+1]=" ";i++;state="code";}else if(c!=="\n"&&c!=="\r")code[i]=" ";continue;}
          if(state==="single"||state==="double"||state==="template"){const q=state==="single"?"'":state==="double"?'"':"`";if(c==="\\"){code[i]=" ";if(i+1<code.length){if(code[i+1]!=="\n"&&code[i+1]!=="\r")code[i+1]=" ";i++;}continue;}if(c===q){code[i]=" ";state="code";}else if(c!=="\n"&&c!=="\r")code[i]=" ";continue;}
          if(c==="/"&&n==="/"){code[i]=" ";code[i+1]=" ";i++;state="line_comment";continue;}
          if(c==="/"&&n==="*"){code[i]=" ";code[i+1]=" ";i++;state="block_comment";continue;}
          if(c==="'"){code[i]=" ";state="single";continue;}
          if(c==='"'){code[i]=" ";state="double";continue;}
          if(c==="`"){code[i]=" ";state="template";continue;}
        }
        const masked=code.join("");
        const functionRanges:any[]=[];
        const header=/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g;
        let h:any;
        while((h=header.exec(masked))!==null) {
          let paren=0,seenParen=false,open=-1,semi=-1;
          for(let k=masked.indexOf("(",h.index);k<masked.length;k++){
            if(masked[k]==="("){paren++;seenParen=true;}
            else if(masked[k]===")")paren--;
            else if(seenParen&&paren===0&&masked[k]==="{"){open=k;break;}
            else if(seenParen&&paren===0&&masked[k]===";"){semi=k;break;}
          }
          if(open<0||(semi>=0&&semi<open))continue;
          let depth=0,close=-1;
          for(let k=open;k<masked.length;k++){if(masked[k]==="{")depth++;else if(masked[k]==="}"){depth--;if(depth===0){close=k;break;}}}
          if(close>=0)functionRanges.push({name:h[1],start:h.index,open,close});
        }
        const emit=/\bemit\s+CreditedToken\s*\(/g;
        let m:any;
        while((m=emit.exec(masked))!==null) {
          const containing=functionRanges.filter(x=>x.start<=m.index&&x.close>=m.index).sort((a,b)=>b.start-a.start)[0]??null;
          const startAt=containing?containing.start:Math.max(0,m.index-500);
          const endAt=containing?containing.close+1:Math.min(file.content.length,m.index+2500);
          const context=file.content.slice(startAt,Math.min(endAt,m.index+5000));
          const maskedContext=masked.slice(startAt,Math.min(endAt,m.index+5000));
          const transferCalls=[...maskedContext.matchAll(/\b(?:safeTransferFrom|transferFrom|safeTransfer|transfer)\s*\(/g)].map((x:any)=>x[0].trim());
          contexts.push({file:file.name,function_name:containing?.name??null,emit_offset:m.index,context:context.slice(0,5000),transfer_calls:transferCalls,containing_function_found:!!containing});
        }
      }
      sourceEvidence={status:contexts.length?"VERIFIED_CREDIT_EVENT_EMISSION_CONTEXT_FOUND":"VERIFIED_SOURCE_BUT_EMIT_CONTEXT_NOT_FOUND",verified_source:true,contract_name:j.name??null,compiler_version:j.compiler_version??null,source_files_inspected:files.length,event_emit_contexts:contexts,source_host:host.label,source_parser:"COMMENT_AWARE_FUNCTION_BODY_SCAN",source_code_hash:files.length?keccak256(new TextEncoder().encode(files.map(x=>x.content).join("\n"))):null};
    }
  } catch(e) { sourceEvidence={status:"SOURCE_LOOKUP_FAILED",verified_source:false,error:String(e),source_host:host.label,source_parser:"COMMENT_AWARE_FUNCTION_BODY_SCAN"}; }
  return {status:"EXACT_RECEIPT_AND_SOURCE_INSPECTED",receipts:receiptResults,fee_escrow_source:sourceEvidence};
}

async function historicalTransactionReplayV48(credits:any[]) {
  const blocks=[...new Set(credits.map((x:any)=>String(x.block_number)))];
  const results:any[]=[];
  for(const block of blocks) {
    const blockCredits=credits.filter((x:any)=>String(x.block_number)===block);
    const blockHex="0x"+BigInt(block).toString(16);
    let replay:any=null, replayError:string|null=null;
    try {
      const rows=await rpc("trace_replayBlockTransactions",[blockHex,["trace","stateDiff"]]);
      if(!Array.isArray(rows)) throw new Error("TRACE_REPLAY_BLOCK_NON_ARRAY");
      const targetHashes=[...new Set(blockCredits.map((x:any)=>String(x.transaction_hash).toLowerCase()))];
      const targets=rows.filter((x:any)=>targetHashes.includes(String(x.transactionHash??x.transaction_hash??"").toLowerCase()));
      replay={
        method:"trace_replayBlockTransactions",
        block_number:block,
        transactions_returned:rows.length,
        target_transactions:targets.map((x:any)=>({
          transaction_hash:x.transactionHash??x.transaction_hash??null,
          transaction_index:bigintText(x.transactionPosition??x.transactionIndex??x.transaction_index),
          state_diff_available:!!x.stateDiff,
          state_diff:x.stateDiff??null,
          execution_trace_available:Array.isArray(x.trace),
          trace_count:Array.isArray(x.trace)?x.trace.length:0,
          trace:x.trace??null
        })),
        prior_transaction_state_diffs:rows.filter((x:any)=>{
          const ix=bigintText(x.transactionPosition??x.transactionIndex??x.transaction_index);
          const targetIndexes=blockCredits.map((c:any)=>bigintText(c.transaction_index)).filter((n): n is string => n!==null).map((n)=>BigInt(n));
          return ix!==null && targetIndexes.length>0 && BigInt(ix)>=0n && targetIndexes.some((targetIx:bigint)=>BigInt(ix)<targetIx);
        }).map((x:any)=>({
          transaction_hash:x.transactionHash??x.transaction_hash??null,
          transaction_index:bigintText(x.transactionPosition??x.transactionIndex??x.transaction_index),
          state_diff_available:!!x.stateDiff,
          state_diff:x.stateDiff??null
        }))
      };
    } catch(e) { replayError=String(e); }
    const txLocal:any[]=[];
    for(const txHash of [...new Set(blockCredits.map((x:any)=>String(x.transaction_hash).toLowerCase()))]) {
      try {
        const trace=await rpc("debug_traceTransaction",[txHash,{disableStorage:true,disableMemory:true,disableStack:false}]);
        const steps=Array.isArray(trace?.structLogs)?trace.structLogs:[];
        let logOrdinal=0;
        const writes:any[]=[];
        const logPositions:any[]=[];
        for(let i=0;i<steps.length;i++) {
          const step=steps[i],op=String(step.op??"");
          if(/^LOG[0-4]$/.test(op)) {
            logPositions.push({log_ordinal:logOrdinal,step_index:i,depth:step.depth??null});
            logOrdinal++;
          } else if(op==="SSTORE") {
            const st=Array.isArray(step.stack)?step.stack:[];
            writes.push({step_index:i,log_ordinal_before_next_log:logOrdinal,depth:step.depth??null,
              slot_word:st.length?("0x"+String(st[st.length-1]).replace(/^0x/,"").padStart(64,"0")):null,
              value_word:st.length>1?("0x"+String(st[st.length-2]).replace(/^0x/,"").padStart(64,"0")):null,
              storage_context:"NOT_RESOLVED_FROM_STRUCTLOGS"});
          }
        }
        txLocal.push({transaction_hash:txHash,status:"TARGET_TRANSACTION_STRUCTLOGS_RETURNED",
          struct_log_count:steps.length,receipt_log_opcode_count:logOrdinal,
          log_positions:logPositions,
          credit_log_trace_mapping_status:"UNRESOLVED_RECEIPT_LOG_TO_OPCODE_MAPPING",
          credit_log_trace_mapping_note:"Receipt log_index is not assumed equal to LOG opcode ordinal. SSTORE candidates are retained as transaction-local trace evidence only; no per-credit storage-write attribution is claimed.",
          credits_in_transaction:blockCredits.filter((c:any)=>String(c.transaction_hash).toLowerCase()===txHash).map((c:any)=>({credit_log_index:bigintText(c.log_index),beneficiary:c.beneficiary})),
          sstore_candidates:writes,authorization_verified:false,pnl_eligible:false});
      } catch(e) {
        txLocal.push({transaction_hash:txHash,status:"TARGET_TRANSACTION_OPCODE_TRACE_UNAVAILABLE",error:String(e),
          authorization_verified:false,pnl_eligible:false});
      }
    }
    results.push({block_number:block,
      block_replay_status:replay?"BLOCK_TRANSACTION_REPLAY_RETURNED":"BLOCK_TRANSACTION_REPLAY_UNAVAILABLE",
      replay,replay_error:replayError,transaction_local_opcode_traces:txLocal,
      interpretation:"This is raw transaction-order replay evidence only. State diffs and SSTORE candidates are not assigned to a beneficiary role without verified storage layout, execution-context attribution, and source-semantic proof.",
      authorization_verified:false,pnl_eligible:false,read_only:true,funds_moved:false});
  }
  return {status:results.length&&results.every((x:any)=>x.block_replay_status==="BLOCK_TRANSACTION_REPLAY_RETURNED")?"BLOCK_REPLAY_EVIDENCE_RETURNED_ROLE_MAPPING_PENDING":"BLOCK_REPLAY_PARTIAL_OR_UNAVAILABLE",
    method_order:["trace_replayBlockTransactions(trace,stateDiff)","debug_traceTransaction(structLogs)"],
    blocks:results,authorization_verified:false,pnl_eligible:false,read_only:true,funds_moved:false};
}

async function historicalPonsSettlementTrace(args:any) {
  const {curve,tradeBlock,latestBlock,quoteAsset,tokenAddress,semanticEvidence,blockscoutBase,blockscoutHeaders,tradeTxHash,scanOnly=false}=args;
  const scanWindowSize=1000n;
  const scanWindowStart:bigint|null=null;
  const roleTargets=[
    {role:"curve",address:curve},
    {role:"fee_escrow",address:PONS_FEE_ESCROW},
    {role:"buyback_vault",address:PONS_BUYBACK_VAULT},
    {role:"factory",address:PONS_FACTORY},
    {role:"hook",address:PONS_HOOK}
  ];
  const abiResults=await Promise.all(roleTargets.map(async t=>{
    const hosts=[{base:blockscoutBase,headers:blockscoutHeaders,label:"primary"},{base:"https://robinhoodchain.blockscout.com/api/v2",headers:{accept:"application/json"},label:"public_fallback"}];
    let last:any={role:t.role,address:t.address,abi:t.role==="curve"?(args.curveAbi??[]):[],verified:false,storage_layout:null,storage_layout_status:"VERIFIED_LAYOUT_NOT_EXPOSED",error:"CONTRACT_METADATA_LOOKUP_UNAVAILABLE"};
    for(const host of hosts) {
      try {
        const r=await fetch(host.base+"/smart-contracts/"+t.address,{headers:host.headers,signal:AbortSignal.timeout(15000)});
        const j=await r.json();
        if(r.ok&&Array.isArray(j.abi)&&j.abi.length) {
          const layout=j.storage_layout??j.storageLayout??j.compiler_output?.storageLayout??j.compilerOutput?.storageLayout??j.metadata?.output?.storageLayout??null;
          return {role:t.role,address:t.address,abi:t.role==="curve"&&Array.isArray(args.curveAbi)&&args.curveAbi.length?args.curveAbi:j.abi,verified:j.is_verified===true,
            storage_layout:layout,storage_layout_status:layout&&Array.isArray(layout.storage)&&layout.types?"VERIFIED_LAYOUT_METADATA_PRESENT":"VERIFIED_LAYOUT_NOT_EXPOSED",
            layout_source_host:host.label,http_status:r.status,source_host:host.label};
        }
        last={...last,http_status:r.status,error:"CONTRACT_ABI_HTTP_"+r.status,source_host:host.label};
      } catch(e) { last={...last,error:String(e),source_host:host.label}; }
    }
    return last;
  }));
  const interfaces:any={};
  const abiFallbacks:any={};
  for(const x of abiResults) if(x.abi.length) { try { interfaces[x.role]=new Interface(x.abi); } catch {} }
  // Documented event signatures are discovery/decoding fallbacks only. They
  // are not verified full ABIs and cannot establish fee-recipient authority.
  if(!interfaces.curve) {
    interfaces.curve=new Interface([...PONS_V2_CURVE_EVENT_ABI]);
    abiFallbacks.curve={source:"documented_curve_event_signature_fallback",verified:false,authoritative:false};
  }
  if(!interfaces.hook) {
    interfaces.hook=new Interface([...PONS_V2_HOOK_EVENT_ABI]);
    abiFallbacks.hook={source:"documented_hook_event_signature_fallback",verified:false,authoritative:false};
  }
  const patterns:any={
    curve:/CurveBuy|CurveSell|SnipeTaxCharged|SnipeTaxExempted|FeesSwept|FeesRescued|FeeRecipient|Beneficiar|Collector|Treasury|Config|Setting|Role/,
    fee_escrow:/Credited|Withdraw|Claim|Paid|FeeRecipient|Beneficiar|Collector|Treasury|Config|Setting|Role/,
    buyback_vault:/Locked|Released|Recipient|Vesting|Fee|Beneficiar|Collector|Treasury|Config|Setting|Role/,
    factory:/CreatorFeeRecipient|TokenLaunched|Fee|Recipient|Beneficiar|Collector|Treasury|Config|Setting|Role/,
    hook:/PoolRegistered|HookFeeCollected|PoolFeesSwept|ProtocolFeeRecipient|FeeRecipient|Recipient|Beneficiar|Collector|Treasury|Config|Setting|Role/
  };
  // v29 had already advanced FeeEscrow through one window before inbound
  // recipient-filtered transfers existed. Replay that last completed window
  // once, without advancing the FeeEscrow cursor, so both evidence sets align.
  let legacyCreditReplay:any=null;
  if(quoteAsset && isAddress(quoteAsset)) {
    const feeKey=[tradeTxHash.toLowerCase(),"contract_events","fee_escrow",PONS_FEE_ESCROW.toLowerCase(),"-"].join(":");
    const inboundKey=[tradeTxHash.toLowerCase(),"token_transfers","quote_asset",quoteAsset.toLowerCase(),quoteAsset.toLowerCase(),"inbound_fee_escrow"].join(":");
    const feeQ=new URLSearchParams({select:"last_window_from,last_window_to,windows_completed,next_block",scan_key:"eq."+feeKey});
    const inboundQ=new URLSearchParams({select:"scan_key",scan_key:"eq."+inboundKey});
    const [feeRows,inboundRows]=await Promise.all([
      checkpointRequest(checkpointUrl()+"?"+feeQ.toString()),
      checkpointRequest(checkpointUrl()+"?"+inboundQ.toString())
    ]);
    if(Array.isArray(feeRows)&&feeRows.length&&Array.isArray(inboundRows)&&inboundRows.length===0&&feeRows[0].last_window_from!==null&&feeRows[0].last_window_to!==null) {
      legacyCreditReplay={from:BigInt(String(feeRows[0].last_window_from)),to:BigInt(String(feeRows[0].last_window_to)),scan_key:feeKey,windows_completed:Number(feeRows[0].windows_completed??0)};
    }
  }
  const scans:any={};
  await Promise.all(roleTargets.map(async t=>{
    const iface=interfaces[t.role];
    if(!iface) { scans[t.role]={logs:[],complete:false,error:"VERIFIED_ABI_UNAVAILABLE",requests:0}; return; }
    const topics=eventTopics(iface,patterns[t.role]);
    if(!topics.length) { scans[t.role]={logs:[],complete:false,error:"RELEVANT_EVENT_ABI_NOT_FOUND",requests:0}; return; }
    const baseLower=t.role==="factory" && args.launchBlock!==null ? args.launchBlock : tradeBlock;
    const baseUpper=latestBlock;
    if(t.role==="fee_escrow"&&legacyCreditReplay) {
      const replay=await scanRpcLogs(t.address,legacyCreditReplay.from,legacyCreditReplay.to,topics);
      scans[t.role]={...replay,complete:false,history_complete:false,window_complete:replay.complete,checkpoint_advanced:false,scan_key:legacyCreditReplay.scan_key,status:replay.complete?"LEGACY_WINDOW_REPLAY":"ERROR",windows_completed:legacyCreditReplay.windows_completed};
    } else {
      scans[t.role]=await scanCheckpointWindow({tradeTxHash,scanKind:"contract_events",role:t.role,targetAddress:t.address,assetAddress:null,initialFrom:baseLower,targetTo:baseUpper,topics:[topics]});
    }
  }));
  const decoded:any={};
  for(const t of roleTargets) decoded[t.role]=decodeContractLogs(interfaces[t.role]??new Interface([]),scans[t.role]?.logs??[],t.role);
  // Replay the two previously discovered FeeEscrow credits at their exact historical block/log positions.
  const priorCreditAnchors=[
    {tx:"0x5f229a17a81b2d757144ef2231f76718af56eefc51609e4ccbc2d414a380b537",block:139380566n,logIndex:"13"},
    {tx:"0x5f229a17a81b2d757144ef2231f76718af56eefc51609e4ccbc2d414a380b537",block:139380566n,logIndex:"16"}
  ];
  const creditTopics=eventTopics(interfaces.fee_escrow??new Interface([]),/^CreditedToken$/);
  const replayedPriorCredits:any[]=[];
  if(creditTopics.length) {
    const replay=await scanRpcLogs(PONS_FEE_ESCROW,139380566n,139380566n,[creditTopics]);
    if(replay.complete) {
      const exactLogs=replay.logs.filter((l:any)=>priorCreditAnchors.some(a=>a.tx.toLowerCase()===String(l.transactionHash).toLowerCase()&&a.logIndex===BigInt(l.logIndex).toString()));
      replayedPriorCredits.push(...decodeContractLogs(interfaces.fee_escrow??new Interface([]),exactLogs,"fee_escrow"));
    }
  }
  decoded.fee_escrow=[...new Map([...(decoded.fee_escrow??[]),...replayedPriorCredits].map((e:any)=>[e.transaction_hash.toLowerCase()+":"+e.log_index,e])).values()];
  const relevant=(role:string,names:RegExp)=>decoded[role].filter((x:any)=>names.test(x.event_name));
  const curveDistributions=relevant("curve",/FeesSwept|FeesRescued/);
  let escrowCredits=relevant("fee_escrow",/^CreditedToken$/);
  const previouslyStoredCredits=await loadFeeCreditEvents(tradeTxHash).catch(()=>[]);
  escrowCredits=[...new Map([...escrowCredits,...(previouslyStoredCredits??[]).filter((e:any)=>!escrowCredits.some((x:any)=>x.transaction_hash.toLowerCase()===String(e.event_tx_hash).toLowerCase()&&String(x.log_index)===String(e.log_index))).map((e:any)=>({
    role:"fee_escrow",event_name:"CreditedToken",transaction_hash:e.event_tx_hash,block_number:String(e.block_number),
    transaction_index:e.transaction_index===null?null:String(e.transaction_index),log_index:String(e.log_index),fields:e.event_fields??{},raw_log:e.raw_log??null
  }))].map((e:any)=>[e.transaction_hash.toLowerCase()+":"+e.log_index,e])).values()];
  const vaultLocks=relevant("buyback_vault",/^Locked$/);
  const vaultReleases=relevant("buyback_vault",/^Released$/);
  const tokenList=[...new Set([quoteAsset,tokenAddress].filter((x:any)=>typeof x==="string"&&/^0x[0-9a-fA-F]{40}$/.test(x)).map((x:string)=>x.toLowerCase()))];
  const transferSources=[curve,PONS_FEE_ESCROW,PONS_BUYBACK_VAULT].map((x:string)=>x.toLowerCase());
  const transferSourceTopics=transferSources.map(addrTopic);
  const transferScanResults:any[]=await Promise.all(tokenList.map(async(token:string)=>{
    const r=await scanCheckpointWindow({tradeTxHash,scanKind:"token_transfers",role:token===quoteAsset?.toLowerCase()?"quote_asset":"trade_token",targetAddress:token,assetAddress:token,initialFrom:tradeBlock,targetTo:latestBlock,topics:[TRANSFER_TOPIC,transferSourceTopics]});
    return {token,direction:"FROM_KNOWN_PONS_CONTRACTS",from_addresses:transferSources,...r};
  }));
  // Separate durable scan for all USDG transfers arriving at FeeEscrow.
  // The topic[2] filter catches unknown senders and has its own checkpoint.
  if(quoteAsset && isAddress(quoteAsset)) {
    const inbound=await scanCheckpointWindow({tradeTxHash,scanKind:"token_transfers",role:"quote_asset",targetAddress:quoteAsset,assetAddress:quoteAsset,scanKeySuffix:"inbound_fee_escrow",initialFrom:legacyCreditReplay?.from??tradeBlock,targetTo:latestBlock,topics:[TRANSFER_TOPIC,null,[addrTopic(PONS_FEE_ESCROW)]]});
    transferScanResults.push({token:quoteAsset.toLowerCase(),direction:"TO_FEE_ESCROW",recipient:PONS_FEE_ESCROW,...inbound});
  }
  const transfers:any[]=[];
  for(const r of transferScanResults) for(const l of r.logs) {
    try {
      const from="0x"+l.topics[1].slice(-40).toLowerCase();
      const to="0x"+l.topics[2].slice(-40).toLowerCase();
      transfers.push({token:l.address.toLowerCase(),from,to,amount_raw:BigInt(l.data).toString(),transaction_hash:l.transactionHash,block_number:BigInt(l.blockNumber).toString(),transaction_index:l.transactionIndex?BigInt(l.transactionIndex).toString():null,log_index:BigInt(l.logIndex).toString()});
    } catch {}
  }
  // Also scan the exact event block for every token contract named by a CreditedToken event.
  // This avoids assuming that every escrow credit is denominated in configured USDG.
  const eventTokenAddresses:string[]=[...new Set<string>(escrowCredits.map((e:any)=>{
    const candidates=Object.entries(e.fields??{}).filter(([k,v]:any)=>/(token|asset|currency)/i.test(k)&&isAddress(v));
    return candidates.length===1?String(candidates[0][1]).toLowerCase():null;
  }).filter((x:unknown): x is string => typeof x==="string"&&isAddress(x)))];
  const eventTokenTransferScans:any[]=await Promise.all(eventTokenAddresses.map(async(token:string)=>{
    const related=escrowCredits.filter((e:any)=>{
      const candidates=Object.entries(e.fields??{}).filter(([k,v]:any)=>/(token|asset|currency)/i.test(k)&&isAddress(v));
      return candidates.length===1&&String(candidates[0][1]).toLowerCase()===token;
    });
    const blocks=related.map((e:any)=>BigInt(e.block_number));
    const from=blocks.reduce((a:bigint,b:bigint)=>a<b?a:b);
    const to=blocks.reduce((a:bigint,b:bigint)=>a>b?a:b);
    const r=await scanRpcLogs(token,from,to,[TRANSFER_TOPIC,null,[addrTopic(PONS_FEE_ESCROW)]]);
    return {token,direction:"TO_FEE_ESCROW_EVENT_TOKEN",recipient:PONS_FEE_ESCROW,...r};
  }));
  transferScanResults.push(...eventTokenTransferScans);
  // Continue the beneficiary leg for each event-identified token: scan outgoing
  // FeeEscrow transfers over the existing durable checkpoint model. This does
  // not by itself establish fee semantics or authorization.
  const eventTokenReceiptScans:any[]=await Promise.all(eventTokenAddresses.map(async(token:string)=>{
    // The checkpoint table intentionally restricts target_role to its established
    // vocabulary. Keep the token-specific scan key and semantics in the result,
    // while mapping its storage role to the allowed asset category.
    const checkpointRole=token.toLowerCase()===(quoteAsset??"").toLowerCase()?"quote_asset":"trade_token";
    try {
      const r=await scanCheckpointWindow({
        tradeTxHash,scanKind:"token_transfers",role:checkpointRole,
        targetAddress:token,assetAddress:token,scanKeySuffix:"beneficiary_receipts",
        initialFrom:tradeBlock,targetTo:latestBlock,
        topics:[TRANSFER_TOPIC,[addrTopic(PONS_FEE_ESCROW)]]
      });
      return {token,direction:"FROM_FEE_ESCROW_BENEFICIARY_RECEIPTS",checkpoint_role:checkpointRole,sender:PONS_FEE_ESCROW,...r};
    } catch(e) {
      return {token,direction:"FROM_FEE_ESCROW_BENEFICIARY_RECEIPTS",checkpoint_role:checkpointRole,
        scan_key:null,complete:false,history_complete:false,window_complete:false,
        checkpoint_advanced:false,status:"ERROR",error:String(e),logs:[],requests:0,
        authorization_verified:false,pnl_eligible:false};
    }
  }));
  transferScanResults.push(...eventTokenReceiptScans);
  const eventTokenIdentity:any[] = await Promise.all(eventTokenAddresses.map((token:string)=>inspectErc20Identity(token,quoteAsset??null)));
  const exactReceiptEvidence=await inspectExactFeeCreditReceipt(escrowCredits,blockscoutBase,blockscoutHeaders);
  const receiptTransfers=(exactReceiptEvidence.receipts??[]).flatMap((x:any)=>x.transfer_logs??[]);
  const allTransfers=[...transfers,...receiptTransfers];
  const uniqueTransfers=[...new Map(allTransfers.map((x:any)=>[x.transaction_hash+":"+x.log_index,x])).values()];
  const escrowCreditsDetailed=escrowCredits.map((e:any)=>{
    const f=e.fields??{};
    const tokenFields=Object.entries(f).filter(([k,v]:any)=>/(token|asset|currency)/i.test(k)&&isAddress(v));
    const beneficiaryFields=Object.entries(f).filter(([k,v]:any)=>/(recipient|beneficiary|account|owner)/i.test(k)&&isAddress(v));
    const amountFields=Object.entries(f).filter(([k,v]:any)=>/(amount|value|quantity|credited)/i.test(k)&&/^\d+$/.test(String(v)));
    const senderFields=Object.entries(f).filter(([k,v]:any)=>/(sender|from|source|caller)/i.test(k)&&isAddress(v));
    const tokenField=tokenFields.length===1?tokenFields[0]:null;
    const beneficiaryField=beneficiaryFields.length===1?beneficiaryFields[0]:null;
    const amountField=amountFields.length===1?amountFields[0]:null;
    const senderField=senderFields.length===1?senderFields[0]:null;
    const tokenAddressValue=tokenField?String(tokenField[1]).toLowerCase():null;
    const beneficiary=beneficiaryField?String(beneficiaryField[1]).toLowerCase():null;
    const expectedSender=senderField?String(senderField[1]).toLowerCase():null;
    const rawAmount=amountField?String(amountField[1]):null;
    const eventBlock=BigInt(e.block_number), eventLogIndex=BigInt(e.log_index);
    const receiptForEvent=(exactReceiptEvidence.receipts??[]).find((x:any)=>String(x.transaction_hash).toLowerCase()===e.transaction_hash.toLowerCase()&&x.ok===true&&x.receipt_verified===true&&x.receipt_status!=="0x0"&&x.block_number===eventBlock.toString());
    const escrowEventInReceipt=(receiptForEvent?.fee_escrow_event_logs??[]).some((x:any)=>x.log_index===eventLogIndex.toString());
    const incomingCandidates=uniqueTransfers.filter((t:any)=>t.transaction_hash.toLowerCase()===e.transaction_hash.toLowerCase()&&BigInt(t.block_number)===eventBlock&&t.to===PONS_FEE_ESCROW.toLowerCase()&&t.token===tokenAddressValue&&t.amount_raw===rawAmount&&BigInt(t.log_index)<eventLogIndex&&(expectedSender?t.from===expectedSender:t.source==="EXACT_TRANSACTION_RECEIPT"));
    const incoming=incomingCandidates.length===1?incomingCandidates:[];
    const resolvedSender=expectedSender??(incoming.length===1?incoming[0].from:null);
    const outgoing=uniqueTransfers.filter((t:any)=>t.from===PONS_FEE_ESCROW.toLowerCase()&&t.token===tokenAddressValue&&t.to===beneficiary&&t.amount_raw===rawAmount&&(BigInt(t.block_number)>eventBlock||(BigInt(t.block_number)===eventBlock&&e.transaction_index!==null&&t.transaction_index!==null&&BigInt(t.transaction_index)>BigInt(e.transaction_index))));
    const fieldsUnambiguous=!!tokenField&&!!beneficiaryField&&!!amountField;
    const sourceEmitVerified=exactReceiptEvidence.fee_escrow_source?.verified_source===true&&exactReceiptEvidence.fee_escrow_source?.event_emit_contexts?.length>0;
    const exactReceiptTransferMatched=fieldsUnambiguous&&incomingCandidates.length===1&&!!receiptForEvent&&escrowEventInReceipt;
    const verified=exactReceiptTransferMatched&&sourceEmitVerified;
    const matchStatus=!fieldsUnambiguous?"EVENT_FIELDS_MISSING_OR_AMBIGUOUS":!receiptForEvent||!escrowEventInReceipt?"EXACT_EVENT_RECEIPT_NOT_VERIFIED":incomingCandidates.length===0?"NO_EXACT_PRECEDING_RECEIPT_TRANSFER":incomingCandidates.length>1?"AMBIGUOUS_MULTIPLE_EXACT_RECEIPT_TRANSFERS":!sourceEmitVerified?"EXACT_RECEIPT_TRANSFER_MATCHED_SOURCE_SEMANTICS_PENDING":"VERIFIED_EXACT_TRANSFER";
    const namedKeys=new Set(Object.keys(f));
    const unmappedAddressArguments=(e.argument_metadata??[]).filter((a:any)=>a.type==="address"&&!/(token|asset|currency|recipient|beneficiary|account|owner|sender|from|source|caller)/i.test(a.name)).map((a:any)=>({index:a.index,name:a.name,type:a.type,indexed:a.indexed,value:a.value}));
    const unmappedUintArguments=(e.argument_metadata??[]).filter((a:any)=>/^uint(\d+)?$/.test(a.type)&&!/(amount|value|quantity|credited)/i.test(a.name)).map((a:any)=>({index:a.index,name:a.name,type:a.type,indexed:a.indexed,value:a.value}));
    return {...e,token_address:tokenAddressValue,beneficiary,amount_raw:rawAmount,exact_receipt_transfer_matched:exactReceiptTransferMatched,event_argument_metadata:e.argument_metadata??[],unmapped_address_arguments:unmappedAddressArguments,unmapped_uint_arguments:unmappedUintArguments,event_field_selection:{token_field:tokenField?.[0]??null,beneficiary_field:beneficiaryField?.[0]??null,amount_field:amountField?.[0]??null,sender_field:senderField?.[0]??null,abi_argument_metadata_present:Array.isArray(e.argument_metadata),unambiguous:fieldsUnambiguous},expected_sender:resolvedSender,sender_evidence:incoming.length===1?{source:"ERC20_TRANSFER_FROM_FIELD_IN_EXACT_TRANSACTION_RECEIPT",sender:incoming[0].from,transfer_log_index:incoming[0].log_index,receipt_verified:true}:null,escrow_incoming_transfer_candidates:incomingCandidates,escrow_incoming_transfer_matches:incoming,match_status:matchStatus,escrow_credit_transfer_verified:verified,beneficiary_outgoing_exact_matches:outgoing,beneficiary_receipt_exact_match:outgoing.length===1};
  });
  const feeCreditPersistence=await persistFeeCreditEvents(tradeTxHash,escrowCreditsDetailed,scanOnly).catch((e:any)=>({stored:0,error:String(e)}));

  // Reconstruct observed configuration-event ordering at each exact credit log.
  // This remains candidate evidence, not authoritative storage state.
  const assignmentEventScans:any={};
  await Promise.all(roleTargets.map(async(target:any)=>{
    const iface=interfaces[target.role];
    const topics=iface?eventTopics(iface,patterns[target.role]):[];
    if(!iface||!topics.length) {
      assignmentEventScans[target.role]={logs:[],complete:false,history_complete:false,error:!iface?"VERIFIED_ABI_UNAVAILABLE":"ASSIGNMENT_EVENT_TOPICS_UNAVAILABLE"};
      return;
    }
    const initialFrom=target.role==="factory"&&args.launchBlock!==null?args.launchBlock:tradeBlock;
    assignmentEventScans[target.role]=await scanCheckpointWindow({
      tradeTxHash,scanKind:"contract_events",role:target.role,targetAddress:target.address,
      assetAddress:null,scanKeySuffix:"assignment_timeline_v45",
      initialFrom,targetTo:latestBlock,topics:[topics]
    });
  }));
  const assignmentEventDecoded:any={};
  for(const target of roleTargets) assignmentEventDecoded[target.role]=decodeContractLogs(
    interfaces[target.role]??new Interface([]),assignmentEventScans[target.role]?.logs??[],target.role
  );
  // prestateTracer returns exact pre-transaction values only for slots touched
  // by that transaction. Missing slots are NOT treated as zero.
  const creditTxHashes=[...new Set(escrowCreditsDetailed.map((x:any)=>String(x.transaction_hash).toLowerCase()))];
  const exactPrestateTraces:any[]=[];
  for(const txHash of creditTxHashes) {
    try {
      const trace=await rpc("debug_traceTransaction",[txHash,{tracer:"prestateTracer",tracerConfig:{diffMode:false}}]);
      exactPrestateTraces.push({transaction_hash:txHash,status:"EXACT_PRE_TRANSACTION_PRESTATE_RETURNED",pre:trace?.pre??trace,trace_error:null});
    } catch(e) {
      exactPrestateTraces.push({transaction_hash:txHash,status:"EXACT_PRE_TRANSACTION_PRESTATE_UNAVAILABLE",pre:null,trace_error:String(e)});
    }
  }
  const storageLayoutProofs=escrowCreditsDetailed.map((credit:any)=>{
    const trace=exactPrestateTraces.find((x:any)=>x.transaction_hash===String(credit.transaction_hash).toLowerCase());
    const pre=trace?.pre??{};
    const candidates:string[]=[...new Set<string>(escrowCreditsDetailed.map((x:any)=>String(x.beneficiary??"").toLowerCase()).filter((x:string)=>isAddress(x)))];
    const contractProofs=abiResults.map((meta:any)=>{
      const layout=meta.storage_layout,contractState=pre?.[String(meta.address).toLowerCase()]??null;
      const storage=contractState?.storage??{},entries=Array.isArray(layout?.storage)?layout.storage:[],types=layout?.types??{};
      const relevant=entries.filter((entry:any)=>/(fee|recipient|beneficiar|collector|treasury|protocol|platform)/i.test(String(entry.label??"")));
      const slots:any[]=[];
      for(const entry of relevant) {
        const slotWord="0x"+BigInt(String(entry.slot)).toString(16).padStart(64,"0");
        const type=types[entry.type]??{},typeLabel=String(type.label??"");
        const directValue=storage[slotWord]??storage[slotWord.toLowerCase()]??null;
        if(type.encoding==="inplace"&&/address/.test(typeLabel)) {
          slots.push({field:entry.label,slot:slotWord,encoding:"DIRECT_ADDRESS",pre_transaction_value:directValue,
            decoded_address:directValue?"0x"+String(directValue).replace(/^0x/,"").slice(-40).toLowerCase():null,
            value_status:directValue?"EXACT_PRE_TRANSACTION_SLOT_OBSERVED":"SLOT_NOT_TOUCHED_BY_TRANSACTION"});
        } else if(type.encoding==="mapping"&&/address/.test(String(types[type.key]?.label??""))&&/address/.test(String(types[type.value]?.label??""))) {
          for(const candidate of candidates) {
            const keyWord="0x"+candidate.slice(2).toLowerCase().padStart(64,"0");
            const mapSlot=keccak256("0x"+keyWord.slice(2)+slotWord.slice(2)).toLowerCase();
            const mapValue=storage[mapSlot]??null;
            slots.push({field:entry.label,mapping_key:candidate,slot:mapSlot,encoding:"MAPPING_ADDRESS_TO_ADDRESS",
              pre_transaction_value:mapValue,decoded_address:mapValue?"0x"+String(mapValue).replace(/^0x/,"").slice(-40).toLowerCase():null,
              value_status:mapValue?"EXACT_PRE_TRANSACTION_SLOT_OBSERVED":"MAPPING_SLOT_NOT_TOUCHED_BY_TRANSACTION"});
          }
        } else {
          slots.push({field:entry.label,slot:slotWord,encoding:type.encoding??"UNKNOWN",type:typeLabel,
            pre_transaction_value:directValue,value_status:directValue?"EXACT_PRE_TRANSACTION_SLOT_OBSERVED":"LAYOUT_TYPE_UNSUPPORTED_OR_SLOT_NOT_TOUCHED"});
        }
      }
      return {contract_role:meta.role,contract_address:String(meta.address).toLowerCase(),
        verified_contract_source:meta.verified===true,storage_layout_status:meta.storage_layout_status??"VERIFIED_LAYOUT_NOT_EXPOSED",
        storage_layout_entries:entries.length,relevant_layout_fields:relevant.map((x:any)=>({label:x.label,slot:x.slot,type:x.type})),
        contract_present_in_prestate:!!contractState,storage_slots:slots,
        status:meta.verified!==true?"CONTRACT_SOURCE_NOT_VERIFIED":!layout||!Array.isArray(layout.storage)||!layout.types
          ?"VERIFIED_STORAGE_LAYOUT_UNAVAILABLE":!contractState?"CONTRACT_NOT_TOUCHED_IN_TARGET_TRANSACTION"
          :slots.some((x:any)=>x.value_status==="EXACT_PRE_TRANSACTION_SLOT_OBSERVED")?"EXACT_PRE_TRANSACTION_STORAGE_SLOTS_OBSERVED":"NO_RELEVANT_LAYOUT_SLOT_IN_TRANSACTION_PRESTATE"};
    });
    const beneficiary=String(credit.beneficiary??"").toLowerCase();
    const matches=contractProofs.flatMap((x:any)=>x.storage_slots??[]).filter((x:any)=>x.decoded_address===beneficiary);
    return {credit_transaction_hash:credit.transaction_hash,credit_block:credit.block_number,
      credit_transaction_index:credit.transaction_index,credit_log_index:credit.log_index,beneficiary,
      trace_status:trace?.status??"EXACT_PRE_TRANSACTION_PRESTATE_UNAVAILABLE",
      beneficiary_storage_slot_match_count:matches.length,beneficiary_storage_slot_matches:matches,
      contract_storage_proofs:contractProofs,
      status:trace?.status!=="EXACT_PRE_TRANSACTION_PRESTATE_RETURNED"?"EXACT_PRE_TRANSACTION_TRACE_UNAVAILABLE"
        :contractProofs.every((x:any)=>x.storage_layout_status==="VERIFIED_LAYOUT_NOT_EXPOSED")?"VERIFIED_STORAGE_LAYOUTS_UNAVAILABLE"
        :matches.length?"BENEFICIARY_VALUE_OBSERVED_IN_EXACT_PRE_TRANSACTION_STORAGE_NOT_ROLE_PROVEN"
        :"NO_EXACT_PRE_TRANSACTION_BENEFICIARY_STORAGE_MATCH",
      authorization_verified:false,pnl_eligible:false};
  });
  const historicalReplayEvidenceV48=await historicalTransactionReplayV48(escrowCreditsDetailed);
  const assignmentEventCandidates:any[]=[];
  for(const target of roleTargets) {
    for(const event of assignmentEventDecoded[target.role]??[]) {
      if(!/(fee|recipient|beneficiar|collector|treasury|config|setting|role)/i.test(event.event_name??"")) continue;
      for(const [field,value] of Object.entries(event.fields??{})) {
        if(!/(fee.*(recipient|beneficiar|receiver)|recipient|beneficiar|collector|treasury)/i.test(field)) continue;
        if(!isAddress(value)) continue;
        assignmentEventCandidates.push({
          contract_role:target.role,contract_address:target.address.toLowerCase(),
          event_name:event.event_name,field_name:field,assigned_address:String(value).toLowerCase(),
          transaction_hash:String(event.transaction_hash??"").toLowerCase(),
          block_number:String(event.block_number),transaction_index:event.transaction_index===null?null:String(event.transaction_index),
          log_index:String(event.log_index),source:"DECODED_VERIFIED_ABI_EVENT"
        });
      }
    }
  }
  assignmentEventCandidates.sort((a:any,b:any)=>{
    const ab=BigInt(a.block_number),bb=BigInt(b.block_number);
    if(ab!==bb) return ab<bb?-1:1;
    const al=BigInt(a.log_index),bl=BigInt(b.log_index);
    return al<bl?-1:al>bl?1:0;
  });
  const assignmentEventScanComplete=roleTargets.every((t:any)=>assignmentEventScans[t.role]?.history_complete===true);
  const feeBeneficiaryAssignmentReconstruction=escrowCreditsDetailed.map((credit:any)=>{
    const creditBlock=BigInt(String(credit.block_number)),creditLog=BigInt(String(credit.log_index));
    const prior=assignmentEventCandidates.filter((x:any)=>{
      const b=BigInt(x.block_number),l=BigInt(x.log_index);
      return b<creditBlock||(b===creditBlock&&l<creditLog);
    });
    const latestBySlot=new Map<string,any>();
    for(const event of prior) latestBySlot.set(event.contract_address+":"+event.field_name,event);
    const reconstructedSlots=[...latestBySlot.values()];
    const beneficiary=String(credit.beneficiary??"").toLowerCase();
    const matchingAssignments=reconstructedSlots.filter((x:any)=>x.assigned_address===beneficiary);
    const sameReceiptPrecedingAssignments=prior.filter((x:any)=>
      x.transaction_hash===String(credit.transaction_hash??"").toLowerCase()&&
      BigInt(x.block_number)===creditBlock&&BigInt(x.log_index)<creditLog
    );
    const exactIncoming=(credit.escrow_incoming_transfer_matches??[]).filter((x:any)=>
      String(x.transaction_hash??"").toLowerCase()===String(credit.transaction_hash??"").toLowerCase()&&
      BigInt(String(x.block_number))===creditBlock&&
      String(x.to??"").toLowerCase()===PONS_FEE_ESCROW.toLowerCase()&&
      String(x.token??"").toLowerCase()===String(credit.token_address??"").toLowerCase()&&
      String(x.amount_raw)===String(credit.amount_raw)&&BigInt(String(x.log_index))<creditLog
    );
    return {
      credit_transaction_hash:credit.transaction_hash,credit_block:credit.block_number,
      credit_transaction_index:credit.transaction_index,credit_log_index:credit.log_index,
      beneficiary,token_address:credit.token_address,amount_raw:credit.amount_raw,
      assignment_scan_complete:assignmentEventScanComplete,
      baseline_state_before_trade_block_reconstructed:false,
      assignment_events_before_credit:prior.length,
      latest_observed_configuration_slots:reconstructedSlots,
      beneficiary_matches_latest_observed_assignment:matchingAssignments.length>0,
      matching_latest_assignment_events:matchingAssignments,
      same_receipt_preceding_assignment_events:sameReceiptPrecedingAssignments,
      exact_preceding_fee_escrow_incoming_transfer_count:exactIncoming.length,
      exact_preceding_fee_escrow_incoming_transfer:exactIncoming.length===1?exactIncoming[0]:null,
      transaction_ordering:"BLOCK_NUMBER_THEN_GLOBAL_RECEIPT_LOG_INDEX",
      status:!assignmentEventScanComplete?"ASSIGNMENT_EVENT_SCAN_INCOMPLETE"
        :!matchingAssignments.length?"NO_PRECEDING_MATCHING_AUTHORIZATION_EVENT"
        :exactIncoming.length!==1?"ASSIGNMENT_CANDIDATE_MATCH_BUT_TRANSFER_LINK_INCOMPLETE"
        :"EVENT_TIMELINE_AND_TRANSFER_MATCHED_AUTHORIZATION_NOT_PROVEN",
      authorization_verified:false,pnl_eligible:false,
      limitations:[
        "Decoded events do not prove every configuration write emitted an event.",
        "Configuration state before the scan start block is not reconstructed.",
        "An address in an event does not establish its fee-recipient role without verified semantic mapping.",
        "Proxy, registry, delegatecall, and raw storage changes require separate historical proof."
      ]
    };
  });
  const feeBeneficiaryAssignmentReconciliation={
    status:feeBeneficiaryAssignmentReconstruction.length>0&&feeBeneficiaryAssignmentReconstruction.every((x:any)=>x.status==="EVENT_TIMELINE_AND_TRANSFER_MATCHED_AUTHORIZATION_NOT_PROVEN")
      ?"EVENT_TIMELINE_RECONSTRUCTED_AUTHORIZATION_UNPROVEN"
      :feeBeneficiaryAssignmentReconstruction.length===0?"NO_FEE_ESCROW_CREDITS_TO_RECONCILE"
      :"HISTORICAL_ASSIGNMENT_OR_TRANSFER_EVIDENCE_INCOMPLETE",
    assignment_event_scan_complete:assignmentEventScanComplete,
    assignment_event_scan_progress:roleTargets.map((t:any)=>({
      role:t.role,scan_key:assignmentEventScans[t.role]?.scan_key??null,
      status:assignmentEventScans[t.role]?.status??"UNAVAILABLE",
      history_complete:assignmentEventScans[t.role]?.history_complete===true,
      from_block:assignmentEventScans[t.role]?.from_block??null,
      to_block:assignmentEventScans[t.role]?.to_block??null,
      last_completed_block:assignmentEventScans[t.role]?.last_completed_block??null,
      next_block:assignmentEventScans[t.role]?.next_block??null,
      error:assignmentEventScans[t.role]?.error??null
    })),
    assignment_event_candidate_count:assignmentEventCandidates.length,
    credit_count:feeBeneficiaryAssignmentReconstruction.length,
    credits:feeBeneficiaryAssignmentReconstruction,
    authorization_verified:false,pnl_eligible:false
  };

  const distributionLinks=curveDistributions.map((d:any)=>{
    const credits=escrowCreditsDetailed.filter((c:any)=>c.transaction_hash.toLowerCase()===d.transaction_hash.toLowerCase()&&c.token_address===quoteAsset?.toLowerCase());
    const rescued=d.event_name==="FeesRescued";
    const outgoing=uniqueTransfers.filter((t:any)=>t.transaction_hash.toLowerCase()===d.transaction_hash.toLowerCase()&&t.from===curve.toLowerCase()&&t.token===quoteAsset?.toLowerCase());
    return {...d,distribution_type:rescued?"DIRECT_RESCUE":"FEE_SWEEP",matching_quote_asset_escrow_credits:credits,matching_direct_curve_transfers:outgoing,distribution_to_escrow_transfer_correlation:!rescued&&credits.length>0&&credits.every((c:any)=>c.escrow_credit_transfer_verified),direct_rescue_transfer_candidates:rescued?outgoing:[]};
  });
  const lockLinks=vaultLocks.map((e:any)=>{
    const token=pickField(e.fields,/(token|asset)/i)?.value?.toLowerCase?.()??null, amount=pickField(e.fields,/(amount|quantity|locked)/i)?.value??null;
    const sender=pickField(e.fields,/(locker|sender|caller|from)/i)?.value?.toLowerCase?.()??null;
    const incoming=uniqueTransfers.filter((t:any)=>t.transaction_hash.toLowerCase()===e.transaction_hash.toLowerCase()&&t.to===PONS_BUYBACK_VAULT&&t.token===token&&t.amount_raw===amount&&(!sender||t.from===sender));
    return {...e,token_address:token,amount_raw:amount,locker_address:sender,vault_incoming_transfer_matches:incoming,vault_lock_transfer_correlation:incoming.length===1};
  });
  const releaseLinks=vaultReleases.map((e:any)=>{
    const token=pickField(e.fields,/(token|asset)/i)?.value?.toLowerCase?.()??null;
    const amountFields=Object.entries(e.fields).filter(([k,v]:any)=>/(amount|creator|protocol)/i.test(k)&&/^\d+$/.test(String(v)));
    const credits=escrowCreditsDetailed.filter((c:any)=>c.transaction_hash.toLowerCase()===e.transaction_hash.toLowerCase()&&c.token_address===token);
    const transfersOut=uniqueTransfers.filter((t:any)=>t.transaction_hash.toLowerCase()===e.transaction_hash.toLowerCase()&&t.from===PONS_BUYBACK_VAULT&&t.to===PONS_FEE_ESCROW&&t.token===token);
    const splitFields=amountFields.filter(([k]:any)=>/creator|protocol/i.test(k)), expected=splitFields.length?splitFields:amountFields.filter(([k]:any)=>/amount|released/i.test(k));
    const expectedTotal=expected.reduce((n:bigint,[,v]:any)=>n+( /^\d+$/.test(String(v)) ? BigInt(String(v)) : 0n ),0n), transferTotal=transfersOut.reduce((n:bigint,t:any)=>n+BigInt(t.amount_raw),0n), creditTotal=credits.reduce((n:bigint,c:any)=>n+BigInt(c.amount_raw??"0"),0n);
    const amountTotalsMatch=expectedTotal>0n&&transferTotal===expectedTotal&&creditTotal===expectedTotal;
    return {...e,token_address:token,amount_fields:Object.fromEntries(amountFields),matching_escrow_credits:credits,vault_to_escrow_transfers:transfersOut,amount_totals_match:amountTotalsMatch,release_transfer_correlation:amountTotalsMatch&&credits.length>0&&credits.every((c:any)=>c.escrow_credit_transfer_verified)};
  });
  const factoryAssignments=decoded.factory.filter((e:any)=>/CreatorFeeRecipient|TokenLaunched/.test(e.event_name));
  const factoryHistoryComplete=scans.factory?.history_complete===true&&args.launchBlock!==null;
  const traceComplete=roleTargets.every(t=>scans[t.role]?.history_complete===true)&&transferScanResults.every(x=>x.history_complete===true);
  const matchedCredits=escrowCreditsDetailed.filter((x:any)=>x.escrow_credit_transfer_verified), matchedReceipts=escrowCreditsDetailed.filter((x:any)=>x.beneficiary_receipt_exact_match);
  const verifiedUsdCredits=matchedCredits.filter((x:any)=>x.token_address===quoteAsset?.toLowerCase()), verifiedUsdReceipts=matchedReceipts.filter((x:any)=>x.token_address===quoteAsset?.toLowerCase());
  const pendingReasons:string[]=[];
  if(!traceComplete) pendingReasons.push("ONE_OR_MORE_HISTORICAL_LOG_SCANS_INCOMPLETE_OR_ONLY_WINDOW_COMPLETE");
  if(!curveDistributions.length) pendingReasons.push("NO_POST_TRADE_FEES_SWEPT_OR_RESCUED_EVENT_FOUND");
  if(!escrowCreditsDetailed.some((x:any)=>x.token_address===quoteAsset?.toLowerCase())) pendingReasons.push("NO_MATCHING_USDG_FEE_ESCROW_CREDIT_FOUND");
  if(escrowCreditsDetailed.some((x:any)=>!x.escrow_credit_transfer_verified)) pendingReasons.push("ONE_OR_MORE_ESCROW_CREDITS_LACK_MATCHING_TOKEN_TRANSFER");
  if(!matchedReceipts.length) pendingReasons.push("NO_EXACT_BENEFICIARY_RECEIPT_TRANSFER_MATCH_FOUND");
  if(!factoryHistoryComplete) pendingReasons.push("HISTORICAL_FACTORY_RECIPIENT_LOG_SCAN_NOT_COMPLETE");
  pendingReasons.push("HISTORICAL_RECIPIENT_ROLE_NOT_SEMANTICALLY_VERIFIED");
  return {
    status:pendingReasons.length===0?"SETTLEMENT_TRACE_MATCHED_ROLE_AND_PNL_GATES_STILL_REQUIRED":(traceComplete?"SETTLEMENT_TRACE_PARTIAL":"HISTORICAL_TRACE_INCOMPLETE"),
    trade_tx_hash:tradeTxHash,trade_block:tradeBlock.toString(),
    latest_chain_block:latestBlock.toString(),latest_scanned_block:null,
    latest_scanned_block_semantics:"DEPRECATED_AMBIGUOUS_FIELD; USE_PER_TARGET_SCAN_CHECKPOINTS",
    scan_window_blocks:scanWindowSize.toString(),scan_window_start:null,checkpoint_mode:"CANONICAL_PER_TARGET_DURABLE",checkpoint_alias_policy:"DEFAULT_SUFFIX_MERGED_INTO_CANONICAL_KEY; NONDEFAULT_FILTER_SUFFIX_RETAINED; LEGACY_ROWS_PRESERVED",
    quote_asset_address:quoteAsset??null,token_address:tokenAddress??null,event_token_identity:eventTokenIdentity,
    scan_checkpoint_summary:{
      contract_scans:Object.fromEntries(roleTargets.map(t=>[t.role,{scan_key:scans[t.role]?.scan_key??null,checkpoint_last_completed_block:scans[t.role]?.last_completed_block??null,checkpoint_next_block:scans[t.role]?.next_block??null,window_from_block:scans[t.role]?.from_block??null,window_to_block:scans[t.role]?.to_block??null,history_complete:scans[t.role]?.history_complete??false,window_complete:scans[t.role]?.window_complete??false,status:scans[t.role]?.status??(scans[t.role]?.error?"ERROR":"UNKNOWN")}])),
      transfer_scans:transferScanResults.map(x=>({token:x.token,direction:x.direction,scan_key:x.scan_key??null,checkpoint_last_completed_block:x.last_completed_block??null,checkpoint_next_block:x.next_block??null,window_from_block:x.from_block??null,window_to_block:x.to_block??null,history_complete:x.history_complete??false,window_complete:x.window_complete??false,status:x.status??(x.error?"ERROR":"UNKNOWN")}))
    },
    scan_summary:Object.fromEntries(roleTargets.map(t=>[t.role,{complete:scans[t.role]?.history_complete??false,history_complete:scans[t.role]?.history_complete??false,window_complete:scans[t.role]?.window_complete??false,checkpoint_advanced:scans[t.role]?.checkpoint_advanced??false,scan_key:scans[t.role]?.scan_key??null,status:scans[t.role]?.status??(scans[t.role]?.error?"ERROR":"UNKNOWN"),error:scans[t.role]?.error??null,requests:scans[t.role]?.requests??0,retries:scans[t.role]?.retries??0,rate_limit_retries:scans[t.role]?.rate_limit_retries??0,last_completed_block:scans[t.role]?.last_completed_block??null,next_block:scans[t.role]?.next_block??null,windows_completed:scans[t.role]?.windows_completed??0,from_block:scans[t.role]?.from_block??null,to_block:scans[t.role]?.to_block??null,logs:scans[t.role]?.logs?.length??0}])),
    transfer_scan_summary:transferScanResults.map(x=>({token:x.token,complete:x.history_complete??false,history_complete:x.history_complete??false,window_complete:x.window_complete??false,checkpoint_advanced:x.checkpoint_advanced??false,scan_key:x.scan_key??null,status:x.status??(x.error?"ERROR":"UNKNOWN"),error:x.error,retries:x.retries??0,rate_limit_retries:x.rate_limit_retries??0,last_completed_block:x.last_completed_block??null,next_block:x.next_block??null,windows_completed:x.windows_completed??0,from_block:x.from_block??null,to_block:x.to_block??null,logs:x.logs.length})),
    curve_fee_distribution_events:curveDistributions,fee_escrow_credit_events:escrowCreditsDetailed,
    beneficiary_receipt_transfers:matchedReceipts,
    usd_quote_asset_beneficiary_receipt_transfers:verifiedUsdReceipts,
    buyback_vault_lock_events:lockLinks,buyback_vault_release_events:releaseLinks,
    distribution_links:distributionLinks,historical_factory_recipient_events:factoryAssignments,historical_factory_log_scan_complete:factoryHistoryComplete,historical_factory_recipient_history_complete:false,
    semantic_historical_policy_status:semanticEvidence?.historical_policy_reconstruction?.status??"UNAVAILABLE",pending_reasons:pendingReasons,
    exact_receipt_and_fee_escrow_source_evidence:exactReceiptEvidence,
    fee_beneficiary_assignment_reconciliation:feeBeneficiaryAssignmentReconciliation,
    exact_pre_transaction_storage_verification:{
      status:storageLayoutProofs.length&&storageLayoutProofs.every((x:any)=>x.status==="BENEFICIARY_VALUE_OBSERVED_IN_EXACT_PRE_TRANSACTION_STORAGE_NOT_ROLE_PROVEN")
        ?"EXACT_STORAGE_VALUE_OBSERVED_ROLE_UNPROVEN"
        :storageLayoutProofs.some((x:any)=>x.status==="VERIFIED_STORAGE_LAYOUTS_UNAVAILABLE")?"VERIFIED_STORAGE_LAYOUTS_UNAVAILABLE"
        :"EXACT_PRE_TRANSACTION_STORAGE_EVIDENCE_INCOMPLETE",
      credits:storageLayoutProofs,
      historical_transaction_replay_v48:historicalReplayEvidenceV48,
      authorization_verified:false,pnl_eligible:false
    },
    escrow_credit_reconciliation:{status:escrowCreditsDetailed.length===0?"NO_ESCROW_CREDIT_EVENTS":escrowCreditsDetailed.every((x:any)=>x.escrow_credit_transfer_verified)?"ALL_CREDITS_EXACTLY_MATCHED":"ONE_OR_MORE_CREDITS_UNVERIFIED",persistence:feeCreditPersistence,credits:escrowCreditsDetailed.map((x:any)=>({transaction_hash:x.transaction_hash,block_number:x.block_number,transaction_index:x.transaction_index,event_log_index:x.log_index,event_name:x.event_name,token_address:x.token_address,beneficiary:x.beneficiary,amount_raw:x.amount_raw,expected_sender:x.expected_sender,event_field_selection:x.event_field_selection,event_argument_metadata:x.event_argument_metadata,unmapped_address_arguments:x.unmapped_address_arguments,unmapped_uint_arguments:x.unmapped_uint_arguments,match_status:x.match_status,exact_receipt_transfer_matched:x.exact_receipt_transfer_matched??false,escrow_credit_transfer_verified:x.escrow_credit_transfer_verified,transfer_candidates:x.escrow_incoming_transfer_candidates.map((t:any)=>({transaction_hash:t.transaction_hash,block_number:t.block_number,transaction_index:t.transaction_index,log_index:t.log_index,token_contract:t.token,from:t.from,sender_role:t.from===curve.toLowerCase()?"PONS_CURVE":t.from===PONS_BUYBACK_VAULT?"PONS_BUYBACK_VAULT":t.from===PONS_HOOK.toLowerCase()?"PONS_HOOK":"OTHER",to:t.to,amount_raw:t.amount_raw}))}))},
    evidence_counts:{fee_distribution_events:curveDistributions.length,escrow_credit_events:escrowCredits.length,escrow_credit_transfers_verified:matchedCredits.length,usd_quote_asset_escrow_credit_transfers_verified:verifiedUsdCredits.length,beneficiary_exact_receipt_transfers:matchedReceipts.length,usd_quote_asset_beneficiary_receipt_transfers:verifiedUsdReceipts.length,buyback_locks:lockLinks.length,buyback_releases:releaseLinks.length},
    pnl_eligible:false,profitability_eligible:false,read_only:true,funds_moved:false
  };
}



async function feeEscrowWithdrawalReconciliation(tradeTxHash:string, blockscoutBase:string, blockscoutHeaders:Record<string,string>, persistReport=true) {
  const credits=await loadFeeCreditEvents(tradeTxHash);
  if(!Array.isArray(credits)||credits.length!==6) return {
    ok:false,status:"INPUT_CREDIT_DATASET_NOT_SIX_RECORDS",credit_count:Array.isArray(credits)?credits.length:0,
    expected_credit_count:6,read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false
  };
  const normalized=credits.map((c:any)=>({
    trade_tx_hash:c.trade_tx_hash,event_tx_hash:c.event_tx_hash,
    block_number:String(c.block_number),transaction_index:c.transaction_index===null?null:String(c.transaction_index),
    log_index:String(c.log_index),token_address:String(c.token_address??"").toLowerCase(),
    beneficiary_address:String(c.beneficiary_address??"").toLowerCase(),
    amount_raw:String(c.amount_raw??"0"),inbound_transfer:c.matched_transfer??null,
    inbound_status:c.transfer_match_status??"UNVERIFIED"
  }));
  const validationFailures=normalized.map((c:any,index:number)=>{
    const invalid_fields:string[]=[];
    if(!isHash(c.event_tx_hash)) invalid_fields.push("event_tx_hash");
    if(!isAddress(c.token_address)) invalid_fields.push("token_address");
    if(!isAddress(c.beneficiary_address)) invalid_fields.push("beneficiary_address");
    if(!/^\d+$/.test(c.amount_raw)) invalid_fields.push("amount_raw");
    return {credit_index:index,invalid_fields};
  }).filter((x:any)=>x.invalid_fields.length>0);
  if(validationFailures.length) {
    return {ok:false,status:"CREDIT_RECORD_FIELDS_INVALID_OR_AMBIGUOUS",credit_count:normalized.length,validation_failure_fields:validationFailures,credits:normalized,read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false};
  }
  const sourceResponse=await fetch(blockscoutBase+"/smart-contracts/"+PONS_FEE_ESCROW,{headers:blockscoutHeaders,signal:AbortSignal.timeout(20000)});
  const sourceMeta=await sourceResponse.json();
  const sourceVerified=sourceResponse.ok&&sourceMeta?.is_verified===true&&Array.isArray(sourceMeta?.abi)&&sourceMeta.abi.length>0;
  if(!sourceVerified) return {ok:false,status:"VERIFIED_FEE_ESCROW_ABI_UNAVAILABLE",source:{http_status:sourceResponse.status,is_verified:sourceMeta?.is_verified===true,abi_available:Array.isArray(sourceMeta?.abi)&&sourceMeta.abi.length>0},credits:normalized,read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false};
  const iface=new Interface(sourceMeta.abi);
  const claimFunctions=(iface.fragments as any[]).filter((f:any)=>f.type==="function"&&f.name==="claimToken").map((f:any)=>({signature:f.format("sighash"),inputs:f.inputs.map((i:any)=>({name:i.name,type:i.type})),outputs:f.outputs.map((i:any)=>({name:i.name,type:i.type}))}));
  const balanceFragment:any=(iface.fragments as any[]).find((f:any)=>f.type==="function"&&f.name==="balanceOfToken")??null;
  const creditTopics=eventTopics(iface,/^CreditedToken$/);
  const withdrawalTopics=eventTopics(iface,/^(ClaimedToken|WithdrawnToken|TokenWithdrawn|Withdrawal|Withdraw|Claimed)$/);
  const rawSource=sourceMeta?.source_code??sourceMeta?.sourceCode??sourceMeta?.source??null;
  const sourceFiles:any[]=[];
  if(typeof rawSource==="string") sourceFiles.push({name:sourceMeta?.file_path??"verified_source.sol",content:rawSource});
  else if(rawSource&&typeof rawSource==="object") for(const [name,value] of Object.entries(rawSource)) {
    if(typeof value==="string") sourceFiles.push({name,content:value});
    else if((value as any)?.content&&typeof (value as any).content==="string") sourceFiles.push({name,content:(value as any).content});
  }
  if(Array.isArray(sourceMeta?.additional_sources)) for(const item of sourceMeta.additional_sources) if(typeof item?.file_path==="string"&&typeof item?.source_code==="string") sourceFiles.push({name:item.file_path,content:item.source_code});
  const sourceTerms=[/function\s+claimToken\b/i,/event\s+ClaimedToken\b/i,/function\s+balanceOfToken\b/i,/safeTransfer\s*\(/i,/\.transfer\s*\(/i,/emit\s+ClaimedToken\b/i];
  const sourceBodyEvidence=sourceFiles.map(file=>{
    const snippets:any[]=[];
    for(const pattern of sourceTerms) {
      const match=pattern.exec(file.content);
      if(match) snippets.push({matched_term:match[0],source_offset:match.index,snippet:file.content.slice(Math.max(0,match.index-700),Math.min(file.content.length,match.index+2200))});
    }
    return {file_name:file.name,source_length:file.content.length,snippets};
  }).filter(x=>x.snippets.length);
  const sourceInspection={
    verified_source:true,contract_address:PONS_FEE_ESCROW,source_host:blockscoutBase,
    source_url:sourceMeta?.file_path??null,compiler_version:sourceMeta?.compiler_version??null,
    source_body_available:sourceFiles.length>0,source_body_files_inspected:sourceFiles.length,source_body_evidence:sourceBodyEvidence,
    withdrawal_functions:claimFunctions,
    balance_function:balanceFragment?{signature:balanceFragment.format("sighash"),inputs:balanceFragment.inputs.map((i:any)=>({name:i.name,type:i.type})),outputs:balanceFragment.outputs.map((i:any)=>({name:i.name,type:i.type}))}:null,
    withdrawal_event_topics:withdrawalTopics,credit_event_topics:creditTopics,
    source_semantics_status:sourceBodyEvidence.length>0?"VERIFIED_SOURCE_BODY_SNIPPETS_RETURNED_FOR_MANUAL_SEMANTIC_REVIEW":"VERIFIED_ABI_ONLY_SOURCE_BODY_NOT_EXPOSED_BY_BLOCKSCOUT_RESPONSE"
  };
  if(!withdrawalTopics.length||!creditTopics.length||!balanceFragment||!claimFunctions.length) return {
    ok:false,status:"REQUIRED_FEE_ESCROW_ABI_ENTRIES_MISSING",source_inspection:sourceInspection,credits:normalized,
    read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false
  };
  const minBlock=normalized.reduce((m:any,c:any)=>BigInt(c.block_number)<m?BigInt(c.block_number):m,BigInt(normalized[0].block_number));
  const latestRaw=await rpc("eth_blockNumber",[]);
  const latest=BigInt(latestRaw);
  const [withdrawScan,creditScan]=await Promise.all([
    scanRpcLogs(PONS_FEE_ESCROW,minBlock,latest,[withdrawalTopics]),
    scanRpcLogs(PONS_FEE_ESCROW,minBlock,latest,[creditTopics])
  ]);
  const decodeRelevant=(logs:any[],role:string,names:RegExp)=>decodeContractLogs(iface,logs,role).filter((e:any)=>names.test(e.event_name));
  const withdrawalEvents=decodeRelevant(withdrawScan.logs,"fee_escrow_withdrawal",/^(ClaimedToken|WithdrawnToken|TokenWithdrawn|Withdrawal|Withdraw|Claimed)$/);
  const allCreditEvents=decodeRelevant(creditScan.logs,"fee_escrow_credit",/^CreditedToken$/);
  const combos=new Set(normalized.map((c:any)=>c.beneficiary_address+":"+c.token_address));
  const fieldValue=(fields:any,pattern:RegExp)=> {
    const xs=Object.entries(fields??{}).filter(([k,v]:any)=>pattern.test(k)&&typeof v==="string");
    return xs.length===1?String(xs[0][1]):null;
  };
  const fieldValueExact=(fields:any,aliases:string[])=> {
    const accepted=new Set(aliases.map(x=>x.toLowerCase().replace(/[^a-z0-9]/g,"")));
    const xs=Object.entries(fields??{}).filter(([k,v]:any)=>accepted.has(String(k).toLowerCase().replace(/[^a-z0-9]/g,""))&&typeof v==="string");
    return xs.length===1?String(xs[0][1]):null;
  };
  const parseCredit=(e:any)=>{
    const beneficiary=fieldValue(e.fields,/(beneficiary|recipient|account|owner)/i);
    const token=fieldValue(e.fields,/(token|asset|currency)/i);
    const amount=fieldValue(e.fields,/(amount|value|quantity|credited)/i);
    if(!isAddress(beneficiary)||!isAddress(token)||!/^\d+$/.test(String(amount))) return null;
    return {transaction_hash:e.transaction_hash,block_number:e.block_number,transaction_index:e.transaction_index,log_index:e.log_index,beneficiary_address:beneficiary.toLowerCase(),token_address:token.toLowerCase(),amount_raw:String(amount),event_name:e.event_name,source:"HISTORICAL_CREDITEDTOKEN_EVENT"};
  };
  const historicalCredits:any[]=allCreditEvents.map(parseCredit).filter((x:any)=>x!==null&&x!==undefined).filter((x:any)=>combos.has(x.beneficiary_address+":"+x.token_address));
  const creditsById=new Map<string,any>();
  for(const c of normalized) creditsById.set(c.event_tx_hash.toLowerCase()+":"+c.log_index,{...c,source:"ORIGINAL_PERSISTED_CREDIT_RECORD"});
  for(const c of historicalCredits) {
    const key=c.transaction_hash.toLowerCase()+":"+c.log_index;
    if(!creditsById.has(key)) creditsById.set(key,{...c,trade_tx_hash:tradeTxHash,inbound_transfer:null,inbound_status:"NOT_YET_RECEIPT_VERIFIED"});
  }
  const timelineCredits=[...creditsById.values()].sort((a:any,b:any)=>BigInt(a.block_number)!==BigInt(b.block_number)?(BigInt(a.block_number)<BigInt(b.block_number)?-1:1):BigInt(a.log_index)<BigInt(b.log_index)?-1:1);
  const receiptCache=new Map<string,any>();
  const candidateEvents=withdrawalEvents.map((e:any)=>{
    const beneficiary=fieldValueExact(e.fields,["beneficiary","beneficiaryAddress","recipient","recipientAddress","account","accountAddress","owner","ownerAddress","to","toAddress","receiver","receiverAddress","claimant","claimantAddress","user","userAddress"]);
    const token=fieldValueExact(e.fields,["token","tokenAddress","asset","assetAddress","currency","currencyAddress"]);
    const amount=fieldValueExact(e.fields,["amount","amountRaw","value","quantity","withdrawn","withdrawnAmount","claimed","claimedAmount"]);
    return {...e,beneficiary_address:isAddress(beneficiary)?beneficiary.toLowerCase():null,token_address:isAddress(token)?token.toLowerCase():null,amount_raw:/^\d+$/.test(String(amount))?String(amount):null};
  }).filter((e:any)=>e.beneficiary_address&&e.token_address&&e.amount_raw&&combos.has(e.beneficiary_address+":"+e.token_address));
  const verifiedWithdrawals:any[]=[];
  const receiptFailures:any[]=[];
  for(const e of candidateEvents) {
    const tx=String(e.transaction_hash).toLowerCase();
    let receipt=receiptCache.get(tx);
    if(!receipt) {
      try { receipt=await rpc("eth_getTransactionReceipt",[tx]); receiptCache.set(tx,receipt); }
      catch(err) { receiptCache.set(tx,{__error:String(err)}); receipt=receiptCache.get(tx); }
    }
    if(!receipt||receipt.__error||String(receipt.status).toLowerCase()==="0x0") {
      receiptFailures.push({transaction_hash:tx,event_log_index:e.log_index,error:receipt?.__error??(!receipt?"TRANSACTION_RECEIPT_NULL":"TRANSACTION_REVERTED")});
      continue;
    }
    const transfers=(receipt.logs??[]).flatMap((l:any)=>{
      try {
        if(String(l.topics?.[0]).toLowerCase()!==TRANSFER_TOPIC.toLowerCase()||(l.topics??[]).length<3) return [];
        return [{token_address:String(l.address).toLowerCase(),from:"0x"+String(l.topics[1]).slice(-40).toLowerCase(),to:"0x"+String(l.topics[2]).slice(-40).toLowerCase(),amount_raw:BigInt(l.data).toString(),transaction_hash:tx,block_number:BigInt(l.blockNumber).toString(),transaction_index:BigInt(l.transactionIndex).toString(),log_index:BigInt(l.logIndex).toString()}];
      } catch { return []; }
    });
    const exact=transfers.filter((t:any)=>t.token_address===e.token_address&&t.from===PONS_FEE_ESCROW.toLowerCase()&&t.to===e.beneficiary_address&&t.amount_raw===e.amount_raw);
    const otherOut=transfers.filter((t:any)=>t.token_address===e.token_address&&t.from===PONS_FEE_ESCROW.toLowerCase());
    verifiedWithdrawals.push({...e,receipt_status:receipt.status,receipt_block_number:BigInt(receipt.blockNumber).toString(),
      receipt_transaction_index:BigInt(receipt.transactionIndex).toString(),receipt_log_count:(receipt.logs??[]).length,
      exact_beneficiary_transfers:exact,other_escrow_outbound_transfers:otherOut,
      exact_beneficiary_receipt_verified:exact.length===1,
      transfer_match_status:exact.length===1?"EXACT_FEEESCROW_TO_BENEFICIARY_TRANSFER_MATCHED":exact.length>1?"AMBIGUOUS_MULTIPLE_EXACT_BENEFICIARY_TRANSFERS":otherOut.length?"ESCROW_OUTBOUND_EXISTS_BUT_BENEFICIARY_MATCH_FAILED":"NO_EXACT_ESCROW_OUTBOUND_TRANSFER",
      receipt_reference:{transaction_hash:tx,block_number:BigInt(receipt.blockNumber).toString(),transaction_index:BigInt(receipt.transactionIndex).toString()}});
  }
  const callBalance=async(beneficiary:string,token:string,blockTag:string)=>{
    try {
      const inputs=balanceFragment.inputs;
      const args=inputs.map((i:any)=>{
        if(/token|asset|currency/i.test(i.name)) return token;
        if(/beneficiary|recipient|account|owner|user/i.test(i.name)) return beneficiary;
        return null;
      });
      if(args.some((x:any)=>x===null)||args.length!==2) return {status:"BALANCE_ARGUMENT_SEMANTICS_UNRESOLVED",method:"eth_call",block_tag:blockTag};
      const data=(iface as any).encodeFunctionData(balanceFragment,args);
      const raw=await rpc("eth_call",[{to:PONS_FEE_ESCROW,data},blockTag]);
      const decoded=(iface as any).decodeFunctionResult(balanceFragment,raw);
      return {status:"HISTORICAL_BALANCE_RETURNED",method:"eth_call",block_tag:blockTag,amount_raw:BigInt(String(decoded[0])).toString()};
    } catch(e) {
      return {status:"HISTORICAL_BALANCE_UNAVAILABLE",method:"eth_call",block_tag:blockTag,error:String(e)};
    }
  };
  const poolKeys=[...combos];
  const poolReports:any[]=[];
  for(const key of poolKeys) {
    const [beneficiary,token]=key.split(":");
    const poolCredits=timelineCredits.filter((c:any)=>c.beneficiary_address===beneficiary&&c.token_address===token);
    const poolWithdrawals=verifiedWithdrawals.filter((w:any)=>w.beneficiary_address===beneficiary&&w.token_address===token).sort((a:any,b:any)=>BigInt(a.block_number)!==BigInt(b.block_number)?(BigInt(a.block_number)<BigInt(b.block_number)?-1:1):BigInt(a.log_index)<BigInt(b.log_index)?-1:1);
    const firstBlock=BigInt(poolCredits[0].block_number);
    const pre=await callBalance(beneficiary,token,"0x"+(firstBlock>0n?firstBlock-1n:0n).toString(16));
    const latestBalance=await callBalance(beneficiary,token,"latest");
    const openingBalance=pre.status==="HISTORICAL_BALANCE_RETURNED"?BigInt(String(pre.amount_raw)):null;
    const verifiedOut=poolWithdrawals.filter((w:any)=>w.exact_beneficiary_receipt_verified).reduce((n:bigint,w:any)=>n+BigInt(w.amount_raw),0n);
    const creditTotal=poolCredits.reduce((n:bigint,c:any)=>n+BigInt(c.amount_raw),0n);
    const postByWithdrawal:any[]=[];
    for(const w of poolWithdrawals) {
      const b=BigInt(w.block_number);
      postByWithdrawal.push({transaction_hash:w.transaction_hash,log_index:w.log_index,
        before:await callBalance(beneficiary,token,"0x"+(b>0n?b-1n:0n).toString(16)),
        after:await callBalance(beneficiary,token,"0x"+b.toString(16))});
    }
    const outstanding=latestBalance.status==="HISTORICAL_BALANCE_RETURNED"?latestBalance.amount_raw:null;
    const expectedPoolBalance=openingBalance===null?null:(openingBalance+creditTotal-verifiedOut);
    const poolBalanceMatches=expectedPoolBalance!==null&&expectedPoolBalance>=0n&&outstanding!==null&&BigInt(String(outstanding))===expectedPoolBalance;
    const status=!withdrawScan.complete?"HISTORICAL_WITHDRAWAL_SCAN_INCOMPLETE":
      !creditScan.complete?"HISTORICAL_CREDIT_SCAN_INCOMPLETE":
      openingBalance===null?"OPENING_ESCROW_BALANCE_UNAVAILABLE":
      outstanding===null?"OUTSTANDING_ESCROW_BALANCE_UNAVAILABLE":
      expectedPoolBalance!==null&&expectedPoolBalance<0n?"VERIFIED_WITHDRAWALS_EXCEED_OPENING_BALANCE_PLUS_CREDITS":
      poolBalanceMatches?"BENEFICIARY_TOKEN_POOL_BALANCE_RECONCILED_NO_TRADE_ATTRIBUTION":
      "INTERNAL_BALANCE_AND_RECEIPT_TOTALS_DO_NOT_RECONCILE";
    poolReports.push({beneficiary_address:beneficiary,token_address:token,
      original_credit_amount_raw:normalized.filter((c:any)=>c.beneficiary_address===beneficiary&&c.token_address===token).reduce((n:bigint,c:any)=>n+BigInt(c.amount_raw),0n).toString(),
      all_observed_credit_amount_raw:creditTotal.toString(),credit_records:poolCredits.map((l:any)=>({transaction_hash:l.event_tx_hash??l.transaction_hash,block_number:l.block_number,log_index:l.log_index,amount_raw:l.amount_raw,source:l.source,inbound_transfer:l.inbound_transfer,inbound_status:l.inbound_status})),
      verified_withdrawal_amount_raw:verifiedOut.toString(),withdrawal_events:poolWithdrawals,
      opening_internal_balance:pre,internal_balance_snapshots:postByWithdrawal,latest_internal_balance:latestBalance,
      expected_pool_balance_raw:expectedPoolBalance===null?null:expectedPoolBalance.toString(),
      outstanding_escrow_balance_raw:outstanding,
      pool_balance_matches:poolBalanceMatches,
      partial_full_withdrawal_status:status,
      trade_level_credit_withdrawal_attribution:"NOT_PERFORMED",
      allocation_method:"NO_CREDIT_TO_WITHDRAWAL_ALLOCATION_PERFORMED",
      limitations:["Withdrawals are reconciled only at beneficiary/token pooled-balance level; no withdrawal is assigned to an individual credit or trade.","Contract source ABI verification does not itself prove Solidity withdrawal semantics; verified source-body inspection remains required.","Block-tagged eth_call observes end-of-block state, not transaction-level state when other same-block transactions intervene.","Only exact FeeEscrow-to-beneficiary ERC-20 transfer matches are counted as verified withdrawals.","Historical RPC tracing methods are not substituted with inferred storage attribution."]});
  }
  const report={
    ok:withdrawScan.complete&&creditScan.complete,
    pipeline:"pons-v2-fee-verification-pipeline",version:66,report_type:"FEEESCROW_CREDIT_TO_BENEFICIARY_WITHDRAWAL_RECONCILIATION",
    status:withdrawScan.complete&&creditScan.complete?"HISTORICAL_SCAN_COMPLETE_RECONCILIATION_REQUIRES_REVIEW":"HISTORICAL_SCAN_INCOMPLETE",
    chain_id:4663,fee_escrow_address:PONS_FEE_ESCROW,trade_tx_hash:tradeTxHash,
    source_inspection:sourceInspection,
    scan:{from_block:minBlock.toString(),to_block:latest.toString(),withdrawal_events_scanned:withdrawScan.logs.length,credit_events_scanned:creditScan.logs.length,
      withdrawal_scan:{complete:withdrawScan.complete,error:withdrawScan.error,requests:withdrawScan.requests,retries:withdrawScan.retries,last_completed_block:withdrawScan.last_completed_block,next_block:withdrawScan.next_block},
      credit_scan:{complete:creditScan.complete,error:creditScan.error,requests:creditScan.requests,retries:creditScan.retries,last_completed_block:creditScan.last_completed_block,next_block:creditScan.next_block}},
    original_credit_records:normalized,
    historical_credit_events_for_pooled_accounting:timelineCredits,
    candidate_withdrawal_events:verifiedWithdrawals,
    unparsed_withdrawal_events:withdrawalEvents.filter((e:any)=>!candidateEvents.some((c:any)=>c.transaction_hash===e.transaction_hash&&c.log_index===e.log_index)),
    unparsed_withdrawal_event_diagnostics:withdrawalEvents.filter((e:any)=>!candidateEvents.some((c:any)=>c.transaction_hash===e.transaction_hash&&c.log_index===e.log_index)).slice(0,10).map((e:any)=>({event_name:e.event_name,fields:e.fields,argument_metadata:e.argument_metadata,transaction_hash:e.transaction_hash,block_number:e.block_number,log_index:e.log_index})),
    receipt_failures:receiptFailures,
    beneficiary_token_reconciliations:poolReports,
    unresolved_limitations:[
      "Fee purpose and beneficiary authorization at each credit block are separate classifications and are not established by this withdrawal report.",
      "Contract source ABI verification does not itself prove Solidity withdrawal semantics; verified source-body inspection remains required.",
      "A block-tagged eth_call observes end-of-block state, not necessarily state immediately before or after an individual transaction when other same-block transactions intervene.",
      "Historical RPC tracing methods are not substituted with inferred storage attribution."
    ],
    read_only:true,execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,
    swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false,
    profitability_eligible:false,pnl_eligible:false,checked_at:new Date().toISOString()
  };
  const persistBody={trade_tx_hash:tradeTxHash.toLowerCase(),fee_escrow_address:PONS_FEE_ESCROW,chain_id:4663,
    report_status:report.status,credit_count:normalized.length,withdrawal_event_count:verifiedWithdrawals.length,
    exact_beneficiary_transfer_count:verifiedWithdrawals.filter((w:any)=>w.exact_beneficiary_receipt_verified).length,
    report,read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false,updated_at:new Date().toISOString()};
  if(!persistReport) return {...report,persistence:{status:"SKIPPED_SCAN_ONLY"}};
  const base=Deno.env.get("SUPABASE_URL");
  let persistence:any={status:"NOT_ATTEMPTED"};
  try {
    const url=(base!.endsWith("/")?base!.slice(0,-1):base!)+"/rest/v1/pons_fee_escrow_withdrawal_reconciliations?on_conflict=trade_tx_hash";
    const persistHeaders=new Headers(checkpointAuthHeaders()); persistHeaders.set("Content-Type","application/json"); persistHeaders.set("Accept-Profile","public"); persistHeaders.set("Content-Profile","public"); persistHeaders.set("Prefer","resolution=merge-duplicates,return=representation");
    const r=await fetch(url,{method:"POST",headers:persistHeaders,body:JSON.stringify(persistBody),signal:AbortSignal.timeout(15000)});
    const body=await r.text(); persistence={status:r.ok?"PERSISTED":"PERSISTENCE_FAILED",http_status:r.status,response:body.slice(0,1000)};
  } catch(e) { persistence={status:"PERSISTENCE_FAILED",error:String(e)}; }
  return {...report,persistence};
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: HEADERS });
  if (req.method !== "GET") return response({
    ok: false, error: "GET_ONLY", read_only: true, funds_moved: false
  }, 405);
  const u = new URL(req.url);
  if (u.searchParams.get("action") === "service_role_env_diagnostic") {
    // Supabase verify_jwt=true validates the JWT signature before this handler.
    // Restrict this temporary diagnostic further to this project's service_role JWT.
    const bearer = /^Bearer\\s+([^\\s]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    let verifiedServiceRole = false;
    try {
      const payloadPart = bearer.split(".")[1];
      if (payloadPart) {
        const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
        const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
        verifiedServiceRole = payload.role === "service_role" && payload.ref === "crcjqloicrucpygrzszb";
      }
    } catch { /* Invalid payload remains unauthorized; never expose token data. */ }
    if (!verifiedServiceRole) return response({ok:false,error:"VERIFIED_PROJECT_SERVICE_ROLE_REQUIRED",read_only:true,funds_moved:false},403);
    const runtimeKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const runtimeVariablePresent = runtimeKey.length > 0;
    const incomingBearerPresent = bearer.length > 0;
    return response({
      ok: true,
      diagnostic: "SERVICE_ROLE_ENV_MATCH",
      runtime_variable_present: runtimeVariablePresent,
      incoming_bearer_present: incomingBearerPresent,
      lengths_match: runtimeVariablePresent && incomingBearerPresent && runtimeKey.length === bearer.length,
      exact_match: runtimeVariablePresent && incomingBearerPresent && runtimeKey === bearer,
      read_only: true,
      funds_moved: false
    });
  }
  const machineAuthFailure = serviceRoleFailure(req);
  if (machineAuthFailure) return machineAuthFailure;


  const requestedAction = u.searchParams.get("action");
  const scanOnly = u.searchParams.get("scan_only") === "true";
  if (requestedAction === "scan_only_capability") {
    if (!scanOnly) return response({ok:false,error:"SCAN_ONLY_FLAG_REQUIRED",read_only:true,funds_moved:false},400);
    return response({
      ok:true,
      pipeline:"pons-v2-fee-verification-pipeline",
      scan_only:true,
      scan_only_guard_version:1,
      persistence_guards:{
        fee_credit_events:"SKIP_INSERT_UPSERT",
        withdrawal_reconciliation_reports:"SKIP_INSERT_UPSERT",
        scan_checkpoints:"ALLOW_CREATE_UPDATE"
      },
      read_only:true,
      execution_enabled:false,
      signing_enabled:false,
      broadcasting_enabled:false,
      approvals_enabled:false,
      swaps_enabled:false,
      transfers_enabled:false,
      payouts_enabled:false,
      funds_moved:false
    });
  }
  if (requestedAction === "fee_escrow_withdrawal_reconciliation") {
    const requestedTradeHash = u.searchParams.get("trade_tx_hash") ?? "";
    if (!isHash(requestedTradeHash)) return response({ok:false,error:"VALID_TRADE_TX_HASH_REQUIRED",read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false},400);
    try {
      const blockscoutKey = Deno.env.get("BLOCKSCOUT_API_KEY") ?? "";
      const bsHeaders:Record<string,string> = {accept:"application/json"};
      const bsBase = blockscoutKey ? "https://api.blockscout.com/4663/api/v2" : "https://robinhoodchain.blockscout.com/api/v2";
      if (blockscoutKey) bsHeaders["authorization"] = "Bearer " + blockscoutKey;
      const result: any = await feeEscrowWithdrawalReconciliation(requestedTradeHash,bsBase,bsHeaders,!scanOnly);
      if (u.searchParams.get("compact") === "1") {
        const pools = Array.isArray(result.beneficiary_token_reconciliations)
          ? result.beneficiary_token_reconciliations : [];
        const summary = {
          ok: result.ok,
          pipeline: result.pipeline,
          version: result.version,
          report_type: result.report_type,
          status: result.status,
          chain_id: result.chain_id,
          fee_escrow_address: result.fee_escrow_address,
          trade_tx_hash: result.trade_tx_hash,
          scan: {
            from_block: result.scan?.from_block ?? null,
            to_block: result.scan?.to_block ?? null,
            withdrawal_events_scanned: result.scan?.withdrawal_events_scanned ?? 0,
            credit_events_scanned: result.scan?.credit_events_scanned ?? 0,
            withdrawal_scan_complete: result.scan?.withdrawal_scan?.complete ?? false,
            withdrawal_scan_error: result.scan?.withdrawal_scan?.error ?? null,
            credit_scan_complete: result.scan?.credit_scan?.complete ?? false,
            credit_scan_error: result.scan?.credit_scan?.error ?? null
          },
          credit_record_count: Array.isArray(result.original_credit_records) ? result.original_credit_records.length : (Array.isArray(result.credits) ? result.credits.length : Number(result.credit_count ?? 0)),
          validation_failure_fields: result.validation_failure_fields ?? [],
          withdrawal_event_count: Array.isArray(result.candidate_withdrawal_events) ? result.candidate_withdrawal_events.length : 0,
          unparsed_withdrawal_event_count: Array.isArray(result.unparsed_withdrawal_events) ? result.unparsed_withdrawal_events.length : 0,
          decoded_withdrawal_event_count: Array.isArray(result.unparsed_withdrawal_events) && Array.isArray(result.candidate_withdrawal_events) ? result.unparsed_withdrawal_events.length + result.candidate_withdrawal_events.length : 0,
          unparsed_withdrawal_event_diagnostics: result.unparsed_withdrawal_event_diagnostics ?? [],
          receipt_failure_count: Array.isArray(result.receipt_failures) ? result.receipt_failures.length : 0,
          beneficiary_token_reconciliations: pools.map((p:any) => ({
            beneficiary_address: p.beneficiary_address,
            token_address: p.token_address,
            original_credit_amount_raw: p.original_credit_amount_raw,
            all_observed_credit_amount_raw: p.all_observed_credit_amount_raw,
            verified_withdrawal_amount_raw: p.verified_withdrawal_amount_raw,
            expected_pool_balance_raw: p.expected_pool_balance_raw,
            outstanding_escrow_balance_raw: p.outstanding_escrow_balance_raw,
            pool_balance_matches: p.pool_balance_matches,
            partial_full_withdrawal_status: p.partial_full_withdrawal_status,
            trade_level_credit_withdrawal_attribution: p.trade_level_credit_withdrawal_attribution,
            allocation_method: p.allocation_method
          })),
          unresolved_limitations: result.unresolved_limitations ?? [],
          persistence: result.persistence ?? {status:"NOT_REPORTED"},
          read_only: true,
          execution_enabled: false,
          signing_enabled: false,
          broadcasting_enabled: false,
          approvals_enabled: false,
          swaps_enabled: false,
          transfers_enabled: false,
          payouts_enabled: false,
          funds_moved: false,
          profitability_eligible: false,
          pnl_eligible: false,
          checked_at: result.checked_at ?? null
        };
        return response(summary,result.ok?200:409);
      }
      return response(result,result.ok?200:409);
    } catch(e) {
      return response({ok:false,status:"WITHDRAWAL_RECONCILIATION_FAILED",error:String(e),read_only:true,funds_moved:false,pnl_eligible:false,profitability_eligible:false},500);
    }
  }
  const compact = u.searchParams.get("compact") === "1";
  const txHash = u.searchParams.get("trade_tx_hash");
  let curve = u.searchParams.get("curve_address") ?? "";
  const tokenAddress = u.searchParams.get("token_address") ?? "";
  const eventName = u.searchParams.get("event_name");
  const feeField = u.searchParams.get("fee_field");
  const amountField = u.searchParams.get("trade_amount_field");
  const feeRecipientField = u.searchParams.get("fee_recipient_field");
  const feeAssetAddress = u.searchParams.get("fee_asset_address");
  const scanFromParam=u.searchParams.get("scan_from_block");
  const scanToParam=u.searchParams.get("scan_to_block");
  const scanFromBlock=scanFromParam&&/^\d+$/.test(scanFromParam)?BigInt(scanFromParam):null;
  const scanToBlock=scanToParam&&/^\d+$/.test(scanToParam)?BigInt(scanToParam):null;

  if (!isHash(txHash) || (!isAddress(curve) && !isAddress(tokenAddress)) ||
      (curve && !isAddress(curve)) || (tokenAddress && !isAddress(tokenAddress)) ||
      (feeAssetAddress && !isAddress(feeAssetAddress)) ||
      (scanFromParam!==null&&scanFromBlock===null) || (scanToParam!==null&&scanToBlock===null) ||
      (scanFromBlock!==null&&scanToBlock!==null&&scanToBlock<scanFromBlock))
    return response({
      ok: false, error: "REQUIRED_OR_INVALID_PARAMETERS",
      required: ["trade_tx_hash=0x...", "curve_address=0x... OR token_address=0x..."],
      optional_for_exact_fee_transfer_match: ["event_name", "fee_field", "fee_recipient_field", "fee_asset_address"],
      checkpointing: ["independent Supabase checkpoint per contract and token", "maximum 1000 blocks per target per invocation", "failed windows do not advance next_block"],
      read_only: true
    }, 400);

  try {
    let tokenResolution:any = null;
    if (!curve && tokenAddress) {
      const resolverUrl = Deno.env.get("SUPABASE_URL") + "/functions/v1/pons-v2-token-curve-resolver?token_address=" + encodeURIComponent(tokenAddress);
      const resolverResponse = await fetch(resolverUrl, {
        headers: { Authorization: req.headers.get("Authorization") ?? "", ...(req.headers.get("apikey") ? {apikey:req.headers.get("apikey")!} : {}) },
        signal: AbortSignal.timeout(25000)
      });
      tokenResolution = await resolverResponse.json();
      if (!resolverResponse.ok || tokenResolution?.resolution_status !== "RESOLVED_FROM_VERIFIED_ABI_AND_RECEIPT" || !isAddress(tokenResolution?.curve_address))
        return response({ok:false,error:"TOKEN_TO_CURVE_RESOLUTION_FAILED",resolver_result:tokenResolution,read_only:true,profitability_eligible:false,funds_moved:false},409);
      curve = tokenResolution.curve_address;
    }
    const blockscoutKey = Deno.env.get("BLOCKSCOUT_API_KEY") ?? "";
    const blockscoutHeaders:Record<string,string> = { accept: "application/json" };
    const blockscoutBase = blockscoutKey ? "https://api.blockscout.com/4663/api/v2" : "https://robinhoodchain.blockscout.com/api/v2";
    if (blockscoutKey) blockscoutHeaders["authorization"] = "Bearer " + blockscoutKey;
    const [abiResponse, receipt, transaction, semanticResponse] = await Promise.all([
      fetch(blockscoutBase + "/smart-contracts/" + curve, {
        headers: blockscoutHeaders,
        signal: AbortSignal.timeout(15000)
      }),
      rpc("eth_getTransactionReceipt", [txHash]),
      rpc("eth_getTransactionByHash", [txHash]),
      fetch(Deno.env.get("SUPABASE_URL") + "/functions/v1/pons-v2-fee-semantics-source-verifier?curve_address=" + encodeURIComponent(curve) + "&trade_tx_hash=" + encodeURIComponent(txHash) + (tokenResolution?.tx_hash ? "&launch_tx_hash=" + encodeURIComponent(tokenResolution.tx_hash) : ""), {
        headers: { Authorization: req.headers.get("Authorization") ?? "", ...(req.headers.get("apikey") ? {apikey:req.headers.get("apikey")!} : {}) },
        signal: AbortSignal.timeout(30000)
      }).catch(() => null)
    ]);
    const abiMeta = await abiResponse.json();
    const txBlock = transaction?.blockNumber ? BigInt(transaction.blockNumber) : null;
    const txBlockTag = txBlock === null ? null : "0x" + txBlock.toString(16);
    const preTxBlockTag = txBlock === null || txBlock === 0n ? null : "0x" + (txBlock - 1n).toString(16);
    let semanticEvidence:any = null;
    if (semanticResponse) {
      try { semanticEvidence = await semanticResponse.json(); } catch { semanticEvidence = {ok:false,error:"SEMANTIC_RESPONSE_PARSE_FAILED"}; }
    }
    if (!abiResponse.ok || !Array.isArray(abiMeta.abi) || !abiMeta.abi.length)
      return response({
        ok: false, error: "CURVE_ABI_NOT_VERIFIED_OR_UNAVAILABLE",
        http_status: abiResponse.status, read_only: true, funds_moved: false
      }, 422);
    if (!receipt || !transaction)
      return response({ ok: false, error: "TRANSACTION_NOT_FOUND", read_only: true }, 404);
    if (receipt.status !== "0x1")
      return response({
        ok: false, error: "TRANSACTION_FAILED",
        receipt_status: receipt.status, read_only: true, funds_moved: false
      }, 409);

    const iface = new Interface(abiMeta.abi);
    const logs = receipt.logs ?? [];
    const curveLogs = logs.filter((l: any) =>
      String(l.address).toLowerCase() === curve.toLowerCase()
    );
    const decodedEvents: any[] = [];

    for (const log of curveLogs) {
      try {
        const parsed = iface.parseLog({ topics: log.topics, data: log.data });
        if (!parsed) continue;
        const fields = parsed.fragment.inputs.map((input: any, index: number) => ({
          name: input.name || "arg" + index,
          type: input.type,
          indexed: !!input.indexed,
          value: String(parsed.args[index])
        }));
        decodedEvents.push({
          event_name: parsed.name,
          signature: parsed.signature,
          log_index: log.logIndex,
          fields,
          fee_field_candidates: fields.filter((f: any) =>
            /(fee|tax|commission|royalty|protocol|creator)/i.test(f.name)
          ),
          recipient_candidates: fields.filter((f: any) =>
            /(recipient|treasury|collector|fee.?to|wallet|beneficiar)/i.test(f.name) &&
            isAddress(f.value)
          )
        });
      } catch { /* unrelated or undecodable curve log */ }
    }

    const transfers = logs
      .filter((l: any) =>
        l.topics?.[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase() &&
        l.topics.length >= 3
      )
      .map((l: any) => {
        let amountRaw: string | null = null;
        try { amountRaw = BigInt(l.data).toString(); } catch {}
        return {
          token_contract: l.address,
          from: "0x" + l.topics[1].slice(-40),
          to: "0x" + l.topics[2].slice(-40),
          amount_raw: amountRaw,
          log_index: l.logIndex
        };
      });

    // Read-only recipient role and execution-path inspection.
    const tracePromise = rpc("debug_traceTransaction", [txHash, {tracer:"callTracer",tracerConfig:{onlyTopCall:false,withLog:true}}])
      .then((value:any)=>({available:true,value}))
      .catch((error:any)=>({available:false,error:String(error)}));
    const stateDiffPromise = rpc("debug_traceTransaction", [txHash, {tracer:"prestateTracer",tracerConfig:{diffMode:true}}])
      .then((value:any)=>({available:true,value}))
      .catch((error:any)=>({available:false,error:String(error)}));
    const exactPrestatePromise = rpc("debug_traceTransaction", [txHash, {tracer:"prestateTracer"}])
      .then((value:any)=>({available:true,value}))
      .catch((error:any)=>({available:false,error:String(error)}));
    const sameBlockTracePromise = txBlockTag
      ? rpc("debug_traceBlockByNumber", [txBlockTag, {tracer:"callTracer",tracerConfig:{onlyTopCall:false,withLog:true}}])
          .then((value:any)=>({available:true,value}))
          .catch((error:any)=>({available:false,error:String(error)}))
      : Promise.resolve({available:false,error:"TRANSACTION_BLOCK_UNAVAILABLE"});
    const sameBlockTxListPromise = txBlockTag
      ? rpc("eth_getBlockByNumber", [txBlockTag,true])
          .then((value:any)=>({available:true,value}))
          .catch((error:any)=>({available:false,error:String(error)}))
      : Promise.resolve({available:false,error:"TRANSACTION_BLOCK_UNAVAILABLE"});
    const curveEventRecipientCandidates = [...new Set(
      decodedEvents.flatMap((e: any) =>
        e.recipient_candidates.map((f: any) => String(f.value).toLowerCase())
      )
    )];
    // Add beneficiaries from the exact persisted FeeEscrow credit events. These
    // are event-derived candidates, not presumed authorized fee recipients.
    const persistedFeeCreditsForAssignment = await loadFeeCreditEvents(txHash).catch(()=>[]);
    const feeBeneficiaryAddresses = [...new Set((persistedFeeCreditsForAssignment??[])
      .map((x:any)=>String(x.beneficiary_address??"").toLowerCase())
      .filter((x:string)=>isAddress(x)))];
    const recipientAddresses = [...new Set([...curveEventRecipientCandidates,...feeBeneficiaryAddresses])];
    const assignmentContractTargets = [
      {label:"curve",address:curve.toLowerCase(),abi:abiMeta.abi},
      {label:"fee_escrow",address:PONS_FEE_ESCROW.toLowerCase()},
      {label:"factory",address:PONS_FACTORY.toLowerCase()},
      {label:"hook",address:PONS_HOOK.toLowerCase()},
      {label:"buyback_vault",address:PONS_BUYBACK_VAULT.toLowerCase()}
    ];
    // Load verified ABI metadata for every configuration contract involved in
    // fee routing, plus beneficiary contracts when applicable.
    const recipientContractMetaByAddress = new Map<string, any>();
    await Promise.all([...new Set([...recipientAddresses,...assignmentContractTargets.map((x:any)=>x.address)])].map(async (address:string) => {
      try {
        const mr = await fetch(blockscoutBase + "/smart-contracts/" + address, {
          headers: blockscoutHeaders,
          signal: AbortSignal.timeout(12000)
        });
        if (mr.ok) recipientContractMetaByAddress.set(address, await mr.json());
      } catch { /* metadata remains unavailable; verification fails closed */ }
    }));
    const firstRecipientMeta = recipientAddresses.length
      ? recipientContractMetaByAddress.get(recipientAddresses[0]) ?? null
      : null;
    const [traceResult,stateDiffResult,exactPrestateResult,sameBlockTraceResult,sameBlockTxListResult]:any = await Promise.all([tracePromise,stateDiffPromise,exactPrestatePromise,sameBlockTracePromise,sameBlockTxListPromise]);
    function flattenCalls(node:any,path:string[]=[]):any[] {
      if (!node || typeof node!=="object") return [];
      const current=[...path,String(node.to??"").toLowerCase()].filter(Boolean);
      const row={from:node.from??null,to:node.to??null,type:node.type??null,
        input_selector:typeof node.input==="string"?node.input.slice(0,10):null,
        value:node.value??"0x0",error:node.error??null,revert_reason:node.revertReason??null,
        call_path:current};
      return [row,...(Array.isArray(node.calls)?node.calls.flatMap((c:any)=>flattenCalls(c,current)):[])];
    }
    const traceCalls=traceResult.available?flattenCalls(traceResult.value):[];
    const prestateAccounts:any = exactPrestateResult.available ? exactPrestateResult.value : null;
    const prestateRecipientEntries:any[] = [];
    if(prestateAccounts && typeof prestateAccounts==="object") {
      for(const address of [curve,...recipientAddresses]) {
        const entry=prestateAccounts[address]??prestateAccounts[address.toLowerCase()]??null;
        if(entry) prestateRecipientEntries.push({
          address,account_prestate:entry,
          storage_slot_count:Object.keys(entry.storage??{}).length,
          code_present:typeof entry.code==="string"&&entry.code!=="0x",
          balance:entry.balance??null,nonce:entry.nonce??null
        });
      }
    }
    const sameBlockRows:any[] = Array.isArray(sameBlockTraceResult.value)?sameBlockTraceResult.value:[];
    const blockTransactions:any[] = Array.isArray(sameBlockTxListResult.value?.transactions)?sameBlockTxListResult.value.transactions:[];
    const blockIndexByHash=new Map<string,bigint>(blockTransactions.map((tx:any,index:number)=>[String(tx.hash??"").toLowerCase(),BigInt(index)]));
    const targetTxIndex=blockIndexByHash.has(txHash.toLowerCase())
      ? blockIndexByHash.get(txHash.toLowerCase())!
      : (transaction?.transactionIndex ? BigInt(transaction.transactionIndex) : -1n);
    const targetTxHashLower=txHash.toLowerCase();
    const sameBlockPriorCalls:any[]=[];
    const sameBlockTraceErrors:any[]=[];
    const assignmentAbis=[
      ...assignmentContractTargets.map((target:any)=>({
        label:target.label,address:target.address,
        abi:target.abi??recipientContractMetaByAddress.get(target.address)?.abi??[]
      })),
      ...recipientAddresses.map((address:string)=>({
        label:"beneficiary",address,abi:recipientContractMetaByAddress.get(address)?.abi??[]
      }))
    ];
    const assignmentAbiByAddress=new Map<string,Interface>();
    const setterSelectors=new Map<string,any>();
    for(const item of assignmentAbis) {
      try {
        const ai=new Interface(item.abi);
        if(item.abi?.length) assignmentAbiByAddress.set(item.address.toLowerCase(),ai);
        for(const entry of item.abi??[]) {
          if(entry?.type!=="function"||entry.stateMutability==="view"||entry.stateMutability==="pure") continue;
          if(!/(fee|recipient|treasury|collector|vault|owner|protocol|platform|tax|beneficiar)/i.test(entry.name??"")) continue;
          const fn=ai.getFunction(entry.name);
          if(fn) setterSelectors.set(item.address.toLowerCase()+":"+fn.selector.toLowerCase(),{label:item.label,address:item.address,iface:ai,fragment:fn});
        }
      } catch {}
    }
    function flattenBlockCalls(node:any,path:string[]=[]):any[] {
      if(!node||typeof node!=="object") return [];
      const here=[...path,String(node.to??"").toLowerCase()].filter(Boolean);
      const row={from:node.from??null,to:node.to??null,type:node.type??null,
        input:typeof node.input==="string"?node.input:null,
        selector:typeof node.input==="string"?node.input.slice(0,10).toLowerCase():null,
        error:node.error??null,revert_reason:node.revertReason??null,call_path:here};
      return [row,...(Array.isArray(node.calls)?node.calls.flatMap((c:any)=>flattenBlockCalls(c,here)):[])];
    }
    if(sameBlockTraceResult.available) {
      for(const item of sameBlockRows) {
        const hash=String(item.txHash??item.transactionHash??"").toLowerCase();
        if(hash===targetTxHashLower) continue;
        const txIndex=blockIndexByHash.has(hash)?blockIndexByHash.get(hash)!:(bigintText(item.transactionIndex??item.index)===null?-1n:BigInt(String(item.transactionIndex??item.index)));
        if(txIndex<0n||txIndex>=targetTxIndex) continue;
        const calls=flattenBlockCalls(item.result??item.trace??item);
        for(const call of calls) {
          const to=String(call.to??"").toLowerCase();
          if(!assignmentContractTargets.some((x:any)=>x.address===to)&&!recipientAddresses.includes(to)) continue;
          const setter=call.selector?setterSelectors.get(to+":"+call.selector):null;
          let decoded:any=null;
          if(setter&&call.input) {
            try {
              const parsed=setter.iface.parseTransaction({data:call.input});
              decoded=parsed?Array.from(parsed.args as any).map((v:any)=>typeof v==="bigint"?v.toString():String(v)):null;
            } catch {}
          }
          const addressArgs=(decoded??[]).filter((v:any)=>isAddress(v)).map((v:any)=>String(v).toLowerCase());
          sameBlockPriorCalls.push({
            transaction_hash:hash,transaction_index:txIndex.toString(),contract_address:to,
            function_selector:call.selector,recognized_setter:setter?setter.fragment.format() : null,
            decoded_arguments:decoded,recipient_address_arguments:addressArgs,
            assigns_candidate_recipient:addressArgs.some((a:string)=>recipientAddresses.includes(a)),
            call_path:call.call_path,execution_error:call.error??null
          });
        }
      }
    } else {
      sameBlockTraceErrors.push(sameBlockTraceResult.error??"SAME_BLOCK_TRACE_UNAVAILABLE");
    }
    const sameBlockAssignmentHistory={
      status:!sameBlockTraceResult.available||!sameBlockTxListResult.available?"UNAVAILABLE"
        :sameBlockRows.length!==blockTransactions.length?"INCOMPLETE_BLOCK_TRACE"
        :sameBlockPriorCalls.some((c:any)=>c.assigns_candidate_recipient&& !c.execution_error)
          ?"PRIOR_SAME_BLOCK_SETTER_CALL_MATCHES_CANDIDATE"
          :sameBlockPriorCalls.length?"PRIOR_SAME_BLOCK_INTERACTIONS_FOUND_ASSIGNMENT_NOT_PROVEN"
          :"NO_PRIOR_SAME_BLOCK_ASSIGNMENT_CALL_IDENTIFIED",
      transaction_block:txBlockTag,target_transaction_index:targetTxIndex.toString(),
      traced_block_transaction_count:sameBlockRows.length,
      block_transaction_count:blockTransactions.length,
      block_transaction_order_verified:blockTransactions.length>0&&targetTxIndex>=0n,
      prior_candidate_interaction_count:sameBlockPriorCalls.length,
      prior_candidate_interactions:sameBlockPriorCalls,
      errors:sameBlockTraceErrors,
      limitation:"The full block trace must include all transactions and expose transaction indices for a complete same-block reconstruction. Missing indices, failed tracing, unrecognized setters, or indirect configuration registries keep assignment unverified."
    };
    async function fetchPagedAddressHistory(address:string,kind:"transactions"|"internal-transactions") {
      if(!blockscoutKey) return {available:false,complete:false,pages:0,items:[],error:"BLOCKSCOUT_API_KEY_REQUIRED"};
      const items:any[]=[]; let cursor:any=null; let pages=0; let complete=false;
      for(;pages<20;pages++) {
        const url=new URL(blockscoutBase+"/addresses/"+address+"/"+kind);
        url.searchParams.set("filter","to"); url.searchParams.set("items_count","50");
        if(cursor&&typeof cursor==="object") for(const [k,v] of Object.entries(cursor)) if(v!==null&&v!==undefined) url.searchParams.set(k,String(v));
        try {
          const response=await fetch(url.toString(),{headers:blockscoutHeaders,signal:AbortSignal.timeout(12000)});
          const body=await response.json();
          if(!response.ok) return {available:true,complete:false,pages:pages+1,items,error:"BLOCKSCOUT_HTTP_"+response.status};
          const pageItems=Array.isArray(body.items)?body.items:[];
          items.push(...pageItems);
          cursor=body.next_page_params??null;
          if(!cursor) {complete=true;pages++;break;}
        } catch(e) {return {available:true,complete:false,pages:pages+1,items,error:String(e)};}
      }
      return {available:true,complete,pages,items,error:complete?null:"HISTORY_PAGE_LIMIT_REACHED"};
    }
    const historyAddresses=[...new Set(assignmentContractTargets.map((x:any)=>x.address))];
    const historicalAssignmentHistory:any[]=[];
    for(const address of historyAddresses) {
      const [directHistory,internalHistory]=await Promise.all([
        fetchPagedAddressHistory(address,"transactions"),
        fetchPagedAddressHistory(address,"internal-transactions")
      ]);
      const allItems=[...(directHistory.items??[]),...(internalHistory.items??[])];
      const interactions=allItems.map((item:any)=>{
        const toValue=typeof item.to==="string"?item.to:item.to?.hash??item.to?.address??null;
        const block=bigintText(item.block_number??item.blockNumber)??"-1";
        const hash=String(item.hash??item.transaction_hash??item.transactionHash??"").toLowerCase();
        const input=String(item.raw_input??item.input??"");
        let decodedSetter:any=null;
        const historyAbi=assignmentAbiByAddress.get(address);
        if(input.startsWith("0x")&&input.length>=10&&historyAbi) {
          try {
            const parsed=historyAbi.parseTransaction({data:input});
            if(parsed&&/(fee|recipient|treasury|collector|vault|owner|protocol|platform|tax|beneficiar)/i.test(parsed.name)) {
              const args=Array.from(parsed.args as any).map((v:any)=>typeof v==="bigint"?v.toString():String(v));
              const addresses=args.filter((v:any)=>isAddress(v)).map((v:any)=>String(v).toLowerCase());
              decodedSetter={function:parsed.signature,selector:parsed.selector,arguments:args,
                assigns_candidate_recipient:addresses.some((v:string)=>recipientAddresses.includes(v))};
            }
          } catch {}
        }
        return {transaction_hash:hash,block_number:block,transaction_index:bigintText(item.transaction_index??item.index),
          to:toValue,method:item.method??item.method_name??null,success:item.success??item.result??null,
          decoded_setter:decodedSetter,source:kindForHistory(item,directHistory.items,internalHistory.items)};
      }).filter((x:any)=>x.transaction_hash&&BigInt(x.block_number)>=0n&&BigInt(x.block_number)<=(txBlock??0n));
      historicalAssignmentHistory.push({
        address,direct_transactions:{available:directHistory.available,complete:directHistory.complete,pages:directHistory.pages,error:directHistory.error??null},
        internal_transactions:{available:internalHistory.available,complete:internalHistory.complete,pages:internalHistory.pages,error:internalHistory.error??null},
        interactions
      });
    }
    const historicalHistoryComplete=historicalAssignmentHistory.length>0&&historicalAssignmentHistory.every((x:any)=>
      x.direct_transactions.complete===true&&x.internal_transactions.complete===true);
    const historicalSetterMatches=historicalAssignmentHistory.flatMap((x:any)=>x.interactions)
      .filter((x:any)=>x.decoded_setter?.assigns_candidate_recipient===true);
    const historicalAssignmentSummary={
      status:!blockscoutKey?"BLOCKSCOUT_API_KEY_REQUIRED"
        :!historicalHistoryComplete?"CROSS_CONTRACT_ASSIGNMENT_HISTORY_INCOMPLETE"
        :historicalSetterMatches.length?"CROSS_CONTRACT_SETTER_CALLS_MATCH_FEE_BENEFICIARY_CANDIDATE"
        :"CROSS_CONTRACT_HISTORY_COMPLETE_NO_DECODED_BENEFICIARY_ASSIGNMENT",
      history_complete:historicalHistoryComplete,
      candidate_fee_beneficiaries:feeBeneficiaryAddresses,
      contracts_inspected:assignmentContractTargets.map((x:any)=>({role:x.label,address:x.address,verified_abi:!!assignmentAbiByAddress.get(x.address)})),
      coverage_scope:"DIRECT_AND_INTERNAL_TRANSACTIONS_TO_CURVE_FEE_ESCROW_FACTORY_HOOK_AND_BUYBACK_VAULT; ABI-DECODED SETTER ARGUMENTS MATCHED AGAINST EXACT FEE-ESCROW BENEFICIARIES; PROXY_AND NONSTANDARD STORAGE ROUTES STILL REQUIRE SEPARATE PROOF",
      addresses_checked:historicalAssignmentHistory.length,
      endpoint_history:historicalAssignmentHistory.map((x:any)=>({
        address:x.address,direct_transactions:x.direct_transactions,internal_transactions:x.internal_transactions,
        interaction_count:x.interactions.length
      })),
      setter_matches:historicalSetterMatches,
      limitation:"History pagination covers direct and internal calls addressed to the curve/recipient contracts. It does not prove that every proxy/registry indirection or nonstandard storage write is represented; only ABI-decoded setter calls with candidate recipient arguments are reported as assignment matches."
    };
    function kindForHistory(item:any,direct:any[],internal:any[]) {
      const hash=String(item.hash??item.transaction_hash??item.transactionHash??"").toLowerCase();
      return direct.some((x:any)=>String(x.hash??x.transaction_hash??x.transactionHash??"").toLowerCase()===hash)
        ?"direct_transaction":"internal_transaction";
    }
    const historicalAssignmentHistoryDigest=keccak256(new TextEncoder().encode(JSON.stringify(historicalAssignmentSummary)));
    const recipientRoleInspections:any[]=[];
    for (const address of recipientAddresses) {
      let code="0x", codeError:string|null=null;
      try { code=await rpc("eth_getCode",[address,"latest"]); } catch(e) {codeError=String(e);}
      const contractMeta:any=recipientContractMetaByAddress.get(address)??null;
      const sourceFiles:any[]=[];
      if(Array.isArray(contractMeta?.additional_sources)) {
        for(const f of contractMeta.additional_sources) if(typeof f?.file_path==="string"&&typeof f?.source_code==="string")
          sourceFiles.push({name:f.file_path,content:f.source_code});
      }
      if(typeof contractMeta?.file_path==="string"&&typeof contractMeta?.source_code==="string")
        sourceFiles.push({name:contractMeta.file_path,content:contractMeta.source_code});
      const sourceText=sourceFiles.map(f=>f.content).join("\n");
      const roleSignals=[...new Set((sourceText.match(/\b(?:feeRecipient|feeReceiver|protocolFeeRecipient|platformFeeRecipient|treasury|feeCollector|collector|beneficiary|recipient|owner|admin|operator|vault|pool)\b/gi)??[]).map((x:string)=>x.toLowerCase()))];
      const callsToRecipient=traceCalls.filter((c:any)=>String(c.to??"").toLowerCase()===address);
      const historicalCode:any={transaction_block:null,pre_transaction_block:null};
      if(txBlockTag) {
        for(const [label,tag] of [["transaction_block",txBlockTag],["pre_transaction_block",preTxBlockTag]] as any) {
          if(!tag) continue;
          try {
            const historicalCodeHex=await rpc("eth_getCode",[address,tag]);
            historicalCode[label]={code_present:historicalCodeHex!=="0x",code_hash:historicalCodeHex!=="0x"?keccak256(historicalCodeHex):null};
          } catch(e) { historicalCode[label]={error:String(e)}; }
        }
      }
      const historicalRoleReads:any[]=[];
      const roleAbiTargets=[{label:"curve_configuration",address:curve,abi:abiMeta.abi},
        ...(Array.isArray(contractMeta?.abi)?[{label:"recipient_contract_configuration",address,abi:contractMeta.abi}]:[])];
      if(txBlockTag) for(const target of roleAbiTargets) {
        let targetIface:Interface;
        try { targetIface=new Interface(target.abi); } catch { continue; }
        const getters=(target.abi??[]).filter((entry:any)=>entry?.type==="function"&&
          (entry.stateMutability==="view"||entry.stateMutability==="pure")&&
          (entry.inputs??[]).length===0&&
          /(fee|recipient|treasury|collector|vault|owner|protocol|platform|tax|beneficiar)/i.test(entry.name??""));
        for(const getter of getters.slice(0,40)) {
          try {
            const fn=targetIface.getFunction(getter.name);
            if(!fn) continue;
            const data=targetIface.encodeFunctionData(fn,[]);
            const readAt=async(tag:string)=> {
              const raw=await rpc("eth_call",[{to:target.address,data},tag]);
              const decoded=targetIface.decodeFunctionResult(fn,raw);
              return Array.from(decoded as any).map((v:any)=>typeof v==="bigint"?v.toString():String(v));
            };
            const [atTx,preTx]=await Promise.all([
              readAt(txBlockTag),
              preTxBlockTag?readAt(preTxBlockTag).catch((e:any)=>({error:String(e)})):Promise.resolve(null)
            ]);
            const returnedAddresses=Array.isArray(atTx)?atTx.filter((v:string)=>isAddress(v)).map((v:string)=>v.toLowerCase()):[];
            historicalRoleReads.push({
              contract_role_target:target.label,contract_address:target.address,
              getter:fn.format(),selector:fn.selector,
              transaction_block:txBlockTag,transaction_block_result:atTx,
              pre_transaction_block:preTxBlockTag,pre_transaction_block_result:preTx,
              returned_candidate_matches_recipient:returnedAddresses.includes(address),
              historical_state_read:true
            });
          } catch(e) {
            historicalRoleReads.push({contract_role_target:target.label,contract_address:target.address,
              getter:getter.name,read_status:"FAILED_OR_UNSUPPORTED",error:String(e)});
          }
        }
      }
      const roleReadMatches=historicalRoleReads.filter((x:any)=>x.returned_candidate_matches_recipient);
      recipientRoleInspections.push({
        address,account_type:codeError?"UNKNOWN":code==="0x"?"EOA_OR_NO_CODE":"CONTRACT",
        runtime_code_present:code!=="0x"&&!codeError,code_lookup_error:codeError,
        verified_source_available:contractMeta?.is_verified===true,
        contract_name:contractMeta?.name??null,
        role_symbol_candidates:roleSignals,
        source_files_inspected:sourceFiles.length,
        historical_contract_code:historicalCode,
        historical_role_getter_reads:historicalRoleReads,
        exact_pre_execution_storage:prestateRecipientEntries.find((x:any)=>x.address.toLowerCase()===address)?.account_prestate??null,
        historical_role_getter_match_count:roleReadMatches.length,
        historical_role_getter_matches:roleReadMatches,
        execution_trace_calls_to_address:callsToRecipient,
        trace_call_count:callsToRecipient.length,
        role_status:roleReadMatches.length
          ?"HISTORICAL_GETTER_MATCH_AT_TRANSACTION_BLOCK"
          :contractMeta?.is_verified===true&&roleSignals.length
            ?"VERIFIED_SOURCE_ROLE_CANDIDATES_ONLY"
            :code==="0x"?"EOA_ROLE_NOT_PROVEN":"HISTORICAL_ROLE_NOT_PROVEN",
        warning:"Historical eth_call reads are performed at the transaction block and preceding block when ABI exposes zero-argument view getters. A getter match is strong configuration evidence but must still be linked to the fee event and transfer semantics; setter/initializer history and proxy implementation changes may require further trace/state-diff evidence."
      });
    }
    const recipientExecutionTrace={
      status:traceResult.available?"TRACE_AVAILABLE":"TRACE_UNAVAILABLE",
      method:"debug_traceTransaction_callTracer",
      transaction_block:txBlockTag,
      pre_transaction_block:preTxBlockTag,
      error:traceResult.error??null,
      call_count:traceCalls.length,
      calls_to_fee_recipients:traceCalls.filter((c:any)=>recipientAddresses.includes(String(c.to??"").toLowerCase())),
      calls:traceCalls.slice(0,250),
      exact_transaction_prestate:{
        status:exactPrestateResult.available?"AVAILABLE":"UNAVAILABLE",
        accounts:prestateRecipientEntries,
        error:exactPrestateResult.error??null,
        limitation:"prestateTracer replays the transaction against its actual pre-execution state, including earlier transactions in the same block. Storage values are raw and require ABI/storage-layout decoding before a role can be asserted."
      },
      same_block_assignment_history:sameBlockAssignmentHistory,
      historical_recipient_assignment_history:historicalAssignmentSummary,
      historical_assignment_history_digest:historicalAssignmentHistoryDigest,
      transaction_storage_state_diff:{
        status:stateDiffResult.available?"AVAILABLE":"UNAVAILABLE",
        tracer:"prestateTracer_diffMode",
        error:stateDiffResult.error??null,
        diff:stateDiffResult.value??null,
        limitation:"This reports storage changes made by the target transaction only. It does not identify earlier transactions in the same block that may have changed configuration."
      },
      limitation:"Call paths and transaction storage diffs can show execution and state changes but cannot alone prove the economic purpose of a transfer."
    };

    const recipientCorrelations = recipientAddresses.map(address => {
      const matching = transfers.filter((t: any) => t.to.toLowerCase() === address);
      return {
        recipient: address,
        matching_transfer_count: matching.length,
        matching_transfers: matching
      };
    });

    let feeTransferReconciliation:any = {
      status: "SELECTION_REQUIRED",
      required: ["event_name", "fee_field", "fee_recipient_field", "fee_asset_address"],
      exact_match_proves_transfer_correlation_only: false,
      profitability_eligible: false
    };
    if (eventName && feeField && feeRecipientField && isAddress(feeAssetAddress)) {
      const eventMatches:any[] = [];
      for (const log of curveLogs) {
        try {
          const parsed = iface.parseLog({topics:log.topics,data:log.data});
          if (!parsed || parsed.name !== eventName) continue;
          const names = parsed.fragment.inputs.map((v:any,i:number)=>v.name || "arg"+i);
          const feeIndex = names.indexOf(feeField);
          const recipientIndex = names.indexOf(feeRecipientField);
          if (feeIndex < 0 || recipientIndex < 0) continue;
          const raw = BigInt(String(parsed.args[feeIndex]));
          const recipient = String(parsed.args[recipientIndex]);
          if (raw < 0n || !isAddress(recipient)) continue;
          const matches = transfers.filter((t:any) =>
            t.token_contract.toLowerCase() === feeAssetAddress.toLowerCase() &&
            t.to.toLowerCase() === recipient.toLowerCase() &&
            t.amount_raw === raw.toString()
          );
          eventMatches.push({
            event_name:parsed.name, log_index:log.logIndex,
            fee_field:feeField, fee_amount_raw:raw.toString(),
            recipient_field:feeRecipientField, recipient,
            fee_asset_address:feeAssetAddress,
            matching_transfer_count:matches.length,
            matching_transfers:matches
          });
        } catch {}
      }
      const matchedTransferIds = eventMatches.filter((x:any)=>x.matching_transfer_count===1)
        .map((x:any)=>String(x.matching_transfers[0].log_index));
      const uniqueTransferUse = new Set(matchedTransferIds).size === matchedTransferIds.length;
      const allExact = eventMatches.length>0 && eventMatches.every((x:any)=>x.matching_transfer_count===1) && uniqueTransferUse;
      feeTransferReconciliation = {
        status: allExact ? "EXACT_EVENT_AMOUNT_RECIPIENT_ASSET_TRANSFER_CORRELATION" : "INCOMPLETE_OR_AMBIGUOUS_TRANSFER_CORRELATION",
        same_block_assignment_history_status:sameBlockAssignmentHistory.status,
        historical_assignment_history_status:historicalAssignmentSummary.status,
        historical_assignment_history_complete:historicalHistoryComplete,
        historical_assignment_history_digest:historicalAssignmentHistoryDigest,
        historical_assignment_setter_matches:historicalSetterMatches,
        recipient_assignment_history_verified:false,
        transaction_prestate_available:exactPrestateResult.available,
        transfer_classification:"UNCLASSIFIED_PLATFORM_FEE_VS_POOL_SETTLEMENT",
        eligible_for_pnl_audit:false,
        selected_event:eventName, selected_fee_field:feeField,
        selected_recipient_field:feeRecipientField, selected_fee_asset:feeAssetAddress,
        event_matches:eventMatches, matched_event_count:eventMatches.length,
        unique_transfer_use:uniqueTransferUse,
        exact_match_proves_transfer_correlation_only:allExact,
        semantic_fee_purpose_verified:false,
        actual_fee_rate_verified:false,
        profitability_eligible:false,
        limitation:"A matching ERC-20 transfer proves the event's amount and recipient correlate to a token transfer in this receipt. It does not prove that Solidity calculates this amount as a protocol/platform fee or that the transfer is not a pool/routing payment."
      };
    }

    const feeRateSelectionProvided = !!eventName && !!feeField && !!amountField;
    let feeCalculation: any = {
      status: "FIELD_SELECTION_REQUIRED",
      required: ["event_name", "fee_field", "trade_amount_field"],
      note: "Select exact names from decoded_events. No ABI positions or semantics are guessed."
    };

    if (feeRateSelectionProvided) {
      const matches: any[] = [];
      for (const log of curveLogs) {
        try {
          const parsed = iface.parseLog({ topics: log.topics, data: log.data });
          if (!parsed || parsed.name !== eventName) continue;
          const names = parsed.fragment.inputs.map((v: any, i: number) => v.name || "arg" + i);
          const feeIndex = names.indexOf(feeField);
          const amountIndex = names.indexOf(amountField);
          if (feeIndex < 0 || amountIndex < 0) continue;
          const feeRaw = BigInt(String(parsed.args[feeIndex]));
          const amountRaw = BigInt(String(parsed.args[amountIndex]));
          if (feeRaw < 0n || amountRaw <= 0n) continue;
          matches.push({
            event_name: parsed.name,
            signature: parsed.signature,
            log_index: log.logIndex,
            fee_field: feeField,
            trade_amount_field: amountField,
            fee_raw: feeRaw.toString(),
            trade_amount_raw: amountRaw.toString()
          });
        } catch {}
      }

      if (!matches.length) {
        feeCalculation = {
          status: "NO_MATCHING_EVENT_FIELDS",
          selected_event: eventName,
          selected_fee_field: feeField,
          selected_trade_amount_field: amountField,
          profitability_eligible: false
        };
      } else {
        const totalFee = matches.reduce((sum, x) => sum + BigInt(x.fee_raw), 0n);
        const totalAmount = matches.reduce((sum, x) => sum + BigInt(x.trade_amount_raw), 0n);
        const candidateRate = Number(totalFee * 1000000000000n / totalAmount) / 10000000000;
        feeCalculation = {
          status: "CANDIDATE_RATE_CALCULATED",
          selected_event: eventName,
          selected_fee_field: feeField,
          selected_trade_amount_field: amountField,
          matched_event_count: matches.length,
          event_calculations: matches,
          aggregate: {
            fee_raw: totalFee.toString(),
            trade_amount_raw: totalAmount.toString(),
            candidate_effective_rate_percent: candidateRate
          },
          calculation_basis: "sum(selected fee field raw integers) / sum(selected trade amount raw integers) * 100",
          verification: {
            arithmetic_verified: true,
            field_semantics_verified: false,
            fee_asset_verified: false,
            amount_asset_verified: false,
            units_match_verified: false,
            actual_protocol_fee_rate_verified: false
          },
          warning: "Raw-field arithmetic only. This is not an actual fee rate until verified contract semantics prove both fields represent amounts in the same asset and denominator basis."
        };
      }
    }


    // Transaction-local Pons buy accrual check. CurveBuy.recipient is the
    // token-delivery recipient, not automatically a fee beneficiary.
    let feeAccrualReconciliation:any = {
      status:"NO_SUPPORTED_CURVE_BUY_EVENT",
      read_only:true,
      profitability_eligible:false
    };
    const buyAccrualCandidates:any[] = [];
    for (const log of curveLogs) {
      try {
        const parsed=iface.parseLog({topics:log.topics,data:log.data});
        if (!parsed || parsed.name!=="CurveBuy") continue;
        const names=parsed.fragment.inputs.map((v:any,i:number)=>v.name || "arg"+i);
        const index=(name:string)=>names.indexOf(name);
        const quoteIndex=index("quoteIn"), feeIndex=index("fee"), taxIndex=index("tax"), recipientIndex=index("recipient");
        if (quoteIndex<0 || feeIndex<0 || taxIndex<0) continue;
        const quoteIn=BigInt(String(parsed.args[quoteIndex]));
        const fee=BigInt(String(parsed.args[feeIndex]));
        const tax=BigInt(String(parsed.args[taxIndex]));
        if (quoteIn<=0n || fee<0n || tax<0n) continue;
        const quoteTransfers=transfers.filter((t:any)=>
          t.to.toLowerCase()===curve.toLowerCase() && t.amount_raw===quoteIn.toString()
        );
        const feePayoutCandidates=transfers.filter((t:any)=>
          t.from.toLowerCase()===curve.toLowerCase() &&
          quoteTransfers.some((q:any)=>q.token_contract.toLowerCase()===t.token_contract.toLowerCase()) &&
          (t.amount_raw===fee.toString() || t.amount_raw===tax.toString())
        );
        const feeBpsExact=(fee*10000n)%quoteIn===0n;
        const taxBpsExact=(tax*10000n)%quoteIn===0n;
        buyAccrualCandidates.push({
          event_name:parsed.name,
          log_index:log.logIndex,
          quote_in_raw:quoteIn.toString(),
          fee_raw:fee.toString(),
          creator_tax_raw:tax.toString(),
          fee_rate_bps:feeBpsExact?(fee*10000n/quoteIn).toString():null,
          creator_tax_rate_bps:taxBpsExact?(tax*10000n/quoteIn).toString():null,
          quote_asset_transfer_matches:quoteTransfers.map((t:any)=>({
            token_contract:t.token_contract,from:t.from,to:t.to,amount_raw:t.amount_raw,log_index:t.log_index
          })),
          quote_asset_address:quoteTransfers.length===1?quoteTransfers[0].token_contract:null,
          quote_asset_identified_by_exact_inbound_transfer:quoteTransfers.length===1,
          fee_and_tax_same_quote_asset_basis_from_verified_source:true,
          curve_recipient_field:recipientIndex>=0?String(parsed.args[recipientIndex]):null,
          curve_recipient_field_classification:recipientIndex>=0?"TRADE_TOKEN_DELIVERY_RECIPIENT_NOT_FEE_BENEFICIARY":"NOT_PRESENT",
          same_receipt_curve_outbound_fee_amount_candidates:feePayoutCandidates,
          immediate_fee_transfer_proven:false,
          accrual_semantics:"Verified PonsV2BondingCurve buy path computes fee and creator tax from spent quote amount and calls _accrueFees(fee,tax); this is curve accrual, not an immediate transfer to the CurveBuy recipient.",
          exact_expected_rates_match:feeBpsExact&&taxBpsExact&&fee*10000n===quoteIn*100n&&tax*10000n===quoteIn*300n,
          rate_match_classification:feeBpsExact&&taxBpsExact&&fee*10000n===quoteIn*100n&&tax*10000n===quoteIn*300n?"EVENT_ARITHMETIC_MATCH_ONLY_NOT_INDEPENDENT_FORMULA_VERIFICATION":"EVENT_ARITHMETIC_MATCH_NOT_ESTABLISHED",
          classification:"TRADE_FEE_AND_CREATOR_TAX_ACCRUED_IN_CURVE; ESCROW_CREDIT_OR_RELEASE_NOT_ESTABLISHED"
        });
      } catch {}
    }
    if (buyAccrualCandidates.length) {
      const candidate=buyAccrualCandidates[0];
      const oneQuoteAsset=candidate.quote_asset_identified_by_exact_inbound_transfer;
      const exactRates=candidate.exact_expected_rates_match;
      feeAccrualReconciliation={
        status:oneQuoteAsset&&exactRates?"BUY_FEE_AND_TAX_ACCRUAL_RECONCILED_NOT_SETTLED":"BUY_ACCRUAL_PARTIALLY_RECONCILED",
        event_count:buyAccrualCandidates.length,
        candidates:buyAccrualCandidates,
        quote_asset_identified:oneQuoteAsset,
        fee_and_tax_amounts_share_quote_asset:true,
        source_accrual_semantics_reviewed:true,
        escrow_credit_verified:false,
        fee_recipient_verified:false,
        settlement_or_release_verified:false,
        eligible_for_pnl_audit:false,
        limitation:"This reconciles the trade event to the quote-token input and curve accrual path only. It does not claim the fee has been swept, credited to escrow, released, or received by a beneficiary."
      };
    }


    let historicalSettlementTrace:any = {
      status:"HISTORICAL_TRACE_NOT_RUN",
      pending_reasons:["TRADE_BLOCK_OR_QUOTE_ASSET_UNAVAILABLE"],
      pnl_eligible:false,profitability_eligible:false,read_only:true,funds_moved:false
    };
    try {
      const tradeBlockNumber=txBlock??BigInt(transaction.blockNumber);
      const latestBlock=BigInt(await rpc("eth_blockNumber",[]));
      const quoteAsset=feeAccrualReconciliation?.candidates?.[0]?.quote_asset_address??null;
      const inferredToken=tokenAddress || recipientCorrelations.flatMap((x:any)=>x.matching_transfers??[]).find((t:any)=>t.from.toLowerCase()===curve.toLowerCase())?.token_contract || null;
      let launchBlock:bigint|null=null;
      if(tokenResolution?.tx_hash) {
        try { launchBlock=BigInt(await rpc("eth_getTransactionByHash",[tokenResolution.tx_hash]).then((x:any)=>x.blockNumber)); } catch {}
      }
      historicalSettlementTrace=await historicalPonsSettlementTrace({
        curve,tradeBlock:tradeBlockNumber,latestBlock,quoteAsset,tokenAddress:inferredToken,
        semanticEvidence,blockscoutBase,blockscoutHeaders,tradeTxHash:txHash,
        tradeTxIndex:transaction.transactionIndex?BigInt(transaction.transactionIndex).toString():null,
        launchBlock,curveAbi:abiMeta.abi,curveAbiVerified:abiMeta.is_verified===true,scanFromBlock,scanToBlock,
        scanOnly
      });
    } catch(e) {
      historicalSettlementTrace={status:"HISTORICAL_TRACE_FAILED",error:String(e),pnl_eligible:false,profitability_eligible:false,read_only:true,funds_moved:false};
    }
    const settlementReconciliation = {
      status:historicalSettlementTrace.status??"HISTORICAL_TRACE_INCOMPLETE",
      escrow_credit_verified:(historicalSettlementTrace.evidence_counts?.usd_quote_asset_escrow_credit_transfers_verified??0)>0,
      beneficiary_release_verified:(historicalSettlementTrace.buyback_vault_release_events??[]).some((x:any)=>x.release_transfer_correlation===true),
      beneficiary_receipt_verified:(historicalSettlementTrace.evidence_counts?.usd_quote_asset_beneficiary_receipt_transfers??0)>0,
      historical_fee_recipient_verified:false,
      pnl_eligible:false,
      pending_reasons:historicalSettlementTrace.pending_reasons??[historicalSettlementTrace.error??"HISTORICAL_TRACE_UNAVAILABLE"],
      required_evidence:["complete historical log scans","matching FeesSwept or FeesRescued event","matching USDG FeeEscrow credit and ERC-20 transfer","matching beneficiary receipt transfer","historical recipient assignment at relevant block","verified beneficiary role before P&L posting"]
    };

    const gasUsed = BigInt(receipt.gasUsed ?? "0x0");
    const effectiveGasPrice = BigInt(receipt.effectiveGasPrice ?? "0x0");
    const hasFeeCandidates = decodedEvents.some((e: any) => e.fee_field_candidates.length > 0);
    const hasRecipientCorrelation = recipientCorrelations.some((r: any) => r.matching_transfer_count > 0);

    const fullResult:any = {
      ok: true,
      pipeline: "pons_v2_fee_verification_pipeline",
      version: 55,
      previous_deployed_version: 54,
      status: feeAccrualReconciliation.status==="BUY_FEE_AND_TAX_ACCRUAL_RECONCILED_NOT_SETTLED" ? "TRADE_ACCRUAL_RECONCILED_SETTLEMENT_AND_RECIPIENT_UNVERIFIED" : "EVIDENCE_COLLECTED_REQUIRES_SEMANTIC_VERIFICATION",
      read_only: true,
      chain_id: 4663,
      trade_tx_hash: txHash,
      curve_address: curve,
      token_address: tokenAddress || tokenResolution?.token_address || null,
      token_resolution: tokenResolution ? {resolution_status:tokenResolution.resolution_status,launch_transaction_hash:tokenResolution.tx_hash,matched_event:tokenResolution.matched_event} : null,
      historical_policy_reconstruction: semanticEvidence?.historical_policy_reconstruction ?? {status:"UNAVAILABLE",complete:false,reason:"Semantic verifier did not return historical policy reconstruction.",profitability_eligible:false},
      source_semantic_trace: semanticEvidence ? {
        ok:semanticEvidence.ok,
        verified_source:semanticEvidence.contract?.verified_source ?? false,
        function_level_trace_count:semanticEvidence.source_inspection?.function_level_trace_count ?? 0,
        function_level_fee_flow_traces:semanticEvidence.source_inspection?.function_level_fee_flow_traces ?? [],
        cross_contract_source_inspection:semanticEvidence.cross_contract_source_inspection ?? [],
        semantic_conclusions:semanticEvidence.semantic_conclusions ?? null,
        profitability_eligible:false
      } : {ok:false,error:"SOURCE_SEMANTIC_TRACE_UNAVAILABLE",profitability_eligible:false},
      transaction_to: transaction.to,
      curve_abi: {
        contract_name: abiMeta.name ?? null,
        verified: abiMeta.is_verified === true,
        event_abi_entries: abiMeta.abi.filter((x: any) => x.type === "event").length
      },
      event_auditor: {
        curve_event_logs: curveLogs.length,
        decoded_events: decodedEvents,
        fee_field_discovery: hasFeeCandidates ? "NAMED_CANDIDATES_FOUND" : "NO_NAMED_FEE_CANDIDATES"
      },
      recipient_reconciler: {
        same_block_assignment_history: sameBlockAssignmentHistory,
        recipient_role_inspections: recipientRoleInspections,
        execution_trace: recipientExecutionTrace,
        erc20_transfer_logs: transfers,
        recipient_correlations: recipientCorrelations,
        status: hasRecipientCorrelation
          ? "EVENT_RECIPIENT_CORRELATES_WITH_TRANSFER_DESTINATION"
          : "NO_RECIPIENT_TRANSFER_CORRELATION"
      },
      effective_fee_rate_calculator: feeCalculation,
      fee_transfer_reconciliation: feeTransferReconciliation,
      fee_accrual_reconciliation: feeAccrualReconciliation,
      gas: {
        gas_used: gasUsed.toString(),
        effective_gas_price_wei: effectiveGasPrice.toString(),
        cost_wei: (gasUsed * effectiveGasPrice).toString()
      },
      verification_summary: {
        event_decoding_completed: true,
        recipient_transfer_correlation_completed: true,
        arithmetic_candidate_available: feeCalculation.status === "CANDIDATE_RATE_CALCULATED",
        actual_fee_rate_verified: false,
        trade_fee_and_tax_accrual_reconciled: feeAccrualReconciliation.status==="BUY_FEE_AND_TAX_ACCRUAL_RECONCILED_NOT_SETTLED",
        fee_asset_and_amount_verified: feeAccrualReconciliation.quote_asset_identified===true,
        fee_recipient_verified: false,
        exact_event_to_transfer_correlation: feeTransferReconciliation.exact_match_proves_transfer_correlation_only === true,
        same_block_assignment_history_reconstructed: sameBlockAssignmentHistory.status==="PRIOR_SAME_BLOCK_SETTER_CALL_MATCHES_CANDIDATE",
        recipient_assignment_history_verified:false,
        eligible_for_pnl_audit:false,
        source_semantic_trace_available: semanticEvidence?.ok === true,
        profitability_eligible: false
      },
      historical_settlement_trace: historicalSettlementTrace,
      consolidated_investigation: {
        report_version: 1,
        objectives: [
          "AUTHORITATIVE_FEE_ESCROW_SOURCE_AND_CREDIT_EVENT_SEMANTICS",
          "FOUR_CREDITS_TO_ACTUAL_BENEFICIARY_RECEIPTS",
          "HISTORICAL_RECIPIENT_ASSIGNMENTS_AT_RELEVANT_BLOCKS"
        ],
        source_and_semantics: {
          exact_receipt_and_fee_escrow_source_evidence: historicalSettlementTrace.exact_receipt_and_fee_escrow_source_evidence ?? null,
          semantic_source_inspection: {
            verified_source: semanticEvidence?.contract?.verified_source ?? false,
            semantic_conclusions: semanticEvidence?.semantic_conclusions ?? null,
            function_level_fee_flow_traces: semanticEvidence?.source_inspection?.function_level_fee_flow_traces ?? [],
            cross_contract_source_inspection: semanticEvidence?.cross_contract_source_inspection ?? []
          }
        },
        credit_reconciliation: historicalSettlementTrace.escrow_credit_reconciliation ?? {status:"UNAVAILABLE",credits:[]},
        beneficiary_receipt_transfers: historicalSettlementTrace.beneficiary_receipt_transfers ?? [],
        historical_recipient_assignments: {
          fee_beneficiary_assignment_reconciliation: historicalSettlementTrace.fee_beneficiary_assignment_reconciliation ?? null,
          exact_pre_transaction_storage_verification: historicalSettlementTrace.exact_pre_transaction_storage_verification ?? null,
          historical_factory_recipient_events: historicalSettlementTrace.historical_factory_recipient_events ?? [],
          same_block_assignment_history: sameBlockAssignmentHistory,
          recipient_execution_trace: recipientExecutionTrace
        },
        evidence_counts: historicalSettlementTrace.evidence_counts ?? {},
        unresolved_or_unavailable: historicalSettlementTrace.pending_reasons ?? [],
        classification: {
          source_semantics: semanticEvidence?.contract?.verified_source === true ? "VERIFIED_SOURCE_REQUIRES_FUNCTION_LEVEL_SEMANTIC_CONCLUSION" : "UNPROVEN_OR_SOURCE_UNAVAILABLE",
          inbound_escrow_credit: historicalSettlementTrace.escrow_credit_reconciliation?.status ?? "UNAVAILABLE",
          beneficiary_receipts: (historicalSettlementTrace.evidence_counts?.beneficiary_exact_receipt_transfers ?? 0) > 0 ? "RECEIPT_TRANSFER_CANDIDATES_FOUND_REQUIRES_PER_CREDIT_RECONCILIATION" : "NOT_PROVEN",
          historical_recipient_assignment: historicalSettlementTrace.fee_beneficiary_assignment_reconciliation?.status ?? "UNAVAILABLE",
          pnl_eligibility: "NOT_ELIGIBLE"
        },
        read_only: true,
        profitability_eligible: false,
        pnl_eligible: false
      },
      settlement_reconciliation: settlementReconciliation,
      interpretation: "Version 55 adds one consolidated investigation report that carries authoritative FeeEscrow source evidence, every decoded credit, beneficiary receipt transfer records, historical recipient-assignment evidence, and explicit unavailable/pending classifications. It preserves the prior read-only tracing and checkpoint behavior. Version 54 exposes the exact receipt-transfer match flag in compact credit summaries. Version 53 separates exact receipt-level escrow transfer matching from the stricter source-semantic verification gate, and identifies the known Pons hook as a transfer sender role without treating that role as fee authorization. Version 52 fixes beneficiary-receipt checkpoint creation by mapping token-specific scans to the database's allowed target-role vocabulary, preserves token-specific scan keys, and isolates individual scan errors so one checkpoint failure cannot abort the full historical trace. Version 51 reports its deployed source version explicitly, separates latest chain head from each durable scan checkpoint, adds on-chain ERC-20 metadata and bytecode identity for every token named by an escrow credit, and continues a separate durable FeeEscrow-outbound beneficiary-receipt scan without resetting checkpoints. Version 50 fixes BigInt comparator failure in durable checkpoint reconciliation, keeps chain block and transaction ordering in BigInt, serializes chain integers as decimal strings, and avoids equating receipt log_index with LOG opcode ordinal. Version 49 corrects the replay evidence binding introduced in version 48. Version 48 adds historical block transaction replay via trace_replayBlockTransactions and target-transaction opcode ordering via debug_traceTransaction structLogs. It records prior-transaction state diffs and SSTORE/LOG ordering but does not map writes to a beneficiary role without verified layout and execution-context attribution. Version 47 fixes the beneficiary candidate set to the two decoded FeeEscrow credit records within this trace scope. Version 46 traces each unique FeeEscrow credit transaction with debug_traceTransaction prestateTracer and inspects storage slots only when a verified explorer compiler storage layout is available. Missing layouts, untouched slots, unavailable traces, or unproven role semantics remain unverified; block-end storage is never substituted for exact pre-transaction state. Version 45 uses independent assignment_timeline_v45 checkpoints so expanded event topics are not skipped by older scan cursors. It advances one 1,000-block window per contract per invocation and reports each cursor. It orders decoded configuration-event candidates against each exact FeeEscrow CreditedToken log, reconstructs latest observed named recipient slots before each credit, and reconciles each candidate to the exact preceding same-transaction incoming transfer. This remains event-derived candidate state only; it does not prove unlogged storage changes, pre-scan baseline configuration, proxy/registry indirection, or economic fee classification. Version 43 reconstructs fee-beneficiary assignment candidates across the curve, FeeEscrow, factory, hook, and buyback vault using historical direct/internal transaction history and contract-specific ABIs. It adds exact persisted CreditedToken beneficiaries as candidates but never presumes authorization. Version 42 preserves the verified FeeEscrow ABI argument index, name, Solidity type, indexed flag, and decoded value for every event input. Unnamed or unrecognized address/uint arguments are surfaced as candidates but are never assigned token, beneficiary, or amount roles by position. Version 39 inspects the exact historical transaction receipt and verified FeeEscrow source for CreditedToken emission. Sender identity is derived from the exact ERC-20 Transfer log from-field, never an assumed sender allowlist. A credit is marked verified only when the receipt, FeeEscrow event log, verified source emit context, and one exact preceding same-transaction, same-block token/amount transfer to FeeEscrow all match. P&L eligibility remains false.",
      execution_enabled: false,
      transaction_built: false,
      signing_enabled: false,
      broadcasting_enabled: false,
      funds_moved: false,
      checked_at: new Date().toISOString()
    };
    if (compact) {
      const hist=fullResult.historical_policy_reconstruction ?? {};
      const sem=fullResult.source_semantic_trace ?? {};
      const rec=fullResult.recipient_reconciler ?? {};
      const settlement=fullResult.historical_settlement_trace ?? {};
      return response({
        ok:fullResult.ok,
        pipeline:fullResult.pipeline,
        version:fullResult.version,
        status:fullResult.status,
        read_only:true,
        trade_tx_hash:fullResult.trade_tx_hash,
        curve_address:fullResult.curve_address,
        token_address:fullResult.token_address,
        token_resolution:fullResult.token_resolution,
        historical_policy_reconstruction:{
          status:hist.status ?? "UNAVAILABLE",
          complete:hist.complete ?? false,
          launch_transaction:hist.launch_transaction ? {
            hash:hist.launch_transaction.hash,block:hist.launch_transaction.block,
            source_host:hist.launch_transaction.source_host,
            log_count:Array.isArray(hist.launch_transaction.logs)?hist.launch_transaction.logs.length:0
          } : null,
          contracts:Array.isArray(hist.contracts)?hist.contracts.map((x:any)=>({
            address:x.address,role:x.role,complete:x.complete,pages:x.pages,
            logs_returned:x.logs_returned,oldest_block_seen:x.oldest_block_seen,
            source_host:x.source_host,fallback_used:x.fallback_used,error:x.error
          })):[],
          errors:hist.errors ?? []
        },
        source_semantic_trace:{
          ok:sem.ok ?? false,
          verified_source:sem.verified_source ?? false,
          function_level_trace_count:sem.function_level_trace_count ?? 0,
          cross_contract_source_inspection:Array.isArray(sem.cross_contract_source_inspection)
            ? sem.cross_contract_source_inspection.map((x:any)=>({
                role:x.role,status:x.status,http_status:x.http_status,verified_source:x.verified_source
              })) : [],
          semantic_conclusions:sem.semantic_conclusions ?? null
        },
        event_auditor:{
          curve_event_logs:fullResult.event_auditor?.curve_event_logs ?? 0,
          decoded_event_count:fullResult.event_auditor?.decoded_events?.length ?? 0,
          decoded_event_names:[...new Set((fullResult.event_auditor?.decoded_events ?? []).map((x:any)=>x.event_name))]
        },
        recipient_reconciler:{
          same_block_assignment_status:rec.same_block_assignment_history?.status ?? "UNAVAILABLE",
          historical_recipient_assignment_status:rec.execution_trace?.historical_recipient_assignment_history?.status ?? "UNAVAILABLE",
          transfer_log_count:rec.erc20_transfer_logs?.length ?? 0,
          recipient_correlation_count:rec.recipient_correlations?.length ?? 0,
          status:rec.status ?? "UNAVAILABLE"
        },
        fee_accrual_reconciliation:fullResult.fee_accrual_reconciliation,
        historical_settlement_trace:{
          status:settlement.status ?? "UNAVAILABLE",
          trade_block:settlement.trade_block ?? null,
          latest_chain_block:settlement.latest_chain_block ?? null,
          latest_scanned_block:null,
          latest_scanned_block_semantics:settlement.latest_scanned_block_semantics ?? "DEPRECATED_AMBIGUOUS_FIELD; USE_PER_TARGET_SCAN_CHECKPOINTS",
          scan_window_blocks:settlement.scan_window_blocks ?? null,scan_window_start:settlement.scan_window_start ?? null,checkpoint_mode:settlement.checkpoint_mode ?? null,
          event_token_identity:settlement.event_token_identity ?? [],
          scan_checkpoint_summary:settlement.scan_checkpoint_summary ?? {},
          scan_summary:settlement.scan_summary ?? {},
          transfer_scan_summary:settlement.transfer_scan_summary ?? [],
          historical_factory_log_scan_complete:settlement.historical_factory_log_scan_complete ?? false,
          historical_factory_recipient_history_complete:settlement.historical_factory_recipient_history_complete ?? false,
          evidence_counts:settlement.evidence_counts ?? {},
          pending_reasons:settlement.pending_reasons ?? [],
          pnl_eligible:false,
          profitability_eligible:false,
          read_only:true,
          funds_moved:false
        },
        exact_receipt_and_fee_escrow_source_evidence:settlement.exact_receipt_and_fee_escrow_source_evidence ?? null,
        escrow_credit_reconciliation:settlement.escrow_credit_reconciliation ?? {status:"UNAVAILABLE",credits:[]},
        beneficiary_receipt_transfers:settlement.beneficiary_receipt_transfers ?? [],
        usd_quote_asset_beneficiary_receipt_transfers:settlement.usd_quote_asset_beneficiary_receipt_transfers ?? [],
        consolidated_investigation:fullResult.consolidated_investigation,
        settlement_reconciliation:fullResult.settlement_reconciliation,
        gas:fullResult.gas,
        verification_summary:fullResult.verification_summary,
        execution_enabled:false,
        transaction_built:false,
        signing_enabled:false,
        broadcasting_enabled:false,
        funds_moved:false,
        checked_at:fullResult.checked_at
      });
    }
    return response(fullResult);
  } catch (error) {
    return response({
      ok: false,
      pipeline: "pons_v2_fee_verification_pipeline",
      error: String(error),
      read_only: true,
      execution_enabled: false,
      funds_moved: false
    }, 502);
  }
});