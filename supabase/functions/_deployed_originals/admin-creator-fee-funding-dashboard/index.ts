import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const URL=Deno.env.get("SUPABASE_URL")!, SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password,authorization,apikey"};
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS") return new Response("ok",{headers:H});
 if(req.method!=="GET") return new Response(JSON.stringify({ok:false,error:"GET required"}),{status:405,headers:H});
 const expected=Deno.env.get("NBD_ADMIN_PASSWORD");
 if(!expected || req.headers.get("x-admin-password")!==expected) return new Response(JSON.stringify({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"}),{status:401,headers:H});
 try{
  const apiHeaders={apikey:SERVICE,authorization:"Bearer "+SERVICE,"accept-profile":"arbitrage"};
  const [lr,sr]=await Promise.all([
   fetch(URL+"/rest/v1/creator_fee_revenue_ledger?select=id,launchpad_source,chain,creator_fee_asset,token_address,fee_amount,fee_value_usd,reserve_allocation_usd,platform_retained_usd,collection_status,claim_tx_hash,central_wallet_deposit_tx_hash,deposit_status,collected_at,deposit_verified_at&order=created_at.desc&limit=100",{headers:apiHeaders}),
   fetch(URL+"/rest/v1/creator_fee_funding_status?select=*",{headers:apiHeaders})
  ]);
  if(!lr.ok||!sr.ok) throw new Error("Funding dashboard query failed. Confirm arbitrage schema is exposed to the Supabase Data API.");
  const records=await lr.json(),funding=await sr.json();
  return new Response(JSON.stringify({ok:true,records,funding:funding[0]??null,workflow:{record_claim_rpc:"arbitrage.record_launchpad_claimed_creator_fee",verify_deposit_function:"creator-fee-central-wallet-deposit-verifier"},trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,payout_enabled:false}),{headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e)}),{status:500,headers:H});}
});