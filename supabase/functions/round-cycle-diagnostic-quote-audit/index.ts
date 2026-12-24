import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {encodeFunctionData,decodeFunctionResult,parseAbi} from "npm:viem@2.21.54";
import { validateJupiterWalletOrder } from "../_shared/jupiter-wallet-order-contract.ts";
import { inspectRelayQuoteSteps } from "../_shared/relay-readonly-step-inspection.ts";
import { checkRelayQuoteDirection } from "../_shared/relay-quote-direction.ts";
import { Connection, PublicKey, Transaction } from "npm:@solana/web3.js@1.98.4";
import { DynamicBondingCurveClient, SwapMode } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";
import { calculateLeg1DbcPriceImpactBps, validateLeg1DbcEvidence } from "../_shared/leg1-dbc-evidence.ts";
import BN from "npm:bn.js@5.2.1";
const SOL=792703809,RH=4663,SW="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",RW="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_RPC="https://api.mainnet-beta.solana.com";
const DBC_POOL="3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168",NBB="0xfc786a3d29753aea901020c628e57354a1361690",CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b",RPC="https://rpc.mainnet.chain.robinhood.com";
const H={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const abi=parseAbi(["function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns(uint256 tokensOut)","function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function isNativeQuote() view returns(bool)","function pairToken() view returns(address)","function token() view returns(address)","function feeBps() view returns(uint256)","function creatorTaxBps() view returns(uint256)"]);
const erc=parseAbi(["function decimals() view returns(uint8)","function allowance(address owner,address spender) view returns(uint256)","function balanceOf(address account) view returns(uint256)"]);
async function rpc(m:string,p:any[]){try{const r=await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:m,params:p}),signal:AbortSignal.timeout(20000)});const b:any=await r.json().catch((e:any)=>({parse_error:String(e)}));if(!r.ok||b.error){const er=b.error??{};const tx=p?.[0]??{};const message=JSON.stringify({rpc_method:m,http_status:r.status,rpc_code:er.code??null,rpc_message:er.message??"RH RPC failure",rpc_data:er.data??null,call_to:tx.to??null,call_from:tx.from??null,call_selector:typeof tx.data==="string"?tx.data.slice(0,10):null,block_tag:p?.[1]??null});await recordProviderCircuitResult("robinhood_rpc",false,message);throw new Error(message);}await recordProviderCircuitResult("robinhood_rpc",true);return b.result;}catch(e){if(!(e instanceof Error&&e.message.includes("rpc_method")))await recordProviderCircuitResult("robinhood_rpc",false,e instanceof Error?e.message:String(e));throw e;}}}
async function call(to:string,data:string,from?:string,blockTag:string="latest"){return rpc("eth_call",[from?{to,data,from}:{to,data},blockTag]);}
async function dec(a:string){return Number(BigInt(await call(a,encodeFunctionData({abi:erc,functionName:"decimals"}))));}
function response(x:any,status=200){return new Response(JSON.stringify(x),{status,headers:H});}
async function recordProviderCircuitResult(provider:string,success:boolean,error?:string){
 const base=Deno.env.get("SUPABASE_URL")?.replace(/\/$/,"")??"";
 const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!base||!key)return false;
 try{
  const r=await fetch(base+"/rest/v1/rpc/record_provider_circuit_result",{
   method:"POST",headers:{apikey:key,Authorization:"Bearer "+key,"Content-Type":"application/json","Accept-Profile":"arbitrage","Content-Profile":"arbitrage"},
   body:JSON.stringify({p_provider_name:provider,p_success:success,p_error_message:error??null}),
   signal:AbortSignal.timeout(5000),cache:"no-store"
  });
  return r.ok;
 }catch{return false;}
}
function formatUnitsRaw(raw:string,decimals:number){const n=BigInt(raw),negative=n<0n,abs=negative?-n:n,base=10n**BigInt(decimals),whole=abs/base,frac=(abs%base).toString().padStart(decimals,"0").replace(/0+$/,"");return (negative?"-":"")+whole.toString()+(frac?"."+frac:"");}
async function relay(oc:number,dc:number,user:string,recipient:string,ia:string,oa:string,amount:string,key:string,id:string){
 if(!key)throw new Error("RELAY_API_KEY secret missing");
 const r=await fetch("https://api.relay.link/quote/v3",{method:"POST",headers:{"content-type":"application/json","accept":"application/json","x-api-key":key},body:JSON.stringify({user,recipient,originChainId:oc,destinationChainId:dc,originCurrency:ia,destinationCurrency:oa,amount,tradeType:"EXACT_INPUT",subsidizeFees:false}),signal:AbortSignal.timeout(25000)});
 const b:any=await r.json().catch(()=>({})),details=b?.details??{},input=details?.currencyIn??{},output=details?.currencyOut??{},inputCurrency=input?.currency??{},outputCurrency=output?.currency??{};
 const inputRaw=input?.amount==null?null:String(input.amount),out=output?.amount==null?null:String(output.amount),rid=typeof b?.requestId==="string"?b.requestId:null,steps=Array.isArray(b?.steps)?b.steps.length:0;
 const directionCheck=checkRelayQuoteDirection(b,{originChainId:oc,destinationChainId:dc,inputToken:ia,outputToken:oa,user,recipient},amount),stepInspection=inspectRelayQuoteSteps(b?.steps,rid);
 const outputValid=out!==null&&/^\d+$/.test(out)&&BigInt(out)>0n,quoteFound=r.ok&&steps>0&&outputValid,quoteVerified=quoteFound&&directionCheck.valid&&stepInspection.valid;
 const q=normalize(id,"Relay",oc,dc,ia,oa,amount,out??"0",rid,b?.fees??details?.fees,{http_status:r.status,request_id:rid,steps_found:steps,input_amount_raw:inputRaw,input_amount_matches_request:inputRaw===amount,reported_output_currency:{chainId:outputCurrency?.chainId??null,address:outputCurrency?.address??null,symbol:outputCurrency?.symbol??null,decimals:outputCurrency?.decimals??null},reported_input_currency:{chainId:inputCurrency?.chainId??null,address:inputCurrency?.address??null,symbol:inputCurrency?.symbol??null,decimals:inputCurrency?.decimals??null},direction_check:directionCheck,step_inspection:stepInspection,quote_expires_at:details?.quoteExpiresAt??null,transaction_payload_received:stepInspection.steps.some((x:any)=>x.payload_present),transaction_submitted:false});
 q.quote_found=quoteFound;q.quote_verified=quoteVerified;
 if(!r.ok)q.error=String(b?.message??b?.error?.message??"Relay v3 request failed").slice(0,400);
 else if(!directionCheck.valid)q.error="Relay v3 returned a mismatched chain, token, or input amount: "+directionCheck.mismatches.join(",");
 else if(!stepInspection.valid)q.error="Relay v3 transaction payload inspection failed: "+String(stepInspection.reason);
 else if(!outputValid)q.error="Relay v3 output amount is missing or invalid.";
 await recordProviderCircuitResult("relay",q.quote_verified===true,q.error);
 return q;
}

function fees(v:any){return Array.isArray(v)?v:(v==null?[]:[v]);}
function normalize(id:string,provider:string,ic:number,oc:number,ia:string,oa:string,ir:string,oraw:string,rid:string|null,fee:any,extra:any={}){const at=new Date().toISOString(),valid=!!rid&&/^\d+$/.test(ir)&&/^\d+$/.test(oraw)&&BigInt(ir)>0n&&BigInt(oraw)>0n;return {id,provider,input_chain_id:ic,output_chain_id:oc,input_asset:ia,output_asset:oa,input_raw:ir,output_raw:oraw,input_decimals:ia===NBB?18:6,output_decimals:oa===NBB?18:6,quote_verified:valid,quoted_at:at,route_id:rid,fees:fees(fee),...extra};}
let lastJupiterRequestAt=0;
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function simulateUnsignedOrder(transaction:string){
 try{
  const r=await fetch(SOL_RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:"six-leg-read-only-simulation",method:"simulateTransaction",params:[transaction,{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true,innerInstructions:false}]}),signal:AbortSignal.timeout(15000)});
  const b:any=await r.json().catch(()=>({}));
  if(!r.ok||b?.error){const error=b?.error?.message??"Solana simulation RPC failed";await recordProviderCircuitResult("solana_rpc",false,error);return {attempted:true,ok:false,http_status:r.status,error,units_consumed:null,logs:[]};}
  const value=b?.result?.value;
  if(!value){await recordProviderCircuitResult("solana_rpc",false,"Solana simulation returned no result value");return {attempted:true,ok:false,http_status:r.status,error:"Solana simulation returned no result value",units_consumed:null,logs:[]};}
  await recordProviderCircuitResult("solana_rpc",value.err===null,value.err===null?undefined:JSON.stringify(value.err));
  return {attempted:true,ok:value.err===null,http_status:r.status,error:value.err??null,units_consumed:value.unitsConsumed??null,logs:Array.isArray(value.logs)?value.logs.slice(0,8).map((line:string)=>String(line).slice(0,240)):[],context_slot:b?.result?.context?.slot??null,signature_verification_performed:false,recent_blockhash_replaced:true,note:"Unsigned transaction simulated only; no signing, broadcast, approval, or swap submission."};
 }catch(e){await recordProviderCircuitResult("solana_rpc",false,e instanceof Error?e.message:String(e));return {attempted:true,ok:false,error:e instanceof Error?e.message:String(e),units_consumed:null,logs:[]};}
}
async function loadMarketReferenceSnapshot(){
 return {
  ok:true,status:"approved_native_curve_sources_only",read_only:true,
  independent_attestation:false,executable_quotes:false,
  checked_at:new Date().toISOString(),
  prelaunch_policy:"NATIVE_CURVE_ONLY_VOLUME_DEFERRED_UNTIL_POST_LAUNCH",
  prelaunch_validation_passed:true,
  observations:[],
  approved_sources:{
   USDC_NBD:{provider:"Meteora DBC",pool:DBC_POOL,base_token:NBD,quote_token:USDC},
   NBB_USDG:{provider:"PonsFamily launchpad",curve:CURVE,base_token:NBB,quote_token:USDG}
  },
  independent_market_references_required:false,
  volume_24h_required_prelaunch:false,
  blockers:[]
 };
}
async function meteoraSdkExactInQuote(amountRaw:string,swapBaseForQuote:boolean):Promise<any>{
 try{
  const connection=new Connection(SOL_RPC,"confirmed"),client=new DynamicBondingCurveClient(connection,"confirmed");
  const poolKey=new PublicKey(DBC_POOL),owner=new PublicKey(SW);
  const state=await client.state.getPoolWithKind(poolKey);
  if(!state?.virtualPool)throw new Error("Meteora DBC pool state not found");
  const virtualPool=state.virtualPool;
  const configState=await client.state.getPoolConfigWithKind(virtualPool.poolState.config);
  if(!configState?.poolConfig)throw new Error("Meteora DBC pool config not found");
  const config=configState.poolConfig;
  const baseMint=new PublicKey(virtualPool.poolState.baseMint).toBase58(),quoteMint=new PublicKey(config.quoteMint).toBase58();
  if(baseMint!==NBD||quoteMint!==USDC)throw new Error("Meteora DBC pool/base/quote mint identity mismatch");
  const slot=await connection.getSlot("confirmed"),blockTime=await connection.getBlockTime(slot);
  if(blockTime===null||Date.now()/1000-blockTime<0||Date.now()/1000-blockTime>60)throw new Error("Meteora DBC state is stale");
  const activationType=Number(config.activationType),currentPoint=activationType===0?slot:activationType===1?blockTime:null;
  if(currentPoint===null||!Number.isSafeInteger(currentPoint)||currentPoint<=0)throw new Error("Meteora DBC activation currentPoint unavailable");
  const activationPoint=Number(virtualPool.poolState.activationPoint);
  if(!Number.isSafeInteger(activationPoint)||activationPoint<=0||currentPoint<activationPoint)throw new Error("Meteora DBC pool is not activated");
  const preTradeSqrtPrice=String((virtualPool.poolState as any).sqrtPrice??"");
  if(!/^[1-9][0-9]*$/.test(preTradeSqrtPrice))throw new Error("Meteora DBC pre-trade sqrtPrice unavailable");
  const direction=swapBaseForQuote?"NBD_TO_USDC" as const:"USDC_TO_NBD" as const;
  const quote:any=client.pool.swapQuote2({virtualPool,config,swapBaseForQuote,swapMode:SwapMode.ExactIn,amountIn:new BN(amountRaw),slippageBps:50,hasReferral:false,currentPoint:new BN(String(currentPoint))});
  const outputRaw=String(quote?.outputAmount??""),minimumRaw=String(quote?.minimumAmountOut??""),nextSqrtPrice=String(quote?.nextSqrtPrice??"");
  if(!/^[1-9][0-9]*$/.test(outputRaw)||!/^[1-9][0-9]*$/.test(minimumRaw)||BigInt(minimumRaw)>=BigInt(outputRaw)||!/^[1-9][0-9]*$/.test(nextSqrtPrice))throw new Error("Meteora DBC exact-input quote fields invalid");
  if(BigInt(String(quote.amountLeft??"0"))!==0n)throw new Error("Meteora DBC exact-input quote left unfilled input");
  const priceImpactBps=calculateLeg1DbcPriceImpactBps({direction,pre_trade_sqrt_price:preTradeSqrtPrice,post_trade_sqrt_price:nextSqrtPrice});
  const built=await client.pool.swap2({pool:poolKey,owner,payer:owner,amountIn:new BN(amountRaw),minimumAmountOut:quote.minimumAmountOut,swapBaseForQuote,swapMode:SwapMode.ExactIn,referralTokenAccount:null});
  if(!Array.isArray(built?.instructions)||built.instructions.length===0)throw new Error("Meteora DBC unsigned swap instructions unavailable");
  const latest=await connection.getLatestBlockhash("confirmed");
  const tx=new Transaction({feePayer:owner,recentBlockhash:latest.blockhash}).add(...built.instructions);
  const serialized=tx.serialize({requireAllSignatures:false,verifySignatures:false});
  let binary="";for(const byte of serialized)binary+=String.fromCharCode(byte);
  const simulated=await simulateUnsignedOrder(btoa(binary));
  const simulationOk=simulated?.ok===true;
  const evidence={
   direction,pool_address:DBC_POOL,base_mint:baseMint,quote_mint:quoteMint,
   input_mint:swapBaseForQuote?NBD:USDC,output_mint:swapBaseForQuote?USDC:NBD,
   input_raw:amountRaw,output_raw:outputRaw,minimum_output_raw:minimumRaw,
   input_decimals:6,output_decimals:6,price_impact_bps:priceImpactBps,
   price_impact_source:"pre_trade_vs_post_trade_sqrt_price_curve_movement",
   trading_fee_raw:String(quote.tradingFee??""),protocol_fee_raw:String(quote.protocolFee??""),referral_fee_raw:String(quote.referralFee??""),
   observed_at:new Date(blockTime*1000).toISOString(),slot,current_point:Number(currentPoint),activation_type:activationType,
   simulation_ok:simulationOk,unsigned_transaction_built:true,sdk_quote_succeeded:true
  };
  const validation=validateLeg1DbcEvidence(evidence,{direction,input_raw:amountRaw,max_age_seconds:60,max_slippage_bps:50});
  await recordProviderCircuitResult("meteora_dbc",validation.verified,validation.verified?undefined:JSON.stringify(validation));
  return {ok:validation.verified,...evidence,validation,actual_input_raw:String(quote.actualInputAmount??amountRaw),amount_left_raw:String(quote.amountLeft??"0"),unsigned_simulation:simulated,sole_market_source:"Meteora DBC",external_market_reference_required:false,signing_enabled:false,broadcasting_enabled:false};
 }catch(e){await recordProviderCircuitResult("meteora_dbc",false,e instanceof Error?e.message:String(e));return {ok:false,error:e instanceof Error?e.message:String(e),sole_market_source:"Meteora DBC"};}
}
async function jup(input:string,output:string,amount:string,key:string,id:string){
 const u=new URL("https://api.jup.ag/swap/v2/order");
 u.searchParams.set("inputMint",input);u.searchParams.set("outputMint",output);u.searchParams.set("amount",amount);
 u.searchParams.set("taker",SW);u.searchParams.set("maxSupportedTransactionVersion","0");
 const h:Record<string,string>={};if(key)h["x-api-key"]=key;
 let r:Response|null=null,b:any={},retryCount=0,retryAfterSeconds:number|null=null;
 for(let attempt=0;attempt<3;attempt++){
  const gap=Math.max(0,500-(Date.now()-lastJupiterRequestAt));if(gap)await wait(gap);
  r=await fetch(u,{headers:h,signal:AbortSignal.timeout(20000)});lastJupiterRequestAt=Date.now();
  b=await r.json().catch(()=>({}));
  if(r.status!==429||attempt===2)break;
  const ra=r.headers.get("retry-after"),parsed=ra?Number(ra):NaN;
  retryAfterSeconds=Number.isFinite(parsed)&&parsed>=0?Math.min(parsed,8):null;
  const delay=retryAfterSeconds!==null?Math.max(500,retryAfterSeconds*1000):Math.min(4000,1000*(attempt+1));
  retryCount++;await wait(delay);
 }
 const out=b.outAmount==null?null:String(b.outAmount),rid=b.requestId??null;
 const transactionReady=typeof b.transaction==="string"&&b.transaction.length>0&&typeof rid==="string"&&rid.length>0;
 const simulation=transactionReady?await simulateUnsignedOrder(b.transaction):null;
 const dbc:any=await meteoraSdkExactInQuote(amount,input===NBD);
 const curveOutput=dbc.ok&&dbc.output_raw?BigInt(dbc.output_raw):0n;
 const jupiterOutput=out&&/^\d+$/.test(out)?BigInt(out):0n;
 const differenceBps=curveOutput>0n&&jupiterOutput>0n?Number((curveOutput>jupiterOutput?curveOutput-jupiterOutput:jupiterOutput-curveOutput)*10000n/curveOutput):null;
 const curveConsistency=dbc.ok===true&&differenceBps!==null&&differenceBps<=50;
 const curveImpact=dbc.ok&&dbc.price_impact_bps!==null?dbc.price_impact_bps/100:null;
 const outUsdValue=output===USDC&&curveOutput>0n?Number(curveOutput)/1e6:output===NBD?Number(amount)/1e6:null;
 const validationQuote={...b,outUsdValue,priceImpact:curveImpact,priceImpactPct:curveImpact===null?null:String(curveImpact/100)};
 const validation=validateJupiterWalletOrder({quote:validationQuote,expectedInputMint:input,expectedOutputMint:output,expectedInputAmount:amount,takerWallet:SW,expectedTakerWallet:SW,simulationOk:simulation?.ok===true,valuationReferenceVerified:curveConsistency});
 const q=normalize(id,"Jupiter",SOL,SOL,input,output,String(b.inAmount??amount),out??"0",rid,b.feeBps??b.platformFee,{
  http_status:r?.status??0,request_id:rid,router:b.router??null,
  price_impact_pct:curveImpact,price_impact:curveImpact,
  provider_price_impact_pct:b.priceImpactPct??null,provider_price_impact:b.priceImpact??null,
  provider_out_usd_value:b.outUsdValue??null,approved_curve_evidence:{provider:"Meteora DBC",direction:dbc.direction??null,pool:DBC_POOL,output_raw:dbc.output_raw??null,minimum_output_raw:dbc.minimum_output_raw??null,price_impact_bps:dbc.price_impact_bps??null,verified:dbc.ok===true},
  jupiter_curve_output_difference_bps:differenceBps,curve_quote_consistent:curveConsistency,
  slippage_bps:b.slippageBps??null,minimum_output_raw:b.otherAmountThreshold??null,expire_at:b.expireAt??null,
  transaction_version:b.transactionVersion??null,last_valid_block_height:b.lastValidBlockHeight??null,
  retry_count:retryCount,retry_after_seconds:retryAfterSeconds,wallet_bound_order:true,taker_wallet:SW,
  transaction_created:transactionReady,read_only_simulation:simulation,wallet_order_validation:validation
 });
 q.quote_verified=validation.verified&&curveConsistency;
 await recordProviderCircuitResult("jupiter",q.quote_verified===true,q.quote_verified?undefined:"Jupiter order or Meteora DBC consistency check failed");
 q.wallet_bound_order=true;q.taker_wallet=SW;q.wallet_order_constructed=transactionReady;q.read_only_simulation=simulation;q.wallet_order_validation=validation;
 if(!q.quote_verified)q.error="Jupiter order failed DBC same-pool consistency or wallet-order validation: "+validation.failedChecks.join(",");
 return q;
}
function relayFeeDiagnostics(legs:any[]){
 const categories=["gas","relayer","relayerGas","relayerService","app","subsidized"];
 const audited=(Array.isArray(legs)?legs:[]).filter((q:any)=>q?.provider==="Relay").map((q:any)=>{
  const items:any[]=[];
  for(const fee of fees(q.fees)){
   if(!fee||typeof fee!=="object"){items.push({fee_type:"unclassified",raw_fee:fee,amount_usd:null});continue;}
   for(const category of categories){const item=(fee as any)[category];if(!item||typeof item!=="object")continue;const currency=item.currency??{};items.push({fee_type:category,currency_symbol:currency.symbol??null,currency_address:currency.address??null,chain_id:currency.chainId??null,amount_raw:item.amount??null,amount_formatted:item.amountFormatted??null,amount_usd:item.amountUsd??null,minimum_amount_raw:item.minimumAmount??null,classification:"PROVIDER_DISCLOSED_NOT_YET_CONFIRMED_SETTLED"});}
  }
  return {leg_id:q.id,provider:"Relay",route_id:q.route_id??null,disclosed_fee_items:items,disclosed_fee_item_count:items.length,all_fee_inclusion_semantics_confirmed:false};
 });
 return {status:"PROVIDER_DISCLOSED_RELAY_FEES_EXTRACTED_DIAGNOSTIC_ONLY",legs:audited,total_disclosed_fee_items:audited.reduce((n:number,x:any)=>n+x.disclosed_fee_item_count,0),usd_fee_total_not_aggregated:true,reason:"Fees are reported in different currencies and inclusion/settlement semantics are not independently confirmed; do not sum or deduct them as realized costs."};
}
function buildCostAudit(legs:any[],startUsdcRaw:string,finalUsdcRaw:string,relayDiagnostics:any[],observations:any[],marketStatus:string){
 const relayById=new Map(relayDiagnostics.map((x:any)=>[x.leg_id,x]));
 const prices:any={},priceEvidence:any={};
 for(const token of ["NBD","NBB","USDG"]){
  const rows=(Array.isArray(observations)?observations:[]).filter((x:any)=>x?.token===token&&Number(x?.price_usd)>0);
  const vals=rows.map((x:any)=>Number(x.price_usd)).filter((x:number)=>Number.isFinite(x)&&x>0).sort((a:number,b:number)=>a-b);
  if(vals.length){prices[token]=vals.length%2?vals[(vals.length-1)/2]:(vals[vals.length/2-1]+vals[vals.length/2])/2;priceEvidence[token]={method:"median of available market-reference prices",observations:rows.map((x:any)=>({source:x.source,price_usd:x.price_usd,is_fresh:x.is_fresh===true,is_independently_verified:x.is_independently_verified===true,age_seconds:x.age_seconds,source_quote_id:x.source_quote_id}))};}
 }
 const rows=legs.map((q:any)=>{
  const disclosed:any[]=[];
  if(q.provider==="Relay"){const d:any=relayById.get(q.id);for(const f of d?.disclosed_fee_items??[])disclosed.push({...f,classification:"PROVIDER_DISCLOSED_SEMANTICS_UNCONFIRMED"});}
  else if(q.provider==="Jupiter"){for(const f of q.fees??[])disclosed.push({raw_fee_field:f,currency:null,amount:null,amount_usd:null,classification:"UNPARSED_PROVIDER_FEE_FIELD"});}
  else if(q.provider==="PonsFamily eth_call")disclosed.push({classification:"PONS_ONCHAIN_FEE_SCHEDULE_INCLUDED_IN_NET_CURVE_QUOTE",fee_schedule:q.fee_schedule??null,additional_fee_deduction_required:false});
  const assetSymbol=(chain:number,address:string)=>{const a=String(address??"").toLowerCase();if(chain===SOL&&a===USDC.toLowerCase())return "USDC";if(chain===SOL&&a===NBD.toLowerCase())return "NBD";if(chain===RH&&a===NBB.toLowerCase())return "NBB";if(chain===RH&&a===USDG.toLowerCase())return "USDG";return "UNKNOWN";};const it=assetSymbol(q.input_chain_id,q.input_asset),ot=assetSymbol(q.output_chain_id,q.output_asset);
  const ia=Number(formatUnitsRaw(q.input_raw,q.input_decimals)),oa=Number(formatUnitsRaw(q.output_raw,q.output_decimals));
  const ip=prices[it]??null,op=prices[ot]??null,iv=ip===null?null:ia*ip,ov=op===null?null:oa*op,diff=iv===null||ov===null?null:iv-ov;
  const pct=ot==="NBD"?2:ot==="NBB"?4:0;
  return {leg_id:q.id,provider:q.provider,input_asset:q.input_asset,input_amount:formatUnitsRaw(q.input_raw,q.input_decimals),input_amount_raw:q.input_raw,input_decimals:q.input_decimals,output_asset:q.output_asset,output_amount:formatUnitsRaw(q.output_raw,q.output_decimals),output_amount_raw:q.output_raw,output_decimals:q.output_decimals,reference_input_price_usd:ip,reference_output_price_usd:op,reference_input_value_usd:iv===null?null:iv.toFixed(8),reference_output_value_usd:ov===null?null:ov.toFixed(8),indicative_mark_to_market_difference_usd:diff===null?null:diff.toFixed(8),indicative_mark_to_market_loss_usd:diff===null?null:Math.max(0,diff).toFixed(8),user_stated_output_token_fee_assumption_pct:pct,assumed_fee_amount_output_tokens:pct?(oa*pct/100).toFixed(12):"0",assumed_fee_value_usd:pct&&op!==null?(oa*pct/100*op).toFixed(8):null,fee_assumption_note:pct?"User-stated 2% NBD / 4% NBB assumption shown only; not deducted because quote may already be net of token tax.":"No user-stated token fee assumption applies to this output asset.",quote_id:q.route_id??q.request_id??null,quote_time:q.quoted_at??null,quote_verified:q.quote_verified===true,disclosed_fee_items:disclosed,fee_inclusion_in_quote:"UNKNOWN_NOT_ADDED_AGAIN",cost_confirmation:"UNCONFIRMED"};
 });
 const delta=BigInt(finalUsdcRaw)-BigInt(startUsdcRaw);
 return {status:"PER_LEG_REFERENCE_VALUE_AUDIT_NOT_REALIZED_PNL",comparable_start_asset:"USDC",starting_usdc:formatUnitsRaw(startUsdcRaw,6),quoted_final_usdc:formatUnitsRaw(finalUsdcRaw,6),quoted_difference_usdc:formatUnitsRaw(delta.toString(),6),quote_difference_is_not_confirmed_profit:true,market_reference_status:marketStatus,reference_prices_usd:prices,reference_price_evidence:priceEvidence,usd_mark_to_market_disabled:true,stablecoin_parity_assumed:false,legs:rows,relay_disclosed_fee_summary:relayDiagnostics,token_fee_assumptions:{NBD_output_transfer_fee_pct:2,NBB_output_transfer_fee_pct:4,source:"user-stated assumptions",counted_against_cycle_pnl:false,reason:"May already be reflected in quoted token output; shown separately to avoid double counting."},separately_deducted_fees_usd:"0",reason_no_fee_deduction:"Provider and token fee inclusion semantics are not independently confirmed, so no second deduction is applied.",unresolved_cost_categories:["Jupiter fee-field meaning and inclusion","Relay fee inclusion and settlement currency","Pons execution gas and curve transaction costs","wallet/network gas on all legs","bridge/relayer settlement and failure/refund costs","slippage between quote and execution","quote expiry and block movement","whether 2% NBD and 4% NBB are transfer taxes, swap taxes, or network gas"],all_in_costs_confirmed:false,read_only:true,execution_authorized:false};
}

Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return response({ok:false,error:"GET only",read_only:true},405);
 const u=new URL(req.url),usd=Number(u.searchParams.get("amount_usdc")??"0.30"),leg1Only=u.searchParams.get("leg1_only")==="true";
 if(!Number.isFinite(usd)||usd<=0||usd>10)return response({ok:false,error:"amount_usdc must be >0 and <=10"},400);
 const legs:any[]=[];let stage="starting",allowanceReadiness:any=null,market:any={ok:false,status:"unavailable"};
 try{
  stage="market_reference_snapshot";market=await loadMarketReferenceSnapshot();
  if(market.prelaunch_validation_passed!==true)return response({ok:false,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:"PRELAUNCH_BONDING_CURVE_EVIDENCE_BLOCKED",read_only:true,diagnostic_only:true,market_reference_snapshot:market,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});
  const raw=BigInt(Math.round(usd*1e6)).toString(),jk=Deno.env.get("JUPITER_API_KEY")??"",rk=Deno.env.get("RELAY_API_KEY")??"";
  stage="entry_usdc_to_nbd";const a=await jup(USDC,NBD,raw,jk,stage);legs.push(a);
  if(leg1Only)return response({ok:a.quote_verified&&market.prelaunch_validation_passed===true,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:a.quote_verified&&market.prelaunch_validation_passed===true?"LEG1_WALLET_ORDER_SIMULATED_DIAGNOSTIC_ONLY":"LEG1_WALLET_ORDER_NOT_VERIFIED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,leg1:a,checks:{central_wallet_taker_bound:a.taker_wallet===SW,unsigned_order_constructed:a.wallet_order_constructed===true,minimum_output_buffer_verified:a.wallet_order_validation?.failedChecks?.includes("POSITIVE_MINIMUM_OUTPUT_BUFFER_REQUIRED")===false,slippage_verified:a.wallet_order_validation?.failedChecks?.includes("POSITIVE_SLIPPAGE_BPS_REQUIRED")===false,output_usd_value_verified:a.wallet_order_validation?.failedChecks?.includes("POSITIVE_OUTPUT_USD_VALUE_REQUIRED")===false,read_only_simulation_passed:a.read_only_simulation?.ok===true,failed_checks:a.wallet_order_validation?.failedChecks??[]},execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});
  if(!a.quote_verified)throw new Error("Jupiter entry wallet-bound order or unsigned simulation failed.");
  stage="entry_nbd_to_nbb";const b=await relay(SOL,RH,SW,RW,NBD,NBB,a.output_raw,rk,stage);legs.push(b);
  if(!b.quote_verified)throw new Error("Relay entry quote unavailable or wallet identity unverified.");
  if(Number(b.reported_output_currency?.chainId)!==RH||String(b.reported_output_currency?.address??"").toLowerCase()!==NBB.toLowerCase())throw new Error("Relay entry output token identity mismatch.");
  stage="pons_curve_identity";
  const [chain,block]=await Promise.all([rpc("eth_chainId",[]),rpc("eth_blockNumber",[])]);
   const [pairRaw,tokenRaw,nativeRaw,qd,td,feeBaseRaw,feeCreatorRaw]=await Promise.all([
    call(CURVE,encodeFunctionData({abi,functionName:"pairToken"}),undefined,block),
    call(CURVE,encodeFunctionData({abi,functionName:"token"}),undefined,block),
    call(CURVE,encodeFunctionData({abi,functionName:"isNativeQuote"}),undefined,block),
    dec(USDG),dec(NBB),
    call(CURVE,encodeFunctionData({abi,functionName:"feeBps"}),undefined,block),
    call(CURVE,encodeFunctionData({abi,functionName:"creatorTaxBps"}),undefined,block)
   ]);
   const ponsBlockData=await rpc("eth_getBlockByNumber",[block,false]);const ponsBlockTime=Number(BigInt(ponsBlockData.timestamp)),ponsAge=Math.floor(Date.now()/1000-ponsBlockTime);const feeBaseBps=Number(BigInt(feeBaseRaw)),feeCreatorBps=Number(BigInt(feeCreatorRaw)),feeTotalBps=feeBaseBps+feeCreatorBps;if(ponsAge<0||ponsAge>60)throw new Error("PonsFamily curve state is stale");if(!Number.isInteger(feeBaseBps)||!Number.isInteger(feeCreatorBps)||feeBaseBps<0||feeCreatorBps<0||feeTotalBps>10000)throw new Error("PonsFamily on-chain fee schedule invalid");
   const pair="0x"+String(pairRaw).slice(-40),token="0x"+String(tokenRaw).slice(-40),blockNo=BigInt(block).toString();
  if(Number(BigInt(chain))!==RH||pair.toLowerCase()!==USDG.toLowerCase()||token.toLowerCase()!==NBB.toLowerCase()||BigInt(nativeRaw)!==0n||qd!==6||td!==18)throw new Error("Pons curve identity check failed.");
   await recordProviderCircuitResult("pons_family",true);
  stage="entry_nbb_to_usdg";
  const bRaw=BigInt(b.output_raw);
  const [allowHex,balanceHex]=await Promise.all([call(NBB,encodeFunctionData({abi:erc,functionName:"allowance",args:[RW,CURVE]}),undefined,block),call(NBB,encodeFunctionData({abi:erc,functionName:"balanceOf",args:[RW]}),undefined,block)]);
  const allowance=decodeFunctionResult({abi:erc,functionName:"allowance",data:allowHex}) as bigint;
  const balance=decodeFunctionResult({abi:erc,functionName:"balanceOf",data:balanceHex}) as bigint;
  allowanceReadiness={required_nbb:formatUnitsRaw(bRaw.toString(),18),current_allowance_nbb:formatUnitsRaw(allowance.toString(),18),wallet_balance_nbb:formatUnitsRaw(balance.toString(),18),allowance_sufficient:allowance>=bRaw,balance_sufficient:balance>=bRaw,approval_created:false,approval_signed:false,approval_broadcast:false};
  if(allowance<bRaw||balance<bRaw)return response({ok:false,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:"PARTIAL_ALLOWANCE_BLOCKED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,partial_legs:legs,allowance_readiness:allowanceReadiness,failed_stage:stage,quotes_skipped_after_block:true,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});
  const sellHex=await call(CURVE,encodeFunctionData({abi,functionName:"sell",args:[bRaw,0n,RW]}),RW,block);
  const cRaw=decodeFunctionResult({abi,functionName:"sell",data:sellHex}) as bigint;
   if(cRaw<=0n)throw new Error("PonsFamily sell eth_call returned zero.");
   const sellMin=(cRaw*9950n+9999n)/10000n;
   const sellProtected=decodeFunctionResult({abi,functionName:"sell",data:await call(CURVE,encodeFunctionData({abi,functionName:"sell",args:[bRaw,sellMin,RW]}),RW,block)}) as bigint;
   const sellSmallInput=bRaw/20n>0n?bRaw/20n:1n;
   const sellSmall=decodeFunctionResult({abi,functionName:"sell",data:await call(CURVE,encodeFunctionData({abi,functionName:"sell",args:[sellSmallInput,0n,RW]}),RW,block)}) as bigint;
   const sellRate=Number(cRaw)/Number(bRaw),sellSmallRate=Number(sellSmall)/Number(sellSmallInput);
   const sellImpactBps=Number.isFinite(sellRate)&&Number.isFinite(sellSmallRate)&&sellSmallRate>0&&sellRate<=sellSmallRate?Math.round((sellSmallRate-sellRate)/sellSmallRate*10000):null;
   const sellLeg=normalize(stage,"PonsFamily eth_call",RH,RH,NBB,USDG,bRaw.toString(),cRaw.toString(),"pons-family:"+CURVE+":block:"+blockNo+":sell",[],{observed_block:blockNo,observed_at:new Date(ponsBlockTime*1000).toISOString(),state_age_seconds:ponsAge,minimum_output_raw:sellMin.toString(),min_output_raw:sellMin.toString(),protected_output_raw:sellProtected.toString(),protected_simulation_passed:sellProtected>=sellMin,price_impact_bps:sellImpactBps,price_impact_source:"same_pons_curve_small_trade_reference",fee_schedule:{verified:true,base_fee_bps:feeBaseBps,creator_tax_bps:feeCreatorBps,total_fee_bps:feeTotalBps,source:"PonsFamily on-chain feeBps()/creatorTaxBps() getters",fees_already_included_in_curve_quote_output:true,additional_fee_deduction_required:false},market_price_source:"PonsFamily launchpad only",curve:CURVE});
   sellLeg.quote_verified=sellLeg.quote_verified&&sellProtected>=sellMin&&sellImpactBps!==null&&ponsAge<=60;
   await recordProviderCircuitResult("pons_family",sellLeg.quote_verified===true,sellLeg.quote_verified?undefined:"PonsFamily sell quote, protection or impact check failed");
   legs.push(sellLeg);
   stage="return_usdg_to_nbb";
   const [usdgBalanceHex,usdgAllowanceHex]=await Promise.all([
    call(USDG,encodeFunctionData({abi:erc,functionName:"balanceOf",args:[RW]}),undefined,block),
    call(USDG,encodeFunctionData({abi:erc,functionName:"allowance",args:[RW,CURVE]}),undefined,block)
   ]);
   const usdgBalance=decodeFunctionResult({abi:erc,functionName:"balanceOf",data:usdgBalanceHex}) as bigint;
   const usdgAllowance=decodeFunctionResult({abi:erc,functionName:"allowance",data:usdgAllowanceHex}) as bigint;
   if(usdgBalance<cRaw||usdgAllowance<cRaw)return response({ok:false,evaluator:"round_cycle_diagnostic_quote_audit",version:7,status:"PARTIAL_PONS_USDG_BALANCE_OR_ALLOWANCE_BLOCKED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,partial_legs:legs,allowance_readiness:{...allowanceReadiness,required_usdg:formatUnitsRaw(cRaw.toString(),6),usdg_balance:formatUnitsRaw(usdgBalance.toString(),6),usdg_allowance:formatUnitsRaw(usdgAllowance.toString(),6),usdg_balance_sufficient:usdgBalance>=cRaw,usdg_allowance_sufficient:usdgAllowance>=cRaw},failed_stage:stage,quotes_skipped_after_block:true,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});
   const buyHex=await call(CURVE,encodeFunctionData({abi,functionName:"buy",args:[cRaw,0n,RW]}),RW,block);
        const dRaw=decodeFunctionResult({abi,functionName:"buy",data:buyHex}) as bigint;
   if(dRaw<=0n)throw new Error("PonsFamily buy eth_call returned zero.");
   const buyMin=(dRaw*9950n+9999n)/10000n;
   const buyProtected=decodeFunctionResult({abi,functionName:"buy",data:await call(CURVE,encodeFunctionData({abi,functionName:"buy",args:[cRaw,buyMin,RW]}),RW,block)}) as bigint;
   const buySmallInput=cRaw/20n>0n?cRaw/20n:1n;
   const buySmall=decodeFunctionResult({abi,functionName:"buy",data:await call(CURVE,encodeFunctionData({abi,functionName:"buy",args:[buySmallInput,0n,RW]}),RW,block)}) as bigint;
   const buyRate=Number(dRaw)/Number(cRaw),buySmallRate=Number(buySmall)/Number(buySmallInput);
   const buyImpactBps=Number.isFinite(buyRate)&&Number.isFinite(buySmallRate)&&buySmallRate>0&&buyRate<=buySmallRate?Math.round((buySmallRate-buyRate)/buySmallRate*10000):null;
   const buyLeg=normalize(stage,"PonsFamily eth_call",RH,RH,USDG,NBB,cRaw.toString(),dRaw.toString(),"pons-family:"+CURVE+":block:"+blockNo+":buy",[],{observed_block:blockNo,observed_at:new Date(ponsBlockTime*1000).toISOString(),state_age_seconds:ponsAge,minimum_output_raw:buyMin.toString(),min_output_raw:buyMin.toString(),protected_output_raw:buyProtected.toString(),protected_simulation_passed:buyProtected>=buyMin,price_impact_bps:buyImpactBps,price_impact_source:"same_pons_curve_small_trade_reference",fee_schedule:{verified:true,base_fee_bps:feeBaseBps,creator_tax_bps:feeCreatorBps,total_fee_bps:feeTotalBps,source:"PonsFamily on-chain feeBps()/creatorTaxBps() getters",fees_already_included_in_curve_quote_output:true,additional_fee_deduction_required:false},market_price_source:"PonsFamily launchpad only",curve:CURVE});
   buyLeg.quote_verified=buyLeg.quote_verified&&buyProtected>=buyMin&&buyImpactBps!==null&&ponsAge<=60;
   await recordProviderCircuitResult("pons_family",buyLeg.quote_verified===true,buyLeg.quote_verified?undefined:"PonsFamily buy quote, protection or impact check failed");
   legs.push(buyLeg);
   stage="return_nbb_to_nbd";const e=await relay(RH,SOL,RW,SW,NBB,NBD,dRaw.toString(),rk,stage);legs.push(e);
  if(!e.quote_verified)throw new Error("Relay return quote unavailable or wallet identity unverified.");
  if(Number(e.reported_output_currency?.chainId)!==SOL||String(e.reported_output_currency?.address??"").toLowerCase()!==NBD.toLowerCase())throw new Error("Relay return output token identity mismatch.");
  stage="return_nbd_to_usdc";const f=await jup(NBD,USDC,e.output_raw,jk,stage);legs.push(f);
  if(!f.quote_verified)throw new Error("Jupiter final quote unavailable or untraceable.");
  const expected=[["entry_usdc_to_nbd",USDC,NBD,SOL,SOL],["entry_nbd_to_nbb",NBD,NBB,SOL,RH],["entry_nbb_to_usdg",NBB,USDG,RH,RH],["return_usdg_to_nbb",USDG,NBB,RH,RH],["return_nbb_to_nbd",NBB,NBD,RH,SOL],["return_nbd_to_usdc",NBD,USDC,SOL,SOL]];
  const identity=expected.every(([id,ia,oa,ic,oc])=>{const q:any=legs.find(x=>x.id===id);return q&&q.input_asset===ia&&q.output_asset===oa&&q.input_chain_id===ic&&q.output_chain_id===oc&&q.quote_verified;});
  const continuity=legs.length===6&&legs.slice(0,5).every((q,i)=>q.output_raw===legs[i+1].input_raw);
  const relayDiag=relayFeeDiagnostics(legs);
  const costAudit=buildCostAudit(legs,raw,f.output_raw,relayDiag.legs,market?.observations??[],market?.status??"unknown");
  const dbcEntry=legs.find((x:any)=>x.id==="entry_usdc_to_nbd"),dbcExit=legs.find((x:any)=>x.id==="return_nbd_to_usdc");
  const relayEntry=legs.find((x:any)=>x.id==="entry_nbd_to_nbb"),relayReturn=legs.find((x:any)=>x.id==="return_nbb_to_nbd");
  const ponsSell=legs.find((x:any)=>x.id==="entry_nbb_to_usdg"),ponsBuy=legs.find((x:any)=>x.id==="return_usdg_to_nbb");
  const leg2Evidence={
   verified:dbcEntry?.quote_verified===true&&relayEntry?.quote_verified===true&&ponsSell?.quote_verified===true&&
    String(dbcEntry?.output_raw??"")===String(relayEntry?.input_raw??"")&&String(relayEntry?.output_raw??"")===String(ponsSell?.input_raw??""),
   input_asset:"NBD",input_price_source:"Meteora DBC",input_curve_leg_id:"entry_usdc_to_nbd",
   output_asset:"NBB",output_price_source:"PonsFamily launchpad",output_curve_leg_id:"entry_nbb_to_usdg",
   dbc_nbd_output_raw:dbcEntry?.output_raw??null,relay_nbd_input_raw:relayEntry?.input_raw??null,
   relay_nbb_output_raw:relayEntry?.output_raw??null,pons_nbb_input_raw:ponsSell?.input_raw??null,
   external_market_reference_required:false
  };
  const leg5Evidence={
   verified:ponsBuy?.quote_verified===true&&relayReturn?.quote_verified===true&&dbcExit?.quote_verified===true&&
    String(ponsBuy?.output_raw??"")===String(relayReturn?.input_raw??"")&&String(relayReturn?.output_raw??"")===String(dbcExit?.input_raw??""),
   input_asset:"NBB",input_price_source:"PonsFamily launchpad",input_curve_leg_id:"return_usdg_to_nbb",
   output_asset:"NBD",output_price_source:"Meteora DBC",output_curve_leg_id:"return_nbd_to_usdc",
   pons_nbb_output_raw:ponsBuy?.output_raw??null,relay_nbb_input_raw:relayReturn?.input_raw??null,
   relay_nbd_output_raw:relayReturn?.output_raw??null,dbc_nbd_input_raw:dbcExit?.input_raw??null,
   external_market_reference_required:false
  };
  if(relayEntry)relayEntry.market_price_evidence=leg2Evidence;
  if(relayReturn)relayReturn.market_price_evidence=leg5Evidence;
  const valuationGates={
   nbd:{ok:dbcEntry?.quote_verified===true&&dbcExit?.quote_verified===true,source:"Meteora DBC bonding curve only",pool:DBC_POOL,entry_direction:"USDC_TO_NBD",exit_direction:"NBD_TO_USDC",external_market_reference_required:false},
   nbb_usdg:{ok:ponsSell?.quote_verified===true&&ponsBuy?.quote_verified===true,source:"PonsFamily launchpad only",curve:CURVE,sell_direction:"NBB_TO_USDG",buy_direction:"USDG_TO_NBB",external_market_reference_required:false},
   leg2_nbd_to_nbb:leg2Evidence,
   leg5_nbb_to_nbd:leg5Evidence
  };
  const marketValuationOk=valuationGates.nbd.ok&&valuationGates.nbb_usdg.ok&&leg2Evidence.verified&&leg5Evidence.verified;
  const quoteReturn=Number(BigInt(f.output_raw))/1e6;
  const bonus={verified:false,status:"BLOCKED_UNTIL_FINALIZED_LEG5_RECEIPT_AND_VERIFIED_COSTS",separate_from_arbitrage_pnl:true,funded_from_verified_inventory:false,exact_dbc_bonus_quote_verified:false,target_return_bps_range:[200,500],required_bonus_nbd_raw:null,verified_cost_usdc_raw:null,final_usdc_after_bonus_raw:null,sizing_method:"shared exact-size DBC bonus-sizing engine; minimum NBD amount is searched against Meteora DBC NBD_TO_USDC quotes, never unit parity or arbitrary top-up",failed_checks:["Leg 5 finalized NBD receipt is not attached to this quote-only diagnostic.","All-in gas, Relay and provider costs are not yet fully verified and valued in USDC.","Central-wallet NBD inventory must be checked against the exact-size DBC bonus quote."]};
  const diagnosticCycle={starting_usdc:usd,indicative_final_usdc:quoteReturn,final_usdc_after_bonus:null,system_net_after_subsidy_usdc:null,participant_profit_is_platform_subsidized:true,system_result_label:"PARTICIPANT_BONUS_NOT_YET_SIZED"};
  const sixLegQuoteLinkageReady=identity&&continuity&&legs.length===6;
  return response({ok:identity&&continuity,evaluator:"round_cycle_diagnostic_quote_audit",version:7,status:identity&&continuity?"SIX_QUOTES_COLLECTED_DIAGNOSTIC_ONLY":"QUOTE_OR_CONTINUITY_FAILED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,valuation_gates:valuationGates,market_valuation_ok:marketValuationOk,legs,cost_audit:costAudit,relay_fee_diagnostics:relayDiag,allowance_readiness:allowanceReadiness,diagnostic_cycle:diagnosticCycle,central_wallet_nbd_bonus:bonus,six_leg_quote_linkage_ready:sixLegQuoteLinkageReady,six_leg_settlement_receipts_verified:false,checks:{all_six_quotes_present:legs.length===6,all_asset_identities_verified:identity,amount_continuity_verified:continuity,all_curve_valuations_verified:marketValuationOk},execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false,warning:"This is quote-only evidence. Meteora DBC is the sole USDC/NBD source; PonsFamily is the sole NBB/USDG source. Relay route quotes do not prove finalized cross-chain settlement. Central-wallet bonus remains separate and blocked until actual Leg 5 receipts and verified costs exist."});
 }catch(e){const message=e instanceof Error?e.message:String(e);if(stage==="entry_usdc_to_nbd"||stage==="return_nbd_to_usdc")await recordProviderCircuitResult("jupiter",false,message);if(stage==="entry_nbd_to_nbb"||stage==="return_nbb_to_nbd")await recordProviderCircuitResult("relay",false,message);if(stage.startsWith("pons_")||stage==="entry_nbb_to_usdg"||stage==="return_usdg_to_nbb")await recordProviderCircuitResult("pons_family",false,message);return response({ok:false,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:"PARTIAL_DIAGNOSTIC",read_only:true,diagnostic_only:true,market_reference_snapshot:market,failed_stage:stage,partial_legs:legs,allowance_readiness:allowanceReadiness,error:message,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});}
});