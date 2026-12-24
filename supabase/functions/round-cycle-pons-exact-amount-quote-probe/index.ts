import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, decodeFunctionResult, parseAbi } from "npm:viem@2.21.54";
const RPC="https://rpc.mainnet.chain.robinhood.com";
const WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const curve=parseAbi([
 "function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns(uint256 tokensOut)",
 "function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)",
 "function isNativeQuote() view returns(bool)",
 "function pairToken() view returns(address)",
 "function token() view returns(address)",
 "function feeBps() view returns(uint256)",
 "function creatorTaxBps() view returns(uint256)"
]);
const erc=parseAbi(["function decimals() view returns(uint8)","function allowance(address,address) view returns(uint256)"]);
const H={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
async function rpc(method:string,params:any[]){const r=await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const b:any=await r.json().catch(()=>({}));if(!r.ok||b.error)throw new Error(b.error?.message??"Robinhood RPC error");return b.result;}
async function call(to:string,data:string,from?:string,blockTag:string="latest"){return rpc("eth_call",[from?{to,data,from}:{to,data},blockTag]);}
async function tokenDecimals(address:string,blockTag:string){return Number(BigInt(await call(address,encodeFunctionData({abi:erc,functionName:"decimals"}),undefined,blockTag)));}
function rawAmount(v:string,decimals:number){if(!/^\d+(\.\d+)?$/.test(v))throw new Error("Amount must be a positive decimal number.");const [w,f=""]=v.split(".");if(f.length>decimals)throw new Error("Amount has too many decimal places.");return BigInt(w)*10n**BigInt(decimals)+BigInt((f+"0".repeat(decimals)).slice(0,decimals)||"0");}
function format(v:bigint,d:number){const base=10n**BigInt(d),whole=v/base,frac=(v%base).toString().padStart(d,"0").replace(/0+$/,"");return frac?whole+"."+frac:whole.toString();}
function impactBps(input:bigint,output:bigint,smallInput:bigint,smallOutput:bigint):number|null{const exact=Number(output)/Number(input),spot=Number(smallOutput)/Number(smallInput);return Number.isFinite(exact)&&Number.isFinite(spot)&&spot>0&&exact<=spot?Math.round((spot-exact)/spot*10000):null;}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return new Response(JSON.stringify({ok:false,error:"GET only",read_only:true}),{status:405,headers:H});
 const u=new URL(req.url),nbb=u.searchParams.get("nbb_amount")??"1000",usdg=u.searchParams.get("usdg_amount")??"1",linkHandoff=u.searchParams.get("link_usdg_from_nbb")==="true";
 try{
  const [chain,block]=await Promise.all([rpc("eth_chainId",[]),rpc("eth_blockNumber",[])]);
  const [pairRaw,tokenRaw,nativeRaw,qd,td,feeBaseRaw,feeCreatorRaw]=await Promise.all([
   call(CURVE,encodeFunctionData({abi:curve,functionName:"pairToken"}),undefined,block),
   call(CURVE,encodeFunctionData({abi:curve,functionName:"token"}),undefined,block),
   call(CURVE,encodeFunctionData({abi:curve,functionName:"isNativeQuote"}),undefined,block),
   tokenDecimals(USDG,block),tokenDecimals(NBB,block),
   call(CURVE,encodeFunctionData({abi:curve,functionName:"feeBps"}),undefined,block),
   call(CURVE,encodeFunctionData({abi:curve,functionName:"creatorTaxBps"}),undefined,block)
  ]);
  const blockData=await rpc("eth_getBlockByNumber",[block,false]),blockTime=Number(BigInt(blockData.timestamp)),stateAgeSeconds=Math.floor(Date.now()/1000-blockTime);
  const feeBaseBps=Number(BigInt(feeBaseRaw)),feeCreatorBps=Number(BigInt(feeCreatorRaw)),feeTotalBps=feeBaseBps+feeCreatorBps;
  const feeScheduleVerified=Number.isInteger(feeBaseBps)&&Number.isInteger(feeCreatorBps)&&feeBaseBps>=0&&feeCreatorBps>=0&&feeTotalBps<=10000;
  if(stateAgeSeconds<0||stateAgeSeconds>60)throw new Error("PonsFamily curve state is stale.");
  if(!feeScheduleVerified)throw new Error("PonsFamily on-chain fee schedule is invalid.");
  const pair="0x"+String(pairRaw).slice(-40),token="0x"+String(tokenRaw).slice(-40),native=BigInt(nativeRaw)!==0n;
  const identityOK=Number(BigInt(chain))===4663&&pair.toLowerCase()===USDG.toLowerCase()&&token.toLowerCase()===NBB.toLowerCase()&&!native&&qd===6&&td===18;
  if(!identityOK)return new Response(JSON.stringify({ok:false,evaluator:"round_cycle_pons_exact_amount_quote_probe",version:2,read_only:true,identity_verified:false,observed:{chain_id:Number(BigInt(chain)),pair_token:pair,trade_token:token,is_native_quote:native,usdg_decimals:qd,nbb_decimals:td},expected:{chain_id:4663,pair_token:USDG,trade_token:NBB,is_native_quote:false,usdg_decimals:6,nbb_decimals:18},trading_enabled:false,funds_moved:false}),{headers:H});
  const sellRaw=rawAmount(nbb,td),requestedBuyRaw=linkHandoff?0n:rawAmount(usdg,qd);
  if(sellRaw<=0n||sellRaw>10n**30n||(!linkHandoff&&(requestedBuyRaw<=0n||requestedBuyRaw>10n**15n)))throw new Error("Requested amounts are outside safe probe limits.");
  const [sellAllowance,buyAllowance]=await Promise.all([
   call(NBB,encodeFunctionData({abi:erc,functionName:"allowance",args:[WALLET,CURVE]}),undefined,block),
   call(USDG,encodeFunctionData({abi:erc,functionName:"allowance",args:[WALLET,CURVE]}),undefined,block)
  ]);
  const sellResult=await Promise.allSettled([call(CURVE,encodeFunctionData({abi:curve,functionName:"sell",args:[sellRaw,0n,WALLET]}),WALLET,block)]).then(x=>x[0]);
  const sellOutputRaw=sellResult.status==="fulfilled"?BigInt(decodeFunctionResult({abi:curve,functionName:"sell",data:sellResult.value})):null;
  const buyRaw=linkHandoff?(sellOutputRaw??0n):requestedBuyRaw;
  if(buyRaw<=0n||buyRaw>10n**15n)throw new Error("Linked USDG buy amount is outside safe probe limits.");
  const buyResult=await Promise.allSettled([call(CURVE,encodeFunctionData({abi:curve,functionName:"buy",args:[buyRaw,0n,WALLET]}),WALLET,block)]).then(x=>x[0]);
  const buyOutputRaw=buyResult.status==="fulfilled"?BigInt(decodeFunctionResult({abi:curve,functionName:"buy",data:buyResult.value})):null;
  const sellMinimum=sellOutputRaw&&sellOutputRaw>0n?(sellOutputRaw*9950n+9999n)/10000n:null;
  const buyMinimum=buyOutputRaw&&buyOutputRaw>0n?(buyOutputRaw*9950n+9999n)/10000n:null;
  let sellImpactBps:number|null=null,buyImpactBps:number|null=null;
  if(sellOutputRaw&&sellOutputRaw>0n){const small=sellRaw/1000n>0n?sellRaw/1000n:1n;const smallOut=BigInt(decodeFunctionResult({abi:curve,functionName:"sell",data:await call(CURVE,encodeFunctionData({abi:curve,functionName:"sell",args:[small,0n,WALLET]}),WALLET,block)}));sellImpactBps=impactBps(sellRaw,sellOutputRaw,small,smallOut);}
  if(buyOutputRaw&&buyOutputRaw>0n){const small=buyRaw/1000n>0n?buyRaw/1000n:1n;const smallOut=BigInt(decodeFunctionResult({abi:curve,functionName:"buy",data:await call(CURVE,encodeFunctionData({abi:curve,functionName:"buy",args:[small,0n,WALLET]}),WALLET,block)}));buyImpactBps=impactBps(buyRaw,buyOutputRaw,small,smallOut);}
  const sell=sellResult.status==="fulfilled"&&sellOutputRaw!==null&&sellOutputRaw>0n
   ?{quote_found:true,input_asset:NBB,output_asset:USDG,input_amount_raw:sellRaw.toString(),output_amount_raw:sellOutputRaw.toString(),minimum_output_raw:sellMinimum?.toString()??null,price_impact_bps:sellImpactBps,price_impact_source:"same_pons_curve_small_trade_reference",input_amount:nbb,output_amount:format(sellOutputRaw,qd),method:"eth_call"}
   :{quote_found:false,input_asset:NBB,output_asset:USDG,input_amount_raw:sellRaw.toString(),error:sellResult.status==="rejected"?String(sellResult.reason).slice(0,400):"SELL_OUTPUT_NOT_POSITIVE",allowance_raw:String(sellAllowance)};
  const buy=buyResult.status==="fulfilled"&&buyOutputRaw!==null&&buyOutputRaw>0n
   ?{quote_found:true,input_asset:USDG,output_asset:NBB,input_amount_raw:buyRaw.toString(),output_amount_raw:buyOutputRaw.toString(),minimum_output_raw:buyMinimum?.toString()??null,price_impact_bps:buyImpactBps,price_impact_source:"same_pons_curve_small_trade_reference",input_amount:format(buyRaw,qd),output_amount:format(buyOutputRaw,td),method:"eth_call"}
   :{quote_found:false,input_asset:USDG,output_asset:NBB,input_amount_raw:buyRaw.toString(),error:buyResult.status==="rejected"?String(buyResult.reason).slice(0,400):"BUY_OUTPUT_NOT_POSITIVE",allowance_raw:String(buyAllowance)};
  const handoff={linked:linkHandoff,usdg_out_raw:sellOutputRaw?.toString()??null,usdg_in_raw:buyRaw.toString(),exact_match:linkHandoff&&sellOutputRaw!==null&&sellOutputRaw===buyRaw};
  const ok=sell.quote_found&&buy.quote_found&&sellImpactBps!==null&&buyImpactBps!==null&&feeScheduleVerified&&stateAgeSeconds<=60&&(!linkHandoff||handoff.exact_match);
  return new Response(JSON.stringify({ok,evaluator:"round_cycle_pons_exact_amount_quote_probe",version:2,read_only:true,identity_verified:true,chain_id:4663,observed_block:BigInt(block).toString(),block_time:blockTime,state_age_seconds:stateAgeSeconds,observed_at:new Date(blockTime*1000).toISOString(),curve:CURVE,sole_market_source:"PonsFamily launchpad",external_market_reference_required:false,fee_schedule:{verified:feeScheduleVerified,base_fee_bps:feeBaseBps,creator_tax_bps:feeCreatorBps,total_fee_bps:feeTotalBps,source:"PonsFamily on-chain feeBps()/creatorTaxBps() getters",fees_already_included_in_curve_quote_output:true,additional_fee_deduction_required:false},quotes:{nbb_to_usdg:sell,usdg_to_nbb:buy},allowances:{nbb_to_curve_raw:String(sellAllowance),usdg_to_curve_raw:String(buyAllowance)},quote_method:linkHandoff?"PonsFamily same-block eth_call exact sell output reused as exact USDG buy input":"PonsFamily same-block eth_call exact-input buy and sell; 50 bps minimums are preflight thresholds",quote_is_executable:false,profitability_calculated:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false,checked_at:new Date().toISOString(),note:"eth_call simulates the contract method using current wallet allowance and current curve state. It does not submit a transaction. A failed call is reported as unavailable, not replaced with an estimate."}),{headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,evaluator:"round_cycle_pons_exact_amount_quote_probe",version:2,read_only:true,error:e instanceof Error?e.message:String(e),trading_enabled:false,funds_moved:false}),{headers:H});}
});
