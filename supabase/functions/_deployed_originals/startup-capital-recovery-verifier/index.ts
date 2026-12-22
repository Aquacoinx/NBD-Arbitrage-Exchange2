import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, parseAbi } from "npm:viem@2.21.54";
const URL=Deno.env.get("SUPABASE_URL")!, KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD"), JUP=Deno.env.get("JUPITER_API_KEY")??"";
const RH="https://rpc.mainnet.chain.robinhood.com", SOL="https://api.mainnet-beta.solana.com";
const RW="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa", SW="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx", USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v", WSOL="So11111111111111111111111111111111111111112";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690", USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168", CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const TOPIC="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const abi=parseAbi(["function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function realQuoteReserve() view returns(uint256)"]);
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"GET,POST,OPTIONS"};
async function rpc(url:string,method:string,params:unknown[]){const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const j:any=await r.json();if(!r.ok||j.error)throw new Error(j.error?.message??method+" failed");return j.result;}
async function db(path:string,method="GET",body?:unknown){const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="return=representation";}const r=await fetch(new URL("/rest/v1/"+path,URL),{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const t=await r.text();if(!r.ok)throw new Error("Database error: "+t.slice(0,300));return t?JSON.parse(t):null;}
function raw(s:string,d:number){if(!/^\d+(\.\d+)?$/.test(s))throw new Error("Invalid token amount");const [w,f=""]=s.split(".");if(f.length>d)throw new Error("Too many token decimals");return BigInt(w)*10n**BigInt(d)+BigInt((f+"0".repeat(d)).slice(0,d)||"0");}
function units(n:bigint,d:number){const b=10n**BigInt(d),w=n/b,f=(n%b).toString().padStart(d,"0").replace(/0+$/,"");return f?w+"."+f:w.toString();}
async function verifyChain(row:any,hash:string){
 if(row.chain==="robinhood"){
  const [chain,receipt,tx]=await Promise.all([rpc(RH,"eth_chainId",[]),rpc(RH,"eth_getTransactionReceipt",[hash]),rpc(RH,"eth_getTransactionByHash",[hash])]);
  if(BigInt(chain)!==4663n||!receipt||!tx||BigInt(receipt.status)!==1n)throw new Error("Robinhood transaction is missing, failed, or wrong chain");
  let got=0n,dec=18;
  if(row.token_address==="native"){if(String(tx.to??"").toLowerCase()!==RW)throw new Error("Native transfer recipient mismatch");got=BigInt(tx.value??"0x0");}
  else {dec=Number(BigInt(await rpc(RH,"eth_call",[{to:row.token_address,data:"0x313ce567"},"latest"])));if(!Number.isInteger(dec)||dec<0||dec>36)throw new Error("Invalid token decimals");for(const l of receipt.logs??[])if(String(l.address).toLowerCase()===row.token_address.toLowerCase()&&String(l.topics?.[0]).toLowerCase()===TOPIC&&String(l.topics?.[2]??"").slice(-40).toLowerCase()===RW.slice(2))got+=BigInt(l.data);}
  const expected=raw(String(row.token_amount),dec);if(got<expected||got<=0n)throw new Error("Verified incoming amount is below expected amount");
  return {decimals:dec,received_raw:got.toString(),expected_raw:expected.toString(),block:String(BigInt(receipt.blockNumber)),chain_id:4663};
 }
 const tx:any=await rpc(SOL,"getTransaction",[hash,{encoding:"jsonParsed",commitment:"confirmed",maxSupportedTransactionVersion:0}]);
 if(!tx||tx.meta?.err)throw new Error("Solana transaction missing, unconfirmed, or failed");
 const posts=(tx.meta?.postTokenBalances??[]).filter((x:any)=>x.mint===row.token_address&&x.owner===SW), pres=(tx.meta?.preTokenBalances??[]).filter((x:any)=>x.mint===row.token_address&&x.owner===SW);
 if(!posts.length)throw new Error("No matching token balance owned by central wallet");
 const dec=Number(posts[0].uiTokenAmount.decimals), post=posts.reduce((n:bigint,x:any)=>n+BigInt(x.uiTokenAmount.amount),0n), pre=pres.reduce((n:bigint,x:any)=>n+BigInt(x.uiTokenAmount.amount),0n), got=post-pre, expected=raw(String(row.token_amount),dec);
 if(got<expected||got<=0n)throw new Error("Verified incoming token amount is below expected amount");
 return {decimals:dec,received_raw:got.toString(),expected_raw:expected.toString(),slot:String(tx.slot)};
}
async function solVal(mint:string,amount:string){
 const u=new URL("https://api.jup.ag/swap/v2/order");for(const [k,v] of Object.entries({inputMint:mint,outputMint:USDC,amount,taker:SW,maxSupportedTransactionVersion:"0"}))u.searchParams.set(k,v);
 const headers:Record<string,string>={};if(JUP)headers["x-api-key"]=JUP;
 const r=await fetch(u,{headers,signal:AbortSignal.timeout(20000)}),q:any=await r.json();if(!r.ok||!q.outAmount||!q.transaction||!q.requestId||q.priceImpactPct==null)throw new Error("Jupiter did not provide a complete executable sell order");
 if(Number(q.priceImpactPct)>1||Number(q.priceImpactPct)<0)throw new Error("Sell quote price impact exceeds 1%");
 const sim=await rpc(SOL,"simulateTransaction",[q.transaction,{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true}]);if(sim?.value?.err!==null)throw new Error("Unsigned sell transaction simulation failed");
 const bytes=Uint8Array.from(atob(q.transaction),c=>c.charCodeAt(0));let o=0,shift=0,count=0;for(let i=0;i<3;i++){const z=bytes[o++];count|=(z&127)<<shift;if(!(z&128))break;shift+=7;}const message=btoa(Array.from(bytes.slice(o+count*64)).map(x=>String.fromCharCode(x)).join(""));
 const fee=await rpc(SOL,"getFeeForMessage",[message,{commitment:"confirmed"}]);if(fee?.value==null)throw new Error("Could not verify Solana network fee");
 const pr=await fetch("https://api.jup.ag/price/v3?ids="+WSOL,{headers,signal:AbortSignal.timeout(10000)});const pj:any=await pr.json(),solUsd=Number(pj?.[WSOL]?.usdPrice??pj?.data?.[WSOL]?.usdPrice??0);if(!Number.isFinite(solUsd)||solUsd<=0)throw new Error("Could not value Solana network fee");
 const gross=Number(q.outAmount)/1e6,feeUsd=Number(fee.value)/1e9*solUsd,net=gross-feeUsd;if(!Number.isFinite(net)||net<=0)throw new Error("Net sell proceeds are not positive");
 return {value_usd:net,source:"jupiter_swap_v2_simulated_exact_sell_net_usdc",evidence:{request_id:q.requestId,input_mint:mint,input_raw:amount,output_raw:String(q.outAmount),gross_usdc:gross,price_impact_pct:Number(q.priceImpactPct),network_fee_lamports:String(fee.value),network_fee_usd:feeUsd,net_usdc:net,simulation_units:sim?.value?.unitsConsumed??null,quoted_at:new Date().toISOString()}};
}
async function nbbVal(amount:bigint){
 const data=encodeFunctionData({abi,functionName:"sell",args:[amount,0n,RW]}),tx={from:RW,to:CURVE,data,value:"0x0"};
 const [out,gas,gp,reserve,bal,price]=await Promise.all([rpc(RH,"eth_call",[tx,"latest"]),rpc(RH,"eth_estimateGas",[tx]),rpc(RH,"eth_gasPrice",[]),rpc(RH,"eth_call",[{to:CURVE,data:encodeFunctionData({abi,functionName:"realQuoteReserve"})},"latest"]),rpc(RH,"eth_call",[{to:USDG,data:"0x70a08231"+CURVE.slice(2).padStart(64,"0")},"latest"]),fetch("https://api.crius.sh/v1/robinhood/token/"+USDG+"/price").then(x=>x.json())]);
 const d:any=price.data,usd=Number(d?.usd),ethUsd=Number(d?.eth_usd??(Number(d?.eth)>0?usd/Number(d.eth):0));if(price.meta?.lag_ms>15000||d?.confidence!=="high"||d?.thin_liquidity!==false||!Number.isFinite(usd)||usd<=0||!Number.isFinite(ethUsd)||ethUsd<=0)throw new Error("USDG/ETH valuation failed freshness or liquidity checks");
 const outN=BigInt(out);if(outN>BigInt(reserve)||outN>BigInt(bal))throw new Error("Pons sell quote exceeds available payout capacity");
 const gasUsd=Number(BigInt(gas)*BigInt(gp))/1e18*ethUsd, gross=Number(outN)/1e6*usd,net=gross-gasUsd;if(!Number.isFinite(net)||net<=0)throw new Error("Net NBB sell proceeds are not positive");
 return {value_usd:net,source:"pons_exact_nbb_sell_eth_call_net_usdg",evidence:{input_raw:amount.toString(),output_usdg_raw:outN.toString(),gross_usd:gross,gas_units:String(gas),gas_price_wei:String(gp),gas_usd:gasUsd,net_usd:net,price_evidence:price.data,quoted_at:new Date().toISOString()}};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET"&&req.method!=="POST")return new Response(JSON.stringify({ok:false,error:"GET or POST required"}),{status:405,headers:H});
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return new Response(JSON.stringify({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"}),{status:401,headers:H});
 try{
  if(req.method==="GET"){const rows=await db("startup_capital_recovery_proofs?select=id,cycle_key,chain,token_symbol,token_address,token_amount,tx_hash,verification_status,created_at&order=created_at.desc&limit=100");return new Response(JSON.stringify({ok:true,pending_and_recent_proofs:rows,trading_enabled:false,transfers_enabled:false}),{headers:H});}
  const b=await req.json();
  if(b.action==="record_recovery"){
   const chain=String(b.chain??"").toLowerCase(),address=String(b.token_address??"").trim(),symbol=String(b.token_symbol??"").trim(),amount=String(b.token_amount??""),cycle=String(b.cycle_key??"").trim(),hash=String(b.tx_hash??"").trim();
   if(!["solana","robinhood"].includes(chain)||!cycle||!symbol||!hash||hash.length>128)throw new Error("Required fields: chain, cycle_key, token_symbol, token_address, token_amount and tx_hash");
   if(chain==="solana"&&!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address))throw new Error("Invalid Solana mint");
   if(chain==="robinhood"&&address!=="native"&&!/^0x[0-9a-fA-F]{40}$/.test(address))throw new Error("Invalid Robinhood token address");
   if(!/^\d+(\.\d+)?$/.test(amount)||Number(amount)<=0)throw new Error("Invalid positive token amount");
   const wallet=chain==="solana"?SW:RW;
   const inserted=await db("startup_capital_recovery_proofs?on_conflict=chain,tx_hash","POST",{cycle_key:cycle,chain,token_symbol:symbol,token_address:address,token_amount:amount,central_wallet_address:wallet,tx_hash:hash,verified_value_usd:0,verification_status:"pending",evidence:{submitted_at:new Date().toISOString()}});
   if(!Array.isArray(inserted)||inserted.length!==1)throw new Error("Recovery proof could not be recorded; transaction may already exist");
   return new Response(JSON.stringify({ok:true,proof:inserted[0],next_step:"Run verify_recovery for this proof ID",trading_enabled:false,transfers_enabled:false}),{headers:H});
  }
  if(b.action==="verify_recovery"){
   const id=String(b.proof_id??"");if(!/^[0-9a-fA-F-]{36}$/.test(id))throw new Error("Valid proof_id required");
   const rows=await db("startup_capital_recovery_proofs?id=eq."+encodeURIComponent(id)+"&select=*");if(!Array.isArray(rows)||rows.length!==1)throw new Error("Recovery proof not found");
   const row=rows[0];if(row.verification_status==="verified"&&row.valuation_expires_at&&Date.parse(row.valuation_expires_at)>Date.now())return new Response(JSON.stringify({ok:true,idempotent_replay:true,proof:row}),{headers:H});
   const chainEvidence=await verifyChain(row,row.tx_hash);
   let valuation:any;
   if(row.chain==="solana"&&row.token_address===NBD)valuation=await solVal(NBD,chainEvidence.received_raw);
   else if(row.chain==="robinhood"&&row.token_address.toLowerCase()===NBB.toLowerCase()&&chainEvidence.decimals===18)valuation=await nbbVal(BigInt(chainEvidence.received_raw));
   else throw new Error("Incoming transfer is confirmed, but this token has no independently verified sell route yet; proof remains unvalued and cannot replenish capital");
   const now=new Date(),expires=new Date(now.getTime()+30000);
   const evidence={chain_verification:chainEvidence,valuation:valuation.evidence,amount_valued_raw:chainEvidence.received_raw,valuation_is_for_new_transfer_only:true};
   const updated=await db("startup_capital_recovery_proofs?id=eq."+encodeURIComponent(id),"PATCH",{token_amount:units(BigInt(chainEvidence.received_raw),chainEvidence.decimals),verified_value_usd:valuation.value_usd,verification_status:"verified",verification_source:"independent_chain_receipt_verifier",valuation_source:valuation.source,evidence,chain_verified_at:now.toISOString(),valuation_verified_at:now.toISOString(),valuation_expires_at:expires.toISOString(),updated_at:now.toISOString()});
   if(!Array.isArray(updated)||updated.length!==1)throw new Error("Proof verification update failed");
   return new Response(JSON.stringify({ok:true,proof:updated[0],valuation_usd:valuation.value_usd,valuation_expires_at:expires.toISOString(),next_step:"Post this proof to the startup capital ledger using post_startup_capital_return",trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false}),{headers:H});
  }
  if(b.action==="post_recovery"){
   const id=String(b.proof_id??"");if(!/^[0-9a-fA-F-]{36}$/.test(id))throw new Error("Valid proof_id required");
   const event=String(b.event_type??"principal_returned");if(!["principal_returned","capital_replenished"].includes(event))throw new Error("Invalid recovery event type");
   const idem=String(b.idempotency_key??("recovery:"+id+":"+event));if(!idem.trim()||idem.length>200)throw new Error("Valid idempotency_key required");
   const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","accept-profile":"arbitrage","content-profile":"arbitrage"};
   const rr=await fetch(new URL("/rest/v1/rpc/post_startup_capital_return",URL),{method:"POST",headers:h,body:JSON.stringify({p_proof_id:id,p_idempotency_key:idem,p_event_type:event}),signal:AbortSignal.timeout(20000)});
   const rawResult=await rr.text();if(!rr.ok)throw new Error("Capital ledger RPC failed: "+rawResult.slice(0,300));
   const result=rawResult?JSON.parse(rawResult):null;
   return new Response(JSON.stringify({ok:result?.ok===true,ledger_result:result,trading_enabled:false,transfers_enabled:false,payouts_enabled:false}),{status:result?.ok===true?200:409,headers:H});
  }
  throw new Error("Unsupported action");
 }catch(e){return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e),trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false}),{status:400,headers:H});}
});