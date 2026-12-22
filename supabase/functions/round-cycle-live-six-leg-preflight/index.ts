import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const SOL_RPC="https://api.mainnet-beta.solana.com";
const RH_RPC="https://rpc.mainnet.chain.robinhood.com";
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa".toLowerCase();
const TRANSFER_TOPIC="0xddf252ad1be2c89b69c2b068fc378daa952adf163c4a11628f55a4df523b3ef";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
const uuid=(v:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const isSolanaAddress=(v:string)=>/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
const isEvmAddress=(v:string)=>/^0x[0-9a-fA-F]{40}$/.test(v);
const decimalRaw=(value:string,decimals:number)=>{
 if(!/^\d+(\.\d+)?$/.test(value))throw new Error("INVALID_FEE_AMOUNT");
 const [whole,fraction=""]=value.split(".");
 if(fraction.length>decimals)throw new Error("FEE_AMOUNT_DECIMALS_EXCEED_TOKEN_PRECISION");
 return (BigInt(whole)*10n**BigInt(decimals)+BigInt((fraction+"0".repeat(decimals)).slice(0,decimals)||"0")).toString();
};
async function rpc(url:string,method:string,params:unknown[]){
 const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(25000)});
 const j:any=await r.json().catch(()=>null);
 if(!r.ok||!j||j.error)throw new Error(method+"_FAILED:"+(j?.error?.message??r.status));
 return j.result;
}
async function getFee(id:string){
 const r=await fetch(URL+"/rest/v1/creator_fee_revenue_ledger?id=eq."+encodeURIComponent(id)+"&select=id,chain,creator_fee_asset,token_address,fee_amount,fee_value_usd,collection_status,claim_tx_hash,launchpad_source,deposit_status,central_wallet_deposit_tx_hash&limit=1",{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"},signal:AbortSignal.timeout(15000)});
 const t=await r.text();if(!r.ok)throw new Error("CREATOR_FEE_LOOKUP_FAILED:"+t.slice(0,300));
 const rows=t?JSON.parse(t):[];return rows[0]??null;
}
async function solanaReceipt(signature:string,mint:string,expectedRaw:string){
 const [supply,tx]=await Promise.all([
  rpc(SOL_RPC,"getTokenSupply",[mint,{commitment:"finalized"}]),
  rpc(SOL_RPC,"getTransaction",[signature,{encoding:"jsonParsed",commitment:"finalized",maxSupportedTransactionVersion:0}])
 ]);
 if(!tx?.meta||tx.meta.err!==null||!tx.blockTime)throw new Error("SOLANA_FINALIZED_SUCCESS_TRANSACTION_REQUIRED");
 const decimals=Number(supply?.value?.decimals);
 if(!Number.isInteger(decimals)||decimals<0||decimals>18)throw new Error("SOLANA_TOKEN_DECIMALS_UNAVAILABLE");
 const delta=(balances:any[])=>balances.filter((x:any)=>x.mint===mint&&x.owner===SOL_WALLET).reduce((a:bigint,x:any)=>a+BigInt(x.uiTokenAmount?.amount??"0"),0n);
 const before=delta(tx.meta.preTokenBalances??[]),after=delta(tx.meta.postTokenBalances??[]);
 const actual=after-before;
 if(actual<=0n||actual.toString()!==expectedRaw)throw new Error("SOLANA_CENTRAL_WALLET_TOKEN_DELTA_DOES_NOT_MATCH_CLAIM");
 return {verifier:"independent_chain_receipt_verifier",chain:"solana",transaction_hash:signature,recipient:SOL_WALLET,token_address:mint,token_decimals:decimals,actual_amount_raw:actual.toString(),expected_amount_raw:expectedRaw,success:true,finalized:true,confirmations:1,slot:tx.slot,block_time:tx.blockTime,fee_payer:(tx.transaction?.message?.accountKeys??[]).find((x:any)=>x.signer)?.pubkey??null};
}
async function robinhoodReceipt(hash:string,token:string,expectedRaw:string){
 const [chain,receipt,tx,latest]=await Promise.all([
  rpc(RH_RPC,"eth_chainId",[]),rpc(RH_RPC,"eth_getTransactionReceipt",[hash]),
  rpc(RH_RPC,"eth_getTransactionByHash",[hash]),rpc(RH_RPC,"eth_blockNumber",[])
 ]);
 if(String(chain).toLowerCase()!=="0x1237")throw new Error("ROBINHOOD_CHAIN_ID_MISMATCH");
 if(!receipt||!tx||String(receipt.status).toLowerCase()!=="0x1")throw new Error("ROBINHOOD_SUCCESS_RECEIPT_REQUIRED");
 const confirmations=Number(BigInt(latest)-BigInt(receipt.blockNumber)+1n);
 if(confirmations<12)throw new Error("ROBINHOOD_12_CONFIRMATIONS_REQUIRED");
 const block=await rpc(RH_RPC,"eth_getBlockByNumber",[receipt.blockNumber,false]);
 if(!block?.timestamp)throw new Error("ROBINHOOD_BLOCK_TIMESTAMP_UNAVAILABLE");
 const decimals=Number(BigInt(await rpc(RH_RPC,"eth_call",[{to:token,data:"0x313ce567"}, "latest"])));
 if(!Number.isInteger(decimals)||decimals<0||decimals>36)throw new Error("ROBINHOOD_TOKEN_DECIMALS_UNAVAILABLE");
 let actual=0n;
 for(const log of receipt.logs??[]){
  if(String(log.address??"").toLowerCase()!==token.toLowerCase()||!Array.isArray(log.topics)||String(log.topics[0]).toLowerCase()!==TRANSFER_TOPIC)continue;
  const to="0x"+String(log.topics[2]??"").slice(-40).toLowerCase();
  if(to===RH_WALLET)actual+=BigInt(log.data??"0x0");
 }
 if(actual<=0n||actual.toString()!==expectedRaw)throw new Error("ROBINHOOD_CENTRAL_WALLET_TOKEN_TRANSFER_DOES_NOT_MATCH_CLAIM");
 return {verifier:"independent_chain_receipt_verifier",chain:"robinhood_chain",transaction_hash:hash,recipient:RH_WALLET,token_address:token.toLowerCase(),token_decimals:decimals,actual_amount_raw:actual.toString(),expected_amount_raw:expectedRaw,success:true,finalized:true,confirmations,block_number:String(BigInt(receipt.blockNumber)),block_time:Number(BigInt(block.timestamp)),sender:String(tx.from??"").toLowerCase()};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return reply({ok:false,error:"POST_ONLY"},405);
 if(!URL||!KEY)return reply({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 try{
  const body=await req.json().catch(()=>({}));
  const id=String(body?.creator_fee_id??""),hash=String(body?.deposit_tx_hash??"");
  if(!uuid(id)||!hash)return reply({ok:false,error:"CREATOR_FEE_ID_AND_CENTRAL_WALLET_DEPOSIT_TX_HASH_REQUIRED"},400);
  const fee=await getFee(id);if(!fee)return reply({ok:false,error:"CREATOR_FEE_RECORD_NOT_FOUND"},404);
  if(fee.deposit_status==="verified"&&fee.central_wallet_deposit_tx_hash===hash)return reply({ok:true,idempotent:true,decision:"DEPOSIT_ALREADY_VERIFIED_AMOUNT_ONLY",deposit_valuation_status:"pending",treasury_allocation_posted:false});
  if(fee.deposit_status!=="awaiting_central_deposit"||fee.collection_status!=="pending"||!fee.claim_tx_hash)return reply({ok:false,error:"CLAIMED_CREATOR_FEE_MUST_BE_PENDING_AND_AWAITING_CENTRAL_DEPOSIT"},409);
  const chain=String(fee.chain).toLowerCase(),token=String(fee.token_address);
  const expectedWallet=chain==="solana"?SOL_WALLET:RH_WALLET;
  if(chain==="solana"&&!isSolanaAddress(token))return reply({ok:false,error:"INVALID_SOLANA_CREATOR_FEE_MINT"},400);
  if(["robinhood","robinhood_chain","4663"].includes(chain)&&!isEvmAddress(token))return reply({ok:false,error:"INVALID_ROBINHOOD_CREATOR_FEE_TOKEN"},400);
  if(!["solana","robinhood","robinhood_chain","4663"].includes(chain))return reply({ok:false,error:"UNSUPPORTED_CREATOR_FEE_CHAIN"},400);
  const decimals=chain==="solana"?Number((await rpc(SOL_RPC,"getTokenSupply",[token,{commitment:"finalized"}]))?.value?.decimals):Number(BigInt(await rpc(RH_RPC,"eth_call",[{to:token,data:"0x313ce567"},"latest"])));
  const expectedRaw=decimalRaw(String(fee.fee_amount),decimals);
  const evidence=chain==="solana"?await solanaReceipt(hash,token,expectedRaw):await robinhoodReceipt(hash,token,expectedRaw);
  if(String(evidence.recipient).toLowerCase()!==expectedWallet.toLowerCase())throw new Error("CENTRAL_WALLET_RECIPIENT_MISMATCH");
  const result=await fetch(URL+"/rest/v1/rpc/finalize_verified_creator_fee_deposit",{method:"POST",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage"},body:JSON.stringify({p_creator_fee_id:id,p_deposit_tx_hash:hash,p_evidence:evidence}),signal:AbortSignal.timeout(20000)});
  const text=await result.text();let data:any=null;try{data=text?JSON.parse(text):null;}catch{data=text;}
  if(!result.ok||data?.ok!==true)return reply({ok:false,error:"VERIFIED_DEPOSIT_ACCOUNTING_FINALIZATION_FAILED",http_status:result.status,detail:data,receipt_evidence:evidence,funds_moved:false},502);
  return reply({ok:true,verifier:"creator-fee-central-deposit-verifier",version:1,decision:"CENTRAL_WALLET_DEPOSIT_AMOUNT_VERIFIED",creator_fee_id:id,receipt_evidence:evidence,treasury_finalization:data,deposit_value_verified:false,treasury_allocation_posted:false,read_only_on_chain:true,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false});
 }catch(e){return reply({ok:false,verifier:"creator-fee-central-deposit-verifier",version:1,error:e instanceof Error?e.message:String(e),signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false},502);}
});