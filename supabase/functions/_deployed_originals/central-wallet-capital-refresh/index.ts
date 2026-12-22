import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const BASE=Deno.env.get("SUPABASE_URL")??"";
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
async function call(slug:string,method:"GET"|"POST"){
 const r=await fetch(BASE+"/functions/v1/"+slug,{method,headers:{"content-type":"application/json","x-admin-password":ADMIN},body:method==="POST"?"{}":undefined,signal:AbortSignal.timeout(65000)});
 const body=await r.json().catch(()=>({ok:false,error:"Non-JSON response"}));
 return {http_status:r.status,reachable:r.ok,ok:r.ok&&body?.ok===true,body};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return new Response(JSON.stringify({ok:false,error:"POST_required",read_only:true}),{status:405,headers:H});
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return new Response(JSON.stringify({ok:false,error:"Admin_authentication_failed",read_only:true}),{status:401,headers:H});
 try{
  if(!BASE)throw new Error("Supabase URL is not configured");
  const balance=await call("central-wallet-balance-snapshot","POST");
  if(!balance.ok)return new Response(JSON.stringify({ok:false,pipeline:"central_wallet_capital_refresh",stage:"balance_snapshot",balance,valuation_skipped:true,capital_allocation_skipped:true,funds_moved:false,execution_enabled:false}),{status:409,headers:H});
  const valuation=await call("central-wallet-sell-valuation","POST");
  if(!valuation.ok)return new Response(JSON.stringify({ok:false,pipeline:"central_wallet_capital_refresh",stage:"sell_valuation",balance,valuation,capital_allocation_skipped:true,funds_moved:false,execution_enabled:false}),{status:409,headers:H});
  const allocator=await call("central-wallet-capital-allocator","GET");
  return new Response(JSON.stringify({ok:allocator.ok,pipeline:"central_wallet_capital_refresh",version:1,read_only:true,balance_snapshot:balance.body,executable_sell_valuation:valuation.body,capital_allocator:allocator.body,capital_refresh_success:balance.ok&&valuation.ok,capital_allocation_success:allocator.ok,important:"Only fresh verified balances and full-size executable sell valuations count. Unsupported assets remain excluded.",controls:{database_updates_limited_to_inventory_evidence:true,funds_moved:false,fees_claimed:false,transfers_enabled:false,swaps_enabled:false,signing_enabled:false,broadcasting_enabled:false,payouts_enabled:false,queue_enabled:false,execution_enabled:false}}),{status:allocator.ok?200:409,headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,pipeline:"central_wallet_capital_refresh",error:e instanceof Error?e.message:String(e),read_only:true,funds_moved:false,execution_enabled:false}),{status:500,headers:H});}
});