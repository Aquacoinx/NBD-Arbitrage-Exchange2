import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN = Deno.env.get("NBD_ADMIN_PASSWORD");
const RH_RPC="https://rpc.mainnet.chain.robinhood.com";
const SOL_RPC="https://api.mainnet-beta.solana.com";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const TOPIC="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"GET,POST,OPTIONS"};
async function rpc(url:string,method:string,params:unknown[]){const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const j:any=await r.json();if(!r.ok||j.error)throw new Error(j.error?.message??method+" RPC failed");return j.result;}
function rawAmount(s:string,d:number){if(!/^\d+(\.\d+)?$/.test(s))throw new Error("Invalid token amount");const [w,f=""]=s.split(".");if(f.length>d)throw new Error("Token amount has excess decimals");return BigInt(w)*10n**BigInt(d)+BigInt((f+"0".repeat(d)).slice(0,d)||"0");}
async function rest(path:string,method="GET",body?:unknown,profile="arbitrage"){const u=new URL("/rest/v1/"+path,SUPABASE_URL);const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":profile};if(body!==undefined){h["content-type"]="application/json";h["content-profile"]=profile;h.prefer="return=representation";}const r=await fetch(u,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body)});const t=await r.text();if(!r.ok)throw new Error("Database request failed: "+t.slice(0,300));return t?JSON.parse(t):null;}
async function verify(row:any,txHash:string){
 if(row.chain==="robinhood"){
  const [chain,receipt,tx]=await Promise.all([rpc(RH_RPC,"eth_chainId",[]),rpc(RH_RPC,"eth_getTransactionReceipt",[txHash]),rpc(RH_RPC,"eth_getTransactionByHash",[txHash])]);
  if(BigInt(chain)!==4663n)throw new Error("Robinhood RPC chain ID mismatch");
  if(!receipt||!tx||BigInt(receipt.status)!==1n)throw new Error("Transaction missing, pending, or failed");
  let received=0n,decimals=18;
  if(row.token_address==="native"||row.token_address.toLowerCase()==="0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"){
   if(String(tx.to??"").toLowerCase()!==RH_WALLET.toLowerCase())throw new Error("Native transfer did not go to central wallet");
   received=BigInt(tx.value??"0x0");
  }else{
   decimals=Number(BigInt(await rpc(RH_RPC,"eth_call",[{to:row.token_address,data:"0x313ce567"},"latest"])));
   for(const l of receipt.logs??[]){if(String(l.address).toLowerCase()!==row.token_address.toLowerCase()||String(l.topics?.[0]).toLowerCase()!==TOPIC)continue;if(String(l.topics?.[2]??"").slice(-40).toLowerCase()===RH_WALLET.slice(2).toLowerCase())received+=BigInt(l.data);}
  }
  const expected=rawAmount(String(row.token_amount),decimals);if(received<expected)throw new Error("Central wallet received less than the recorded amount");
  return {chain_id:4663,central_wallet:RH_WALLET,received_raw:received.toString(),expected_raw:expected.toString(),decimals,block:String(BigInt(receipt.blockNumber))};
 }
 const tx:any=await rpc(SOL_RPC,"getTransaction",[txHash,{encoding:"jsonParsed",commitment:"confirmed",maxSupportedTransactionVersion:0}]);
 if(!tx||tx.meta?.err)throw new Error("Solana transaction not found, unconfirmed, or failed");
 const posts=(tx.meta?.postTokenBalances??[]).filter((b:any)=>b.mint===row.token_address&&b.owner===SOL_WALLET);
 if(!posts.length)throw new Error("No matching central-wallet token balance in transaction");
 const decimals=Number(posts[0].uiTokenAmount.decimals);
 const post=posts.reduce((n:bigint,b:any)=>n+BigInt(b.uiTokenAmount.amount),0n);
 const pres=(tx.meta?.preTokenBalances??[]).filter((b:any)=>b.mint===row.token_address&&b.owner===SOL_WALLET);
 const pre=pres.reduce((n:bigint,b:any)=>n+BigInt(b.uiTokenAmount.amount),0n);
 const received=post-pre,expected=rawAmount(String(row.token_amount),decimals);
 if(received<=0n||received<expected)throw new Error("Central wallet did not receive the recorded token amount");
 return {chain:"solana",central_wallet:SOL_WALLET,mint:row.token_address,received_raw:received.toString(),expected_raw:expected.toString(),decimals,slot:String(tx.slot)};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET"&&req.method!=="POST")return new Response(JSON.stringify({ok:false,error:"GET or POST required"}),{status:405,headers:H});
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return new Response(JSON.stringify({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"}),{status:401,headers:H});
 try{
  if(req.method==="GET"){
   const rows=await rest("central_wallet_funding_status?select=*");
   const deposits=await rest("central_wallet_funding_deposits?select=id,chain,token_symbol,token_amount,value_usd,deposit_status,deposit_tx_hash,created_at,verified_at&order=created_at.desc&limit=100");
   return new Response(JSON.stringify({ok:true,funding:rows?.[0]??null,deposits,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,payout_enabled:false}),{headers:H});
  }
  const b=await req.json();
  if(b.action==="record_deposit"){
   const chain=String(b.chain??"").toLowerCase();
   if(!["solana","robinhood"].includes(chain))throw new Error("chain must be solana or robinhood");
   const token=String(b.token_address??"").trim();
   const symbol=String(b.token_symbol??"").trim();
   const amount=String(b.token_amount??"");
   const value=0; // USD value is never accepted from the admin; independent valuation is a separate step.
   const key=String(b.idempotency_key??"").trim();
   if(!token||!symbol||!key)throw new Error("Token address, symbol and idempotency key are required");
   if(chain==="solana" ? !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token) : !(token==="native" || /^0x[0-9a-fA-F]{40}$/.test(token)))throw new Error("Token address format does not match selected chain");
   if(!/^\\d+(\\.\\d+)?$/.test(amount) || Number(amount)<=0)throw new Error("Invalid positive token amount");
   const wallet=chain==="solana"?SOL_WALLET:RH_WALLET;
   const payload={idempotency_key:key,chain,token_symbol:symbol,token_address:token,token_amount:amount,value_usd:value,valuation_status:"pending",central_wallet_address:wallet,deposit_status:"awaiting_verification"};
   const rows=await rest("central_wallet_funding_deposits?on_conflict=idempotency_key","POST",payload);
   if(!Array.isArray(rows)||rows.length!==1)throw new Error("Deposit record not created");
   return new Response(JSON.stringify({ok:true,deposit:rows[0],next_step:"Verify the central-wallet deposit transaction.",trading_enabled:false,payout_enabled:false}),{headers:H});
  }
  if(b.action==="verify_deposit"){
   const id=String(b.deposit_id??"");const txHash=String(b.deposit_tx_hash??"");
   if(!/^[0-9a-fA-F-]{36}$/.test(id)||!txHash||txHash.length>128)throw new Error("Valid deposit_id and transaction hash/signature required");
   const rows=await rest("central_wallet_funding_deposits?id=eq."+encodeURIComponent(id)+"&select=*");
   if(!Array.isArray(rows)||rows.length!==1)throw new Error("Deposit record not found");
   const row=rows[0];
   if(row.deposit_status==="verified"){if(row.deposit_tx_hash===txHash)return new Response(JSON.stringify({ok:true,idempotent_replay:true,deposit_status:"verified"}),{headers:H});throw new Error("Deposit already verified against another transaction");}
   const verification=await verify(row,txHash);
   const updated=await rest("central_wallet_funding_deposits?id=eq."+encodeURIComponent(id),"PATCH",{deposit_tx_hash:txHash,deposit_status:"verified",verification_source:"independent_chain_receipt_verifier",verified_at:new Date().toISOString(),updated_at:new Date().toISOString()});
   if(!Array.isArray(updated)||updated.length!==1)throw new Error("Deposit verification update failed or transaction already credited");
   return new Response(JSON.stringify({ok:true,deposit:updated[0],verification,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,payout_enabled:false}),{headers:H});
  }
  throw new Error("Unsupported action");
 }catch(e){return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e),trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,payout_enabled:false}),{status:400,headers:H});}
});