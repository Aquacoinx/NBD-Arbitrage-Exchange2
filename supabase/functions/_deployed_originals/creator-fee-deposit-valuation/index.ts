import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, parseAbi } from "npm:viem@2.21.54";
const URL=Deno.env.get("SUPABASE_URL")!;
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")!;
const RPC="https://api.mainnet-beta.solana.com";
const RH_RPC="https://rpc.mainnet.chain.robinhood.com";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const PONS_ABI=parseAbi(["function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function realQuoteReserve() view returns(uint256)"]);
const ERC20_ABI=parseAbi(["function allowance(address owner,address spender) view returns(uint256)"]);

const WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const WSOL="So11111111111111111111111111111111111111112";
const JUP_KEY=Deno.env.get("JUPITER_API_KEY")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const out=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
async function rpc(method:string,params:unknown[]){const r=await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const j:any=await r.json();if(!r.ok||j.error)throw new Error(j.error?.message??method+" failed");return j.result;}
async function rhRpc(method:string,params:unknown[]){const r=await fetch(RH_RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const j:any=await r.json();if(!r.ok||j.error)throw new Error(j.error?.message??method+" failed");return j.result;}
async function load(id:string){const u=new URL("/rest/v1/creator_fee_revenue_ledger",URL);u.searchParams.set("id","eq."+id);u.searchParams.set("select","*");const r=await fetch(u,{headers:{apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"}});if(!r.ok)throw new Error("Ledger read failed");const a=await r.json();if(!Array.isArray(a)||a.length!==1)throw new Error("Ledger record not found");return a[0];}
async function patch(id:string,v:Record<string,unknown>){const u=new URL("/rest/v1/creator_fee_revenue_ledger",URL);u.searchParams.set("id","eq."+id);const r=await fetch(u,{method:"PATCH",headers:{apikey:KEY,authorization:"Bearer "+KEY,"content-type":"application/json","content-profile":"arbitrage",prefer:"return=representation"},body:JSON.stringify(v)});const a=await r.json().catch(()=>[]);if(!r.ok||!Array.isArray(a)||a.length!==1)throw new Error("Valuation ledger update failed");return a[0];}
async function jupiterNbdValue(raw:string){
 const u=new URL("https://api.jup.ag/swap/v2/order");u.searchParams.set("inputMint",NBD);u.searchParams.set("outputMint",USDC);u.searchParams.set("amount",raw);u.searchParams.set("taker",WALLET);u.searchParams.set("maxSupportedTransactionVersion","0");
 const headers:Record<string,string>={};if(JUP_KEY)headers["x-api-key"]=JUP_KEY;
 const r=await fetch(u,{headers,signal:AbortSignal.timeout(20000)});const q:any=await r.json().catch(()=>({}));
 if(!r.ok||!q.outAmount||typeof q.transaction!=="string"||!q.transaction||!q.requestId)throw new Error("Full-size Jupiter NBD sell order unavailable: "+String(q.errorMessage??q.message??r.status));
 const sim:any=await rpc("simulateTransaction",[q.transaction,{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true,innerInstructions:false}]);
 if(sim?.value?.err!==null)throw new Error("Unsigned Jupiter NBD sell simulation failed: "+JSON.stringify(sim?.value?.err));
 const bin=atob(q.transaction);const bytes=Uint8Array.from(bin,c=>c.charCodeAt(0));let o=0,shift=0,sigs=0;for(let i=0;i<3;i++){const b=bytes[o++];sigs|=(b&127)<<shift;if(!(b&128))break;shift+=7;}const start=o+sigs*64;const msg=btoa(Array.from(bytes.slice(start)).map(c=>String.fromCharCode(c)).join(""));
 const fee:any=await rpc("getFeeForMessage",[msg,{commitment:"confirmed"}]);if(fee?.value==null)throw new Error("Solana network fee estimate unavailable");
 const priceResp=await fetch("https://api.jup.ag/price/v3?ids="+WSOL,{headers:JUP_KEY?{"x-api-key":JUP_KEY}:{},signal:AbortSignal.timeout(12000)});const price:any=await priceResp.json();const solUsd=Number(price?.[WSOL]?.usdPrice??price?.data?.[WSOL]?.usdPrice??0);if(!Number.isFinite(solUsd)||solUsd<=0)throw new Error("Fresh SOL/USD fee valuation unavailable");
 const gross=Number(BigInt(q.outAmount))/1e6;const feeUsd=Number(fee.value)/1e9*solUsd;const net=gross-feeUsd;if(!Number.isFinite(net)||net<=0)throw new Error("NBD net liquidation value is not positive after network fee");
 return {net_usd:net,source:"independent_jupiter_swap_v2_exact_in_simulated_net_usdc",evidence:{provider:"Jupiter Swap API v2",input_mint:NBD,input_raw:raw,output_mint:USDC,output_raw:String(q.outAmount),gross_usdc:gross,network_fee_lamports:String(fee.value),network_fee_usd:feeUsd,net_usd:net,simulation_ok:true,simulation_units:sim?.value?.unitsConsumed??null,request_id:q.requestId,unsigned_order:true,quoted_at:new Date().toISOString()}};
}
async function criusPrice(address:string){
 const r=await fetch("https://api.crius.sh/v1/robinhood/token/"+address+"/price",{signal:AbortSignal.timeout(12000)});
 const j:any=await r.json().catch(()=>({}));
 if(!r.ok||!j.data)throw new Error("Crius token valuation unavailable");
 const d=j.data,usd=Number(d.usd),eth=Number(d.eth??0);
 if(d.confidence!=="high"||d.thin_liquidity!==false||!Number.isFinite(usd)||usd<=0||Number(j.meta?.lag_ms??999999)>15000)throw new Error("Crius price failed confidence, liquidity or freshness gate");
 const ethUsd=Number(d.eth_usd??(eth>0?usd/eth:0));
 if(!Number.isFinite(ethUsd)||ethUsd<=0)throw new Error("Crius did not provide a usable ETH/USD reference");
 return {usd,eth_usd:ethUsd,confidence:d.confidence,thin_liquidity:d.thin_liquidity,quote_liquidity_usd:Number(d.quote_liquidity_usd??0),source_pool:d.source_pool??null,block:j.meta?.block??null,lag_ms:j.meta?.lag_ms??null};
}
async function nbbDepositValue(raw:bigint){
 const allowanceRaw=await rhRpc("eth_call",[{to:NBB,data:encodeFunctionData({abi:ERC20_ABI,functionName:"allowance",args:[RH_WALLET,CURVE]})},"latest"]);
 const allowance=BigInt(allowanceRaw);
 if(allowance<raw)throw new Error("NBB deposit exceeds existing Pons allowance; no approval will be requested");
 const tx={from:RH_WALLET,to:CURVE,data:encodeFunctionData({abi:PONS_ABI,functionName:"sell",args:[raw,0n,RH_WALLET]}),value:"0x0"};
 const [out,gas,gasPrice,reserve,balance,price]=await Promise.all([
  rhRpc("eth_call",[tx,"latest"]),rhRpc("eth_estimateGas",[tx]),rhRpc("eth_gasPrice",[]),
  rhRpc("eth_call",[{to:CURVE,data:encodeFunctionData({abi:PONS_ABI,functionName:"realQuoteReserve"})},"latest"]),
  rhRpc("eth_call",[{to:USDG,data:"0x70a08231"+CURVE.slice(2).padStart(64,"0")},"latest"]),
  criusPrice(USDG)
 ]);
 const outRaw=BigInt(out),capacity=BigInt(reserve)<BigInt(balance)?BigInt(reserve):BigInt(balance);
 if(outRaw<=0n||outRaw>capacity)throw new Error("Pons USDG payout capacity does not cover full NBB deposit quote");
 const ethUsd=Number(price.eth_usd??0);if(!Number.isFinite(ethUsd)||ethUsd<=0)throw new Error("Fresh ETH/USD gas valuation unavailable");
 const gasWei=BigInt(gas)*BigInt(gasPrice),gasUsd=Number(gasWei)/1e18*ethUsd;
 const gross=Number(outRaw)/1e6*price.usd,net=gross-gasUsd;
 if(!Number.isFinite(net)||net<=0)throw new Error("NBB net sell value is not positive after gas");
 return {net_usd:net,source:"independent_pons_nbb_full_deposit_eth_call_net_usdg",evidence:{provider:"Pons sell eth_call + eth_estimateGas",input_nbb_raw:raw.toString(),output_usdg_raw:outRaw.toString(),gross_usd:gross,estimated_gas_units:String(gas),gas_price_wei:String(gasPrice),estimated_gas_usd:gasUsd,net_usd:net,allowance_raw:allowance.toString(),payout_capacity_usdg_raw:capacity.toString(),usdg_price:price,unsigned_call_only:true,quoted_at:new Date().toISOString()}};
}
function rawAmount(s:string,d:number){if(!/^\d+(\.\d+)?$/.test(s))throw new Error("Invalid recorded amount");const [w,f=""]=s.split(".");if(f.length>d)throw new Error("Amount precision exceeds token decimals");return BigInt(w)*10n**BigInt(d)+BigInt((f+"0".repeat(d)).slice(0,d)||"0");}
Deno.serve(async(req:Request)=>{if(req.method==="OPTIONS")return new Response("ok",{headers:H});if(req.method!=="POST")return out({ok:false,error:"POST_required",read_only_quotes:true},405);if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return out({ok:false,error:"Admin_authentication_failed"},401);try{
 if(!URL||!KEY)throw new Error("Supabase configuration unavailable");
 const body=await req.json();const id=String(body?.ledger_id??"");if(!/^[0-9a-fA-F-]{36}$/.test(id))throw new Error("Valid ledger_id required");
 const row=await load(id);
 if(row.deposit_status!=="verified"||!row.deposit_verified_at||!row.central_wallet_deposit_tx_hash)throw new Error("Only independently verified central-wallet deposits can be valued");
 if(["independent_verified_usdc_deposit_face_value","independent_jupiter_swap_v2_exact_in_simulated_net_usdc","independent_pons_nbb_full_deposit_eth_call_net_usdg"].includes(String(row.valuation_source)))return out({ok:true,idempotent_replay:true,valuation_source:row.valuation_source,fee_value_usd:String(row.fee_value_usd),read_only_quotes:true,funds_moved:false});
 const chain=String(row.chain).toLowerCase();const mint=String(row.token_address);
 if((chain==="robinhood_chain"||chain==="robinhood")&&mint.toLowerCase()===NBB.toLowerCase()){
  const txHash=String(row.central_wallet_deposit_tx_hash);
  const [chainId,receipt,tx]=await Promise.all([rhRpc("eth_chainId",[]),rhRpc("eth_getTransactionReceipt",[txHash]),rhRpc("eth_getTransactionByHash",[txHash])]);
  if(BigInt(chainId)!==4663n)throw new Error("RPC chain ID is not Robinhood Chain 4663");
  if(!receipt||!tx||BigInt(receipt.status)!==1n)throw new Error("Robinhood NBB deposit transaction is missing or failed");
  const topic="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const wallet=RH_WALLET.slice(2).toLowerCase();
  const logs=(receipt.logs??[]).filter((l:any)=>String(l.address).toLowerCase()===NBB.toLowerCase()&&String(l.topics?.[0]).toLowerCase()===topic&&String(l.topics?.[2]??"").slice(-40).toLowerCase()===wallet);
  const received=logs.reduce((v:bigint,l:any)=>v+BigInt(l.data),0n),expected=rawAmount(String(row.fee_amount),18);
  if(received<=0n||received<expected)throw new Error("Verified Robinhood NBB transfer logs do not cover recorded deposit amount");
  const q=await nbbDepositValue(received),usd=q.net_usd;
  const updated=await patch(id,{fee_value_usd:usd.toFixed(6),valuation_source:q.source,allocation_bps:7000,reserve_allocation_usd:(usd*.70).toFixed(6),platform_retained_usd:(usd*.30).toFixed(6)});
  return out({ok:true,valuator:"creator_fee_deposit_independent_valuation",version:3,ledger_id:id,deposit_status:"verified",valuation_status:"verified",valuation_source:q.source,received_token_amount:Number(received)/1e18,fee_value_usd:usd.toFixed(6),startup_capital_recovery_allocation_usd:(usd*.70).toFixed(6),additional_working_capital_allocation_usd:(usd*.30).toFixed(6),evidence:{chain:"robinhood",chain_id:4663,token:NBB,transaction_hash:txHash,block_number:String(BigInt(receipt.blockNumber)),central_wallet:RH_WALLET,received_raw:received.toString(),expected_raw:expected.toString(),valuation:q.evidence},ledger_updated:Array.isArray(updated)&&updated.length===1,read_only_quotes:true,funds_moved:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,signing_enabled:false,broadcasting_enabled:false});
 }
 if(chain!=="solana"||![USDC,NBD].includes(mint))return out({ok:false,status:"valuation_pending",reason:"Supported deposits: Solana USDC/NBD and Robinhood NBB only. Other assets remain unvalued.",chain:row.chain,token_address:row.token_address,read_only_quotes:true,valuation_credit_usd:0,funds_moved:false},200);
 
 const tx:any=await rpc("getTransaction",[row.central_wallet_deposit_tx_hash,{encoding:"jsonParsed",commitment:"confirmed",maxSupportedTransactionVersion:0}]);
 if(!tx||tx.meta?.err)throw new Error("Deposit transaction is missing, unconfirmed or failed");
 const mint=String(row.token_address);
 const post=(tx.meta?.postTokenBalances??[]).filter((b:any)=>b.mint===mint&&b.owner===WALLET);
 const pre=(tx.meta?.preTokenBalances??[]).filter((b:any)=>b.mint===mint&&b.owner===WALLET);
 if(!post.length)throw new Error("USDC destination balance evidence is missing");
 const decimals=Number(post[0].uiTokenAmount.decimals);if((mint===USDC&&decimals!==6)||(mint===NBD&&decimals!==6))throw new Error("Unexpected token decimals for supported mint");
 const postRaw=post.reduce((s:bigint,b:any)=>s+BigInt(b.uiTokenAmount.amount),0n);
 const preRaw=pre.reduce((s:bigint,b:any)=>s+BigInt(b.uiTokenAmount.amount),0n);
 const received=postRaw-preRaw;const expected=rawAmount(String(row.fee_amount),decimals);
 if(received<=0n||received<expected)throw new Error("Confirmed USDC deposit is below recorded fee amount");
 let usd:number;let source:string;let quoteEvidence:Record<string,unknown>;
 if(mint===USDC){usd=Number(received)/1e6;source="independent_verified_usdc_deposit_face_value";quoteEvidence={method:"verified USDC direct settlement face value",gross_usdc:usd};}
 else {const q=await jupiterNbdValue(received.toString());usd=q.net_usd;source=q.source;quoteEvidence=q.evidence;}
 if(!Number.isFinite(usd)||usd<=0)throw new Error("Independent deposit valuation is not positive");
 const updated=await patch(id,{fee_value_usd:usd.toFixed(6),valuation_source:source,allocation_bps:7000,reserve_allocation_usd:(usd*.70).toFixed(6),platform_retained_usd:(usd*.30).toFixed(6)});
 return out({ok:true,valuator:"creator_fee_deposit_independent_valuation",version:3,ledger_id:id,deposit_status:"verified",valuation_status:"verified",valuation_source:source,received_token_amount:Number(received)/10**decimals,fee_value_usd:usd.toFixed(6),startup_capital_recovery_allocation_usd:(usd*.70).toFixed(6),additional_working_capital_allocation_usd:(usd*.30).toFixed(6),evidence:{chain:"solana",mint,signature:row.central_wallet_deposit_tx_hash,slot:String(tx.slot),commitment:"confirmed",destination_wallet:WALLET,received_raw:received.toString(),expected_raw:expected.toString(),decimals,valuation:quoteEvidence},ledger_updated:!!updated,read_only_quotes:true,funds_moved:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,signing_enabled:false,broadcasting_enabled:false});
 }catch(e){return out({ok:false,error:e instanceof Error?e.message:String(e),valuation_status:"pending",valuation_credit_usd:0,read_only_quotes:true,funds_moved:false,execution_enabled:false},400);}});
