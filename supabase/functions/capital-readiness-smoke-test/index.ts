import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";
const BASE=Deno.env.get("SUPABASE_URL")!,KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization, apikey, content-type","access-control-allow-methods":"GET,OPTIONS"};
const out=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:H});
async function probe(slug:string,request:Request){
 const started=Date.now();
 try{
  const r=await fetch(BASE+"/functions/v1/"+slug,{method:"GET",headers:forwardedAdminHeaders(request),signal:AbortSignal.timeout(25000)});
  const body=await r.text();let parsed:any;try{parsed=JSON.parse(body)}catch{parsed={raw:body.slice(0,1000)}}
  return {function:slug,http_status:r.status,reachable:r.ok,elapsed_ms:Date.now()-started,response:parsed};
 }catch(e){return {function:slug,http_status:null,reachable:false,elapsed_ms:Date.now()-started,error:e instanceof Error?e.message:String(e)}}
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return out({ok:false,error:"GET_required",read_only:true},405);
 const authFailure=await adminAuthFailure(req);if(authFailure)return authFailure;
 const results=await Promise.all([
  probe("central-wallet-capital-allocator",req),
  probe("queue-capital-coverage-gate",req),
  probe("outgoing-funds-recovery-gate",req)
 ]);
 const failed=results.filter(x=>!x.reachable);
 return out({ok:true,diagnostic:"capital_readiness_runtime_smoke_test",version:1,read_only:true,functions_tested:results.length,functions_reachable:results.length-failed.length,functions_failed:failed.length,results,controls:{database_writes:false,transfers:false,swaps:false,signing:false,broadcasting:false,payouts:false,execution_authorized:false},generated_at:new Date().toISOString()});
});