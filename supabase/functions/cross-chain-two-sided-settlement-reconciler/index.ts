import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL = Deno.env.get("SUPABASE_URL") ?? "";
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN = Deno.env.get("NBD_ADMIN_PASSWORD") ?? "";
const SOL = "https://api.mainnet-beta.solana.com";
const RH = "https://rpc.mainnet.chain.robinhood.com";
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952adf163c4a11628f55a4df523b3ef";
const HEADERS = {
  "content-type":"application/json", "cache-control":"no-store",
  "access-control-allow-origin":"*", "access-control-allow-headers":"authorization,apikey,content-type,x-admin-password",
  "access-control-allow-methods":"POST,OPTIONS"
};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:HEADERS});
const uuid=(s:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
const evmHash=(s:string)=>/^0x[0-9a-f]{64}$/i.test(s);
const solHash=(s:string)=>/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(s);
const addr=(s:string)=>/^0x[0-9a-f]{40}$/i.test(s);
const dec=(v:bigint,d:number)=>{const b=10n**BigInt(d);const w=v/b;const f=(v%b).toString().padStart(d,"0").replace(/0+$/,"");return w.toString()+(f?"."+f:"");};
async function rpc(url:string,method:string,params:unknown[]){
 const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(25000)});
 const j=await r.json();if(!r.ok||j.error)throw new Error("RPC_"+method+":"+(j.error?.message??r.status));return j.result;
}
async function readLeg(cycle:string,leg:string){
 const q=new URLSearchParams({select:"id,cycle_id,from_chain,from_asset,from_token_address,input_amount,to_chain,to_asset,to_token_address,output_amount,tx_hash,source_tx_hash,destination_tx_hash",id:"eq."+leg,cycle_id:"eq."+cycle,limit:"1"});
 const r=await fetch(URL+"/rest/v1/cycle_leg_accounting?"+q,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(12000)});
 const t=await r.text();if(!r.ok)throw new Error("LEG_READ_"+r.status+":"+t.slice(0,160));return (t?JSON.parse(t):[])[0]??null;
}
async function solSide(hash:string,mint:string,side:"source"|"destination"){
 const tx=await rpc(SOL,"getTransaction",[hash,{encoding:"jsonParsed",commitment:"finalized",maxSupportedTransactionVersion:0}]);
 if(!tx)return {found:false,confirmed:false,amount:null,reason:"NOT_FOUND_AT_FINALIZED_COMMITMENT"};
 if(tx.meta?.err!==null)return {found:true,confirmed:true,success:false,amount:null,slot:tx.slot,error:tx.meta?.err};
 const keys=tx.transaction?.message?.accountKeys??[];
 const payer=keys.find((k:any)=>k.signer)?.pubkey??(typeof keys[0]==="string"?keys[0]:keys[0]?.pubkey);
 if(!payer)return {found:true,confirmed:true,success:true,amount:null,reason:"FEE_PAYER_NOT_IDENTIFIED"};
 const before=new Map<string,bigint>();const after=new Map<string,bigint>();let decimals:number|null=null;
 for(const b of tx.meta?.preTokenBalances??[])if(b.owner===payer&&b.mint===mint){before.set(mint,BigInt(b.uiTokenAmount?.amount??"0"));decimals=Number(b.uiTokenAmount?.decimals??0);}
 for(const b of tx.meta?.postTokenBalances??[])if(b.owner===payer&&b.mint===mint){after.set(mint,BigInt(b.uiTokenAmount?.amount??"0"));decimals=Number(b.uiTokenAmount?.decimals??0);}
 const delta=(after.get(mint)??0n)-(before.get(mint)??0n);
 const raw=side==="source"?(delta<0n?-delta:null):(delta>0n?delta:null);
 return {found:true,confirmed:true,success:true,slot:tx.slot,fee_payer:payer,token_mint:mint,side,raw_amount:raw?.toString()??null,amount:raw!==null&&decimals!==null?dec(raw,decimals):null,decimals,delta_scope:"FEE_PAYER_TOKEN_BALANCE_DELTA_ONLY"};
}
async function rhSide(hash:string,token:string,side:"source"|"destination"){
 const [chain,receipt,tx,latestHex]=await Promise.all([rpc(RH,"eth_chainId",[]),rpc(RH,"eth_getTransactionReceipt",[hash]),rpc(RH,"eth_getTransactionByHash",[hash]),rpc(RH,"eth_blockNumber",[])]);
 if(String(chain).toLowerCase()!=="0x1237")throw new Error("WRONG_ROBINHOOD_CHAIN");
 if(!receipt||!tx)return {found:false,confirmed:false,amount:null,reason:"NOT_MINED"};
 const confirmations=Number(BigInt(latestHex)-BigInt(receipt.blockNumber)+1n);
 const success=String(receipt.status).toLowerCase()==="0x1";
 if(!success)return {found:true,confirmed:confirmations>=12,success:false,amount:null,confirmations,block_number:receipt.blockNumber};
 const wallet=String(tx.from??"").toLowerCase();let raw=0n;let matched=false;
 for(const log of receipt.logs??[]){
  if(!addr(log.address)||String(log.address).toLowerCase()!==token.toLowerCase()||String(log.topics?.[0]).toLowerCase()!==TOPIC)continue;
  const from="0x"+String(log.topics[1]??"").slice(-40).toLowerCase();const to="0x"+String(log.topics[2]??"").slice(-40).toLowerCase();
  if(side==="source"&&from===wallet){raw+=BigInt(log.data??"0x0");matched=true;}
  if(side==="destination"&&to===wallet){raw+=BigInt(log.data??"0x0");matched=true;}
 }
 let decimals:number|null=null;try{decimals=Number(BigInt(await rpc(RH,"eth_call",[{to:token,data:"0x313ce567"},"latest"])));if(!Number.isInteger(decimals)||decimals<0||decimals>36)decimals=null;}catch{}
 return {found:true,confirmed:confirmations>=12,success:true,confirmations,block_number:receipt.blockNumber,sender:tx.from,token_address:token,side,raw_amount:matched?raw.toString():null,amount:matched&&decimals!==null?dec(raw,decimals):null,decimals,transfer_scope:side==="source"?"ERC20_OUTGOING_FROM_TX_SENDER":"ERC20_INCOMING_TO_TX_SENDER"};
}
function within(actual:string|null,expected:string,tol=50){
 if(actual===null)return false;const a=Number(actual),e=Number(expected);return Number.isFinite(a)&&Number.isFinite(e)&&e>0&&Math.abs(a-e)*10000<=e*tol;
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:HEADERS});
 if(req.method!=="POST")return out({ok:false,error:"POST_ONLY"},405);
 if(!(req.headers.get("authorization")??"").startsWith("Bearer "))return out({ok:false,error:"AUTH_REQUIRED"},401);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return out({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 if(!URL||!KEY)return out({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 try{
  const b=await req.json();const cycle=String(b?.cycle_id??""),legId=String(b?.leg_id??""),sourceHash=String(b?.source_tx_hash??""),destHash=String(b?.destination_tx_hash??"");
  if(!uuid(cycle)||!uuid(legId)||!sourceHash||!destHash)return out({ok:false,error:"CYCLE_LEG_AND_BOTH_HASHES_REQUIRED"},400);
  const leg=await readLeg(cycle,legId);if(!leg)return out({ok:false,error:"CYCLE_LEG_NOT_FOUND"},404);
  const sc=String(leg.from_chain).toLowerCase(),dc=String(leg.to_chain).toLowerCase();
  if(sc===dc)return out({ok:false,error:"LEG_IS_NOT_CROSS_CHAIN"},409);
  if(!["solana","robinhood"].includes(sc)||!["solana","robinhood"].includes(dc))return out({ok:false,error:"UNSUPPORTED_CHAIN_PAIR"},422);
  if(String(leg.source_tx_hash??leg.tx_hash??"").toLowerCase()!==sourceHash.toLowerCase())return out({ok:false,error:"SOURCE_HASH_NOT_LINKED_TO_LEG"},409);
  if(String(leg.destination_tx_hash??"").toLowerCase()!==destHash.toLowerCase())return out({ok:false,error:"DESTINATION_HASH_NOT_LINKED_TO_LEG"},409);
  const valid=(chain:string,h:string)=>chain==="solana"?solHash(h):evmHash(h);
  if(!valid(sc,sourceHash)||!valid(dc,destHash))return out({ok:false,error:"TRANSACTION_HASH_FORMAT_INVALID_FOR_CHAIN"},400);
  const source=sc==="solana"?await solSide(sourceHash,String(leg.from_token_address),"source"):await rhSide(sourceHash,String(leg.from_token_address),"source");
  const destination=dc==="solana"?await solSide(destHash,String(leg.to_token_address),"destination"):await rhSide(destHash,String(leg.to_token_address),"destination");
  const sourceConfirmed=source.confirmed===true&&source.success===true;
  const destinationConfirmed=destination.confirmed===true&&destination.success===true;
  const sourceAmount=source.amount??null,destinationAmount=destination.amount??null;
  const sourceOk=within(sourceAmount,String(leg.input_amount)),destinationOk=within(destinationAmount,String(leg.output_amount));
  let status="awaiting_linkage";
  if(!sourceConfirmed||!destinationConfirmed)status="unconfirmed";
  else if(sourceAmount===null||destinationAmount===null)status="invalid_evidence";
  else if(!sourceOk||!destinationOk)status="mismatch";
  const evidence={reader:"cross-chain-two-sided-rpc",source,destination,expected:{input:String(leg.input_amount),output:String(leg.output_amount),input_token:leg.from_token_address,output_token:leg.to_token_address},tolerance_bps:50,amounts_within_tolerance:sourceOk&&destinationOk};
  const save=await fetch(URL+"/rest/v1/rpc/record_cross_chain_settlement_pair_evidence",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","content-profile":"arbitrage","accept-profile":"arbitrage"},body:JSON.stringify({p_cycle_id:cycle,p_leg_id:legId,p_source_chain:sc,p_destination_chain:dc,p_source_tx_hash:sourceHash,p_destination_tx_hash:destHash,p_source_confirmed:sourceConfirmed,p_destination_confirmed:destinationConfirmed,p_source_actual_input:sourceAmount,p_source_actual_output:null,p_destination_actual_input:null,p_destination_actual_output:destinationAmount,p_source_evidence:source,p_destination_evidence:destination,p_pair_status:status}),signal:AbortSignal.timeout(20000)});
  const raw=await save.text();let stored:any;try{stored=JSON.parse(raw);}catch{stored={raw:raw.slice(0,300)};}
  if(!save.ok)return out({ok:false,stage:"database_write",status:save.status,result:stored,funds_moved:false},502);
  return out({ok:true,pipeline:"cross-chain-two-sided-settlement-reconciler",version:1,cycle_id:cycle,leg_id:legId,source_chain:sc,destination_chain:dc,source_tx_hash:sourceHash,destination_tx_hash:destHash,pair_status:status,source_confirmed:sourceConfirmed,destination_confirmed:destinationConfirmed,source_actual_input:sourceAmount,destination_actual_output:destinationAmount,amounts_within_tolerance:sourceOk&&destinationOk,record:stored,critical_limitation:"Both chain sides are independently observed, but bridge/message linkage is not proven. This pair is deliberately not marked matched and is never counted as recovered capital.",safeguards:{database_pair_written:true,linkage_proven:false,counted_as_recovered_capital:false,cycle_or_leg_status_changed:false,signing:false,broadcasting:false,swaps:false,funds_moved:false},checked_at:new Date().toISOString()});
 }catch(e){return out({ok:false,pipeline:"cross-chain-two-sided-settlement-reconciler",version:1,error:e instanceof Error?e.message:String(e),funds_moved:false},502);}
});