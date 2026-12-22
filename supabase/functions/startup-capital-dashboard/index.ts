import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!, KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization, apikey, content-type","access-control-allow-methods":"GET,OPTIONS"};
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return new Response(JSON.stringify({ok:false,error:"GET required"}),{status:405,headers:H});
 const authFailure=await adminAuthFailure(req);if(authFailure)return authFailure;
 try{
  const headers={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};
  const [dashboard,ledger,proofs]=await Promise.all([
   fetch(new URL("/rest/v1/startup_capital_dashboard?select=*",SUPABASE_URL),{headers,signal:AbortSignal.timeout(15000)}),
   fetch(new URL("/rest/v1/startup_capital_ledger?select=cycle_key,event_type,amount_usd,chain,token_symbol,tx_hash,recorded_at&order=recorded_at.desc&limit=50",SUPABASE_URL),{headers,signal:AbortSignal.timeout(15000)}),
   fetch(new URL("/rest/v1/startup_capital_recovery_proofs?select=id,cycle_key,chain,token_symbol,token_amount,verified_value_usd,verification_status,valuation_expires_at,created_at&order=created_at.desc&limit=50",SUPABASE_URL),{headers,signal:AbortSignal.timeout(15000)})
  ]);
  if(!dashboard.ok||!ledger.ok||!proofs.ok)throw new Error("Dashboard data query failed");
  const [d,l,p]=await Promise.all([dashboard.json(),ledger.json(),proofs.json()]);
  return new Response(JSON.stringify({ok:true,dashboard:Array.isArray(d)?d[0]??null:null,recent_ledger:Array.isArray(l)?l:[],recovery_proofs:Array.isArray(p)?p:[],policy:{startup_allocation_percent:30,protected_wallet_percent:70,full_principal_replenishment_required:true},controls:{trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,transfers_enabled:false,payouts_enabled:false},generated_at:new Date().toISOString()}),{headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e)}),{status:500,headers:H});}
});