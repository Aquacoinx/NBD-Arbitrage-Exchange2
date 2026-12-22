import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
const SOL_RPC = "https://api.mainnet-beta.solana.com";
const RH_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const H = {"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*"};

async function rpc(url:string, method:string, params:unknown[]) {
  const r = await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});
  const j:any = await r.json();
  if (!r.ok || j.error) throw new Error(j.error?.message ?? method+" RPC failed");
  return j.result;
}
function decimalToRaw(value:string, decimals:number):bigint {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error("Stored fee amount is not a valid positive decimal");
  const [whole,frac=""] = value.split(".");
  if (frac.length > decimals) throw new Error("Stored fee amount has excess decimal precision");
  return BigInt(whole)*10n**BigInt(decimals)+BigInt((frac+"0".repeat(decimals)).slice(0,decimals)||"0");
}
function normAddress(s:string){return s.toLowerCase();}
async function getLedger(id:string) {
  const u = new URL("/rest/v1/creator_fee_revenue_ledger",SUPABASE_URL);
  u.searchParams.set("id","eq."+id); u.searchParams.set("select","*");
  const r=await fetch(u,{headers:{apikey:SERVICE_KEY,authorization:"Bearer "+SERVICE_KEY,"accept-profile":"arbitrage"}});
  if(!r.ok) throw new Error("Could not load creator-fee ledger record");
  const rows=await r.json(); if(!Array.isArray(rows)||rows.length!==1) throw new Error("Creator-fee ledger record not found");
  return rows[0];
}
async function patchLedger(id:string, patch:Record<string,unknown>) {
  const u=new URL("/rest/v1/creator_fee_revenue_ledger",SUPABASE_URL);
  u.searchParams.set("id","eq."+id);
  const r=await fetch(u,{method:"PATCH",headers:{apikey:SERVICE_KEY,authorization:"Bearer "+SERVICE_KEY,"content-type":"application/json","content-profile":"arbitrage",prefer:"return=representation"},body:JSON.stringify(patch)});
  const body=await r.json().catch(()=>[]);
  if(!r.ok) throw new Error("Ledger update failed: "+JSON.stringify(body).slice(0,300));
  return body;
}
async function verifyEvm(row:any,txHash:string) {
  const [chain,receipt,tx]=await Promise.all([
    rpc(RH_RPC,"eth_chainId",[]),rpc(RH_RPC,"eth_getTransactionReceipt",[txHash]),rpc(RH_RPC,"eth_getTransactionByHash",[txHash])
  ]);
  if(BigInt(chain)!==4663n) throw new Error("RPC chain ID is not Robinhood Chain 4663");
  if(!receipt || !tx) throw new Error("Deposit transaction not found or not yet mined");
  if(BigInt(receipt.status)!==1n) throw new Error("Deposit transaction failed");
  const token=String(row.token_address).toLowerCase();
  const wallet=RH_WALLET.slice(2).toLowerCase();
  let received=0n; let decimals=18;
  if(token==="native" || token==="0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") {
    if(String(tx.to??"").toLowerCase()!==RH_WALLET.toLowerCase()) throw new Error("Native transfer destination is not central dev wallet");
    received=BigInt(tx.value??"0x0");
  } else {
    const dec=await rpc(RH_RPC,"eth_call",[{to:row.token_address,data:"0x313ce567"},"latest"]);
    decimals=Number(BigInt(dec));
    for(const log of receipt.logs??[]) {
      if(String(log.address).toLowerCase()!==token || String(log.topics?.[0]).toLowerCase()!==TRANSFER_TOPIC) continue;
      const to=String(log.topics?.[2]??"").slice(-40).toLowerCase();
      if(to!==wallet) continue;
      received+=BigInt(log.data);
    }
  }
  const expected=decimalToRaw(String(row.fee_amount),decimals);
  if(received<expected) throw new Error("Central wallet received less than the recorded claimed fee amount");
  return {chain:"robinhood",central_wallet:RH_WALLET,received_raw:received.toString(),expected_raw:expected.toString(),decimals,block_number:String(BigInt(receipt.blockNumber)),confirmations_checked:true};
}
async function verifySolana(row:any,signature:string) {
  const tx:any=await rpc(SOL_RPC,"getTransaction",[signature,{encoding:"jsonParsed",commitment:"confirmed",maxSupportedTransactionVersion:0}]);
  if(!tx) throw new Error("Solana deposit transaction not found or not confirmed");
  if(tx.meta?.err) throw new Error("Solana deposit transaction failed");
  const mint=String(row.token_address);
  const post=(tx.meta?.postTokenBalances??[]).filter((b:any)=>b.mint===mint && b.owner===SOL_WALLET);
  if(!post.length) throw new Error("No destination token balance for the expected mint found");
  const decimals=Number(post[0].uiTokenAmount.decimals);
  const postRaw=post.reduce((s:bigint,b:any)=>s+BigInt(b.uiTokenAmount.amount),0n);
  const pre=(tx.meta?.preTokenBalances??[]).filter((b:any)=>b.mint===mint && b.owner===SOL_WALLET);
  const preRaw=pre.reduce((s:bigint,b:any)=>s+BigInt(b.uiTokenAmount.amount),0n);
  const received=postRaw-preRaw;
  const expected=decimalToRaw(String(row.fee_amount),decimals);
  if(received<=0n || received<expected) throw new Error("Central wallet did not receive the full recorded fee amount in this transaction");
  return {chain:"solana",central_wallet:SOL_WALLET,mint,received_raw:received.toString(),expected_raw:expected.toString(),decimals,slot:String(tx.slot),commitment:"confirmed"};
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS") return new Response("ok",{headers:H});
  if(req.method!=="POST") return new Response(JSON.stringify({ok:false,error:"POST required",read_only:true}),{status:405,headers:H});
  const adminSecret=Deno.env.get("NBD_ADMIN_PASSWORD");
  if(!adminSecret || req.headers.get("x-admin-password")!==adminSecret) return new Response(JSON.stringify({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"}),{status:401,headers:H});
  if(!SUPABASE_URL || !SERVICE_KEY) return new Response(JSON.stringify({ok:false,error:"Supabase service configuration missing"}),{status:500,headers:H});
  try {
    const body=await req.json();
    const id=String(body?.ledger_id??"");
    const txHash=String(body?.deposit_tx_hash??"");
    if(!/^[0-9a-fA-F-]{36}$/.test(id)) throw new Error("Valid ledger_id is required");
    if(!txHash || txHash.length>128) throw new Error("Deposit transaction hash/signature is required");
    const row=await getLedger(id);
    if(row.collection_status!=="confirmed") throw new Error("Only recorded claimed fees can be verified");
    if(!row.launchpad_source || !row.claim_tx_hash) throw new Error("Launchpad source and claim transaction must be recorded first");
    if(row.deposit_status==="verified") {
      if(row.central_wallet_deposit_tx_hash===txHash) return new Response(JSON.stringify({ok:true,idempotent_replay:true,deposit_status:"verified"}),{headers:H});
      throw new Error("This fee record already has a different verified deposit transaction");
    }
    const chain=String(row.chain).toLowerCase();
    const result=chain==="solana" ? await verifySolana(row,txHash) : (chain==="robinhood" || chain==="robinhood_chain" ? await verifyEvm(row,txHash) : (()=>{throw new Error("Unsupported ledger chain: "+chain)})());
    const central=result.central_wallet;
    const patch=await patchLedger(id,{
      central_wallet_address:central,
      central_wallet_deposit_tx_hash:txHash,
      deposit_status:"verified",
      deposit_verified_at:new Date().toISOString(),
      deposit_verification_source:"independent_chain_receipt_verifier",
      collection_status:"confirmed",
      collection_tx_hash:txHash,
      collected_at:new Date().toISOString()
    });
    if(!Array.isArray(patch)||patch.length!==1) throw new Error("Ledger record was not updated; check for duplicate deposit transaction");
    return new Response(JSON.stringify({ok:true,checker:"creator_fee_central_wallet_deposit_verifier",version:1,deposit_status:"verified",launchpad_source:row.launchpad_source,claim_tx_hash:row.claim_tx_hash,deposit_tx_hash:txHash,verification:result,eligible_funding_split:{protected_reserve_usd:String(row.reserve_allocation_usd),platform_retained_usd:String(row.platform_retained_usd)},trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,payout_enabled:false}),{headers:H});
  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e),deposit_status:"not_verified",trading_enabled:false,signing_enabled:false,broadcasting_enabled:false}),{status:400,headers:H});
  }
});