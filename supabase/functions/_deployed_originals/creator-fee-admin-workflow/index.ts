import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
const URL=Deno.env.get("SUPABASE_URL")!, KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")!;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password,authorization,apikey","access-control-allow-methods":"POST,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS") return new Response("ok",{headers:H});
 if(req.method!=="POST") return reply({ok:false,error:"POST required"},405);
 if(!ADMIN || req.headers.get("x-admin-password")!==ADMIN) return reply({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"},401);
 if(!URL||!KEY) return reply({ok:false,error:"Supabase service configuration missing"},500);
 try{
  const b=await req.json();
  const db=createClient(URL,KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  if(b.action==="record_claim"){
   const source=String(b.launchpad_source??"").toLowerCase();
   const chain=String(b.chain??"").toLowerCase();
   const asset=String(b.fee_asset??"").trim();
   const token=String(b.token_address??"").trim();
   const amount=String(b.fee_amount??"");
   const usd=Number(b.fee_value_usd);
   const tx=String(b.claim_tx_hash??"").trim();
   const idem=String(b.idempotency_key??"").trim();
   if(!["pons","jupiter","other"].includes(source)) return reply({ok:false,error:"launchpad_source must be pons, jupiter, or other"},400);
   if(!["solana","robinhood","robinhood_chain"].includes(chain)) return reply({ok:false,error:"Unsupported chain"},400);
   if(source==="pons" && chain!=="robinhood" && chain!=="robinhood_chain") return reply({ok:false,error:"Pons launchpad fees must be recorded on Robinhood Chain"},400);
   if(source==="jupiter" && chain!=="solana") return reply({ok:false,error:"Jupiter launchpad fees must be recorded on Solana"},400);
   if(!asset||asset.length>32||!token||token.length>128||!/^[0-9]+([.][0-9]+)?$/.test(amount)||Number(amount)<=0||!Number.isFinite(usd)||usd<=0||!tx||tx.length>128||!idem||idem.length>160) return reply({ok:false,error:"Missing or invalid claim fields"},400);
   const {data,error}=await db.schema("arbitrage").rpc("record_launchpad_claimed_creator_fee",{
    p_idempotency_key:idem,p_launchpad_source:source,p_chain:chain,p_fee_asset:asset,p_token_address:token,p_fee_amount:amount,p_fee_value_usd:usd,p_valuation_source:"admin_claim_record",p_claim_tx_hash:tx
   });
   if(error) throw error;
   return reply({ok:true,action:"record_claim",ledger_id:data,launchpad_source:source,chain,claim_status:"recorded_awaiting_central_deposit",usd_value_status:"admin_estimate_not_independently_valued",next_action:"Manually transfer the claimed asset to the matching central wallet, then submit its deposit transaction hash for on-chain verification. A claim record alone does not fund the wallet.",funds_moved:false,fees_claimed:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,payout_enabled:false});
  }
  if(b.action==="verify_deposit"){
   const id=String(b.ledger_id??"").trim(),tx=String(b.deposit_tx_hash??"").trim();
   if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)||!tx||tx.length>128) return reply({ok:false,error:"Valid ledger_id and deposit_tx_hash required"},400);
   const response=await fetch(URL+"/functions/v1/creator-fee-central-wallet-deposit-verifier",{method:"POST",headers:{"content-type":"application/json","x-admin-password":ADMIN},body:JSON.stringify({ledger_id:id,deposit_tx_hash:tx})});
   const result=await response.json();
   return reply(result,response.status);
  }
  return reply({ok:false,error:"Unknown action. Use record_claim or verify_deposit."},400);
 }catch(e){return reply({ok:false,error:e instanceof Error?e.message:"Admin workflow failed"},500);}
});