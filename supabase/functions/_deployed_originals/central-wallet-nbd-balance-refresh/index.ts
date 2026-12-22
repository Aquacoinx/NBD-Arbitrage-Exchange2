import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD");
const WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const MINT="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const RPC="https://api.mainnet-beta.solana.com";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const fmt=(n:bigint,d:number)=>{const base=10n**BigInt(d),w=n/base,f=(n%base).toString().padStart(d,"0").replace(/0+$/,"");return f?w+"."+f:w.toString();};
async function rpc(method:string,params:unknown[]){const r=await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const j:any=await r.json();if(!r.ok||j.error)throw new Error(j.error?.message??method+" failed");return j.result;}
async function db(path:string,method="GET",body?:unknown){const h:Record<string,string>={apikey:SERVICE_KEY,authorization:"Bearer "+SERVICE_KEY,"accept-profile":"arbitrage"};if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="return=representation";}const r=await fetch(new URL("/rest/v1/"+path,SUPABASE_URL),{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});const t=await r.text();if(!r.ok)throw new Error("Database error: "+t.slice(0,300));return t?JSON.parse(t):null;}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return new Response(JSON.stringify({ok:false,error:"POST required"}),{status:405,headers:H});
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return new Response(JSON.stringify({ok:false,error:"Admin authentication failed"}),{status:401,headers:H});
 try{
  if(!SUPABASE_URL||!SERVICE_KEY)throw new Error("Supabase service credentials unavailable");
  const rows:any[]=await db("inventory?select=chain,token_symbol,token_address,wallet_address,available_amount,reserved_amount,token_decimals,verification_status&chain=eq.solana&token_address=eq."+encodeURIComponent(MINT));
  if(rows.length!==1)throw new Error("Expected exactly one central-wallet NBD inventory row");
  const row=rows[0];
  if(row.wallet_address!==WALLET)throw new Error("Inventory wallet does not match configured Solana central wallet");
  if(row.token_decimals!==6)throw new Error("NBD decimals mismatch; expected 6");
  const result:any=await rpc("getTokenAccountsByOwner",[WALLET,{mint:MINT},{encoding:"jsonParsed",commitment:"finalized"}]);
  const accounts=result?.value;
  if(!Array.isArray(accounts))throw new Error("Solana RPC did not return token accounts");
  let total=0n;
  for(const a of accounts){
   const info=a?.account?.data?.parsed?.info;
   if(info?.mint!==MINT)throw new Error("RPC returned an unexpected token mint");
   const amount=info?.tokenAmount;
   if(amount?.decimals!==6||!/^\d+$/.test(String(amount?.amount??"")))throw new Error("Invalid NBD token account amount or decimals");
   total+=BigInt(amount.amount);
  }
  const reservedParts=String(row.reserved_amount??"0").split(".");
  const reserved=BigInt(reservedParts[0])*1000000n+BigInt(((reservedParts[1]??"")+"000000").slice(0,6));
  if(reserved>total)throw new Error("Recorded reservations exceed live on-chain NBD balance; snapshot not updated");
  const slot=await rpc("getSlot",[{commitment:"finalized"}]);
  const observed=new Date().toISOString();
  const updated=await db("inventory?chain=eq.solana&token_address=eq."+encodeURIComponent(MINT),"PATCH",{
   available_amount:fmt(total,6),observed_at:observed,block_number:String(slot),
   balance_source:"solana_finalized_getTokenAccountsByOwner_exact_mint",
   verification_status:"verified",valuation_status:"pending",value_usd:0,
   valuation_source:null,valuation_quote_snapshot:null,valuation_verified_at:null,valuation_expires_at:null
  });
  return new Response(JSON.stringify({ok:true,task:"refresh_central_wallet_nbd_balance",chain:"solana",wallet:WALLET,mint:MINT,decimals:6,token_accounts:accounts.length,live_balance_nbd:fmt(total,6),reserved_nbd:fmt(reserved,6),unreserved_nbd:fmt(total-reserved,6),finalized_slot:String(slot),observed_at:observed,inventory_rows_updated:Array.isArray(updated)?updated.length:0,valuation_status:"pending_until_separate_sellability_check",trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false}),{headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e),trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false}),{status:400,headers:H});}
});