import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {encodeFunctionData,decodeFunctionResult,parseAbi} from "npm:viem@2.21.54";
import { validateJupiterWalletOrder } from "../_shared/jupiter-wallet-order-contract.ts";
import { validateBondingCurveEvidence, type BondingCurveSimulationEvidence } from "../_shared/bonding-curve-evidence.ts";
import { inspectRelayQuoteSteps } from "../_shared/relay-readonly-step-inspection.ts";
import { checkRelayQuoteDirection } from "../_shared/relay-quote-direction.ts";
import { Connection, PublicKey } from "npm:@solana/web3.js@1.98.4";
import { DynamicBondingCurveClient, getSwapQuoteTransferFees } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";
import BN from "npm:bn.js@5.2.1";
const SOL=792703809,RH=4663,SW="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY",RW="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_RPC="https://api.mainnet-beta.solana.com";
const DBC_POOL="3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx",USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168",NBB="0xfc786a3d29753aea901020c628e57354a1361690",PONS_V2_FACTORY="0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e",CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b",RPC="https://rpc.mainnet.chain.robinhood.com";
const H={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const abi=parseAbi(["function buy(uint256 quoteIn,uint256 minTokensOut,address recipient) payable returns(uint256 tokensOut)","function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function isNativeQuote() view returns(bool)","function pairToken() view returns(address)","function token() view returns(address)","function factory() view returns(address)","function getReserves() view returns(uint256 quoteReserve,uint256 tokenReserve)","function realQuoteReserve() view returns(uint256)","function sellableTokens() view returns(uint256)","function graduated() view returns(bool)","function readyToGraduate() view returns(bool)","function feeBps() view returns(uint256)","function creatorTaxBps() view returns(uint256)"]);
const ponsFactoryAbi=parseAbi(["function getLaunchedToken(address token) view returns ((address token,address curve,address deployer,address creatorFeeRecipient,address pairToken,uint256 graduationThreshold,uint24 poolFee,int24 tickSpacing,uint16 creatorTaxBps,bool buybackEnabled,uint8 phase,uint256 sweptQuote,uint256 sweptTokens,uint256 sweptAt,bool exists))"]);
const erc=parseAbi(["function decimals() view returns(uint8)","function allowance(address owner,address spender) view returns(uint256)","function balanceOf(address account) view returns(uint256)"]);

function fees(v:any){return Array.isArray(v)?v:(v==null?[]:[v]);}
function normalize(id:string,provider:string,ic:number,oc:number,ia:string,oa:string,ir:string,oraw:string,rid:string|null,fee:any,extra:any={}){const at=new Date().toISOString(),valid=!!rid&&/^\d+$/.test(ir)&&/^\d+$/.test(oraw)&&BigInt(ir)>0n&&BigInt(oraw)>0n;return {id,provider,input_chain_id:ic,output_chain_id:oc,input_asset:ia,output_asset:oa,input_raw:ir,output_raw:oraw,input_decimals:ia===NBB?18:6,output_decimals:oa===NBB?18:6,quote_verified:valid,quoted_at:at,route_id:rid,fees:fees(fee),...extra};}
let lastJupiterRequestAt=0;
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function simulateUnsignedOrder(transaction:string){
 try{
  const r=await fetch(SOL_RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:"six-leg-read-only-simulation",method:"simulateTransaction",params:[transaction,{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true,innerInstructions:false}]}),signal:AbortSignal.timeout(15000)});
  const b:any=await r.json().catch(()=>({}));
  if(!r.ok||b?.error)return {attempted:true,ok:false,http_status:r.status,error:b?.error?.message??"Solana simulation RPC failed",units_consumed:null,logs:[]};
  const value=b?.result?.value;
  if(!value)return {attempted:true,ok:false,http_status:r.status,error:"Solana simulation returned no result value",units_consumed:null,logs:[]};
  return {attempted:true,ok:value.err===null,http_status:r.status,error:value.err??null,units_consumed:value.unitsConsumed??null,logs:Array.isArray(value.logs)?value.logs.slice(0,8).map((line:string)=>String(line).slice(0,240)):[],context_slot:b?.result?.context?.slot??null,signature_verification_performed:false,recent_blockhash_replaced:true,note:"Unsigned transaction simulated only; no signing, broadcast, approval, or swap submission."};
 }catch(e){return {attempted:true,ok:false,error:e instanceof Error?e.message:String(e),units_consumed:null,logs:[]};}
}
function deriveMarketReference(snapshot:any,tokenSymbol:string){
 const rows=Array.isArray(snapshot?.observations)?snapshot.observations:[];
 const eligible=rows.filter((x:any)=>
  x?.token===tokenSymbol&&x?.is_fresh===true&&x?.status==="verified"&&
  x?.verification_method==="independent_market_quote_verifier"&&
  x?.is_independently_verified===true&&x?.source_independent===true&&
  x?.token_identity_verified===true&&x?.eligible_for_cross_check===true&&
  
  Number.isFinite(Number(x?.price_usd))&&Number(x.price_usd)>0&&
  typeof x?.source==="string"&&x.source.trim()!==""&&
  typeof x?.source_quote_id==="string"&&x.source_quote_id.trim()!==""
 );
 const bySource=new Map<string,any>();
 for(const row of eligible)if(!bySource.has(row.source))bySource.set(row.source,row);
 const refs=[...bySource.values()];
 if(refs.length<2)return {verified:false,price_usd:null,source_count:refs.length,sources:refs.map((x:any)=>x.source),reason:`At least two fresh, distinct, independently verified ${tokenSymbol} market-price sources are required; pre-launch volume and conventional pool-liquidity thresholds are not applicable to bonding-curve assets.`};
 const prices=refs.map((x:any)=>Number(x.price_usd)).sort((a:number,b:number)=>a-b);
 const mid=prices.length%2?prices[(prices.length-1)/2]:(prices[prices.length/2-1]+prices[prices.length/2])/2;
 return {verified:true,price_usd:mid,source_count:refs.length,sources:refs.map((x:any)=>({source:x.source,source_quote_id:x.source_quote_id,price_usd:x.price_usd,observed_at:x.observed_at,liquidity_usd:x.liquidity_usd,volume_24h_usd:x.volume_24h_usd}))};
}
async function jup(input:string,output:string,amount:string,key:string,id:string,market:any){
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
 const reference=deriveMarketReference(market,"NBD");
 const inputUi=Number(amount)/1e6,outputUi=Number(out??"0")/1e6;
 const referencePrice:number|null=reference.verified&&typeof reference.price_usd==="number"&&Number.isFinite(reference.price_usd)&&reference.price_usd>0?reference.price_usd:null;
 const inputUsd:number|null=input===USDC?inputUi:input===NBD&&referencePrice!==null?inputUi*referencePrice:null;
 const outputUsd:number|null=output===USDC?outputUi:output===NBD&&referencePrice!==null?outputUi*referencePrice:null;
 const independentlyDerivedImpact=typeof inputUsd==="number"&&inputUsd>0&&typeof outputUsd==="number"&&outputUsd>0?((inputUsd-outputUsd)/inputUsd)*100:null;
 const metricsVerified=independentlyDerivedImpact!==null;
 const validationQuote={...b,outUsdValue:metricsVerified?outputUsd:null,priceImpact:metricsVerified?independentlyDerivedImpact:null,priceImpactPct:metricsVerified?String(independentlyDerivedImpact/100):null};
 const validation=validateJupiterWalletOrder({quote:validationQuote,expectedInputMint:input,expectedOutputMint:output,expectedInputAmount:amount,takerWallet:SW,expectedTakerWallet:SW,simulationOk:simulation?.ok===true,valuationReferenceVerified:metricsVerified});
 const q=normalize(id,"Jupiter",SOL,SOL,input,output,String(b.inAmount??amount),out??"0",rid,b.feeBps??b.platformFee,{http_status:r?.status??0,request_id:rid,router:b.router??null,price_impact_pct:metricsVerified?String(independentlyDerivedImpact/100):null,price_impact:independentlyDerivedImpact,out_usd_value:outputUsd,provider_price_impact_pct:b.priceImpactPct??null,provider_price_impact:b.priceImpact??null,provider_out_usd_value:b.outUsdValue??null,independent_market_reference:reference,independent_input_usd_value:inputUsd,independent_output_usd_value:outputUsd,independent_market_metrics_verified:metricsVerified,slippage_bps:b.slippageBps??null,minimum_output_raw:b.otherAmountThreshold??null,expire_at:b.expireAt??null,transaction_version:b.transactionVersion??null,last_valid_block_height:b.lastValidBlockHeight??null,retry_count:retryCount,retry_after_seconds:retryAfterSeconds,wallet_bound_order:true,taker_wallet:SW,transaction_created:transactionReady,read_only_simulation:simulation,wallet_order_validation:validation});
 q.quote_verified=validation.verified;
 q.wallet_bound_order=true;q.taker_wallet=SW;q.wallet_order_constructed=transactionReady;q.read_only_simulation=simulation;q.wallet_order_validation=validation;
 if(!validation.verified)q.error="Jupiter wallet-bound order failed validation: "+validation.failedChecks.join(",");
 return q;
}
async function relay(oc:number,dc:number,user:string,recipient:string,ia:string,oa:string,amount:string,key:string,id:string){
 if(!key)throw new Error("RELAY_API_KEY secret missing");
 const r=await fetch("https://api.relay.link/quote/v3",{method:"POST",headers:{"content-type":"application/json","accept":"application/json","x-api-key":key},body:JSON.stringify({user,recipient,originChainId:oc,destinationChainId:dc,originCurrency:ia,destinationCurrency:oa,amount,tradeType:"EXACT_INPUT",subsidizeFees:false}),signal:AbortSignal.timeout(25000)});
 const b:any=await r.json().catch(()=>({}));
 const details=b?.details??{},input=details?.currencyIn??{},output=details?.currencyOut??{};
 const inputCurrency=input?.currency??{},outputCurrency=output?.currency??{};
 const inputRaw=input?.amount==null?null:String(input.amount),out=output?.amount==null?null:String(output.amount);
 const rid=typeof b?.requestId==="string"?b.requestId:null,steps=Array.isArray(b?.steps)?b.steps.length:0;
 const directionCheck=checkRelayQuoteDirection(b,{originChainId:oc,destinationChainId:dc,inputToken:ia,outputToken:oa,user,recipient},amount);
 const stepInspection=inspectRelayQuoteSteps(b?.steps,rid);
 const outputValid=out!==null&&/^\d+$/.test(out)&&BigInt(out)>0n;
 const quoteFound=r.ok&&steps>0&&outputValid;
 const quoteVerified=quoteFound&&directionCheck.valid&&stepInspection.valid;
 const q=normalize(id,"Relay",oc,dc,ia,oa,amount,out??"0",rid,b?.fees??details?.fees,{http_status:r.status,request_id:rid,steps_found:steps,input_amount_raw:inputRaw,input_amount_matches_request:inputRaw===amount,reported_output_currency:{chainId:outputCurrency?.chainId??null,address:outputCurrency?.address??null,symbol:outputCurrency?.symbol??null,decimals:outputCurrency?.decimals??null},reported_input_currency:{chainId:inputCurrency?.chainId??null,address:inputCurrency?.address??null,symbol:inputCurrency?.symbol??null,decimals:inputCurrency?.decimals??null},direction_check:directionCheck,step_inspection:stepInspection,quote_expires_at:details?.quoteExpiresAt??null,transaction_payload_received:stepInspection.steps.some((x:any)=>x.payload_present),transaction_submitted:false});
 q.quote_found=quoteFound;q.quote_verified=quoteVerified;
 if(!r.ok)q.error=String(b?.message??b?.error?.message??"Relay v3 request failed").slice(0,400);
 else if(!directionCheck.valid)q.error="Relay v3 returned a mismatched chain, token, or input amount: "+directionCheck.mismatches.join(",");
 else if(!stepInspection.valid)q.error="Relay v3 transaction payload inspection failed: "+String(stepInspection.reason);
 else if(!outputValid)q.error="Relay v3 output amount is missing or invalid.";
 return q;
}
async function rpc(m:string,p:any[]){const r=await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:m,params:p}),signal:AbortSignal.timeout(20000)});const b:any=await r.json().catch((e:any)=>({parse_error:String(e)}));if(!r.ok||b.error){const er=b.error??{};const tx=p?.[0]??{};throw new Error(JSON.stringify({rpc_method:m,http_status:r.status,rpc_code:er.code??null,rpc_message:er.message??"RH RPC failure",rpc_data:er.data??null,call_to:tx.to??null,call_from:tx.from??null,call_selector:typeof tx.data==="string"?tx.data.slice(0,10):null,block_tag:p?.[1]??null}));}return b.result;}
async function call(to:string,data:string,from?:string){return rpc("eth_call",[from?{to,data,from}:{to,data},"latest"]);}
async function verifyPonsV2Launch(){
 const factoryRaw=await call(CURVE,encodeFunctionData({abi,functionName:"factory"}));
 const curveFactory="0x"+String(factoryRaw).slice(-40);
 if(curveFactory.toLowerCase()!==PONS_V2_FACTORY.toLowerCase())throw new Error("Configured NBB curve is not wired to the official Pons V2 factory.");
 const data=encodeFunctionData({abi:ponsFactoryAbi,functionName:"getLaunchedToken",args:[NBB]});
 const [recordRaw,baseFeeRaw,creatorTaxRaw]=await Promise.all([call(PONS_V2_FACTORY,data),call(CURVE,encodeFunctionData({abi,functionName:"feeBps"})),call(CURVE,encodeFunctionData({abi,functionName:"creatorTaxBps"}))]);
 const decoded:any=decodeFunctionResult({abi:ponsFactoryAbi,functionName:"getLaunchedToken",data:recordRaw});
 const record=Array.isArray(decoded)&&decoded.length===1?decoded[0]:decoded;
 const field=(name:string,index:number)=>record?.[name]??record?.[index];
 const exists=field("exists",14)===true||BigInt(field("exists",14)??0)===1n;
 const token=String(field("token",0)??""),curve=String(field("curve",1)??""),pair=String(field("pairToken",4)??"");
 const phase=Number(BigInt(field("phase",10)??255));
 if(!exists||token.toLowerCase()!==NBB.toLowerCase()||curve.toLowerCase()!==CURVE.toLowerCase()||pair.toLowerCase()!==USDG.toLowerCase()||phase!==0)throw new Error("Pons V2 factory launch record does not prove NBB belongs to the configured live USDG curve.");
 return {factory:curveFactory,token,curve,pair_token:pair,phase,exists,base_fee_bps:String(decodeFunctionResult({abi,functionName:"feeBps",data:baseFeeRaw})),creator_tax_bps:String(decodeFunctionResult({abi,functionName:"creatorTaxBps",data:creatorTaxRaw}))};
}
async function dec(a:string){return Number(BigInt(await call(a,encodeFunctionData({abi:erc,functionName:"decimals"}))));}
function response(x:any,status=200){return new Response(JSON.stringify(x),{status,headers:H});}
function formatUnitsRaw(raw:string,decimals:number){const n=BigInt(raw),negative=n<0n,abs=negative?-n:n,base=10n**BigInt(decimals),whole=abs/base,frac=(abs%base).toString().padStart(decimals,"0").replace(/0+$/,"");return (negative?"-":"")+whole.toString()+(frac?"."+frac:"");}

async function collectBondingCurveSimulations(observations:any[]){
 const out:any[]=[];
 const nbdRef=deriveMarketReference({observations},"NBD");
 const usdcRef={verified:true,price_usd:1,source_count:0,sources:[],reason:"USDC is the USD-denominated quote asset; use a 1 USD unit conversion, not a fabricated independent market source."};
 const usdgRef=deriveMarketReference({observations},"USDG");
 const referenceMeta=(r:any)=>({reference_token_price_usd:r.price_usd,independent_reference_verified:r.verified===true,reference_source_count:r.source_count??0,source_quote_id:(r.sources??[]).map((x:any)=>typeof x==="string"?x:x.source+":"+x.source_quote_id).join("|")});
 try{
  const solRpc=new Connection(SOL_RPC,"confirmed");
  const dbc=new DynamicBondingCurveClient(solRpc);
  const poolAddress=new PublicKey(DBC_POOL);
  const found=await dbc.state.getPoolWithKind(poolAddress);
  if(!found)throw new Error("Meteora DBC pool account not found.");
  const virtualPool=found.virtualPool;
  const config=await dbc.state.getPoolConfig(virtualPool.poolState.config);
  if(!config)throw new Error("Meteora DBC pool config not found.");
  const baseMint=String(virtualPool.poolState.baseMint),quoteMint=String(config.quoteMint);
  if(baseMint!==NBD||quoteMint!==USDC)throw new Error("Meteora DBC base/quote mint identity mismatch.");
  const slot=await solRpc.getSlot("confirmed");
  const blockTime=await solRpc.getBlockTime(slot);
  const activationType=Number(config.activationType);
  const currentPoint=activationType===0?slot:activationType===1?blockTime:null;
  if(currentPoint===null||!Number.isSafeInteger(currentPoint)||currentPoint<=0)throw new Error("Meteora DBC activation type or current slot/timestamp could not be resolved.");
  const activationPoint=Number(virtualPool.poolState.activationPoint);
  if(!Number.isSafeInteger(activationPoint)||activationPoint<=0||currentPoint<activationPoint)throw new Error("Meteora DBC pool is not activated at the correct slot/timestamp point.");
  const transferFees=await getSwapQuoteTransferFees(solRpc,config,{baseMint:new PublicKey(NBD)});
  const inputRaw=300000n;
  const quote=dbc.pool.swapQuote({virtualPool,config,swapBaseForQuote:false,amountIn:new BN(inputRaw.toString()),currentPoint:new BN(String(currentPoint)),slippageBps:50,...transferFees});
  // SDK 2.0.1's generated declarations differ across the legacy and v2 quote result shapes.
  // Read the documented serialized field spellings defensively and fail closed if absent.
  const quoteFields=quote as unknown as Record<string,unknown>;
  const quoteRaw=(...keys:string[])=>{const value=keys.map(k=>quoteFields[k]).find(v=>v!==undefined&&v!==null);if(typeof value!=="string"&&typeof value!=="number"&&typeof value!=="bigint")throw new Error("Meteora DBC SDK quote field missing: "+keys.join("/"));return BigInt(value);};
  const outputRaw=quoteRaw("outputAmount","output_amount");
  const actualInputRaw=quoteRaw("actualInputAmount","actual_input_amount");
  const tradingFeeRaw=quoteRaw("tradingFee","trading_fee");
  const protocolFeeRaw=quoteRaw("protocolFee","protocol_fee");
  const referralFeeRaw=quoteRaw("referralFee","referral_fee");
  const minimumOutputRaw=quoteRaw("minimumAmountOut","minimum_amount_out");
  if(outputRaw<=0n)throw new Error("Meteora DBC SDK returned no positive executable output.");
  out.push({protocol:"meteora_dbc",pool_address:DBC_POOL,token_address:NBD,quote_token_address:USDC,input_raw:inputRaw.toString(),output_raw:outputRaw.toString(),input_decimals:6,output_decimals:6,quote_token_price_usd:usdcRef.price_usd,observed_at:new Date().toISOString(),state_slot_or_block:String(slot),activation_type:activationType===0?"slot":"timestamp",activation_type_raw:activationType,activation_point:String(activationPoint),current_point:String(currentPoint),current_block_time:blockTime,simulation_method:"meteora_dbc_sdk",simulation_succeeded:true,token_identity_verified:true,pool_identity_verified:true,quote_identity_verified:true,...referenceMeta(nbdRef),sdk_quote:{actual_input_raw:actualInputRaw.toString(),trading_fee_raw:tradingFeeRaw.toString(),protocol_fee_raw:protocolFeeRaw.toString(),referral_fee_raw:referralFeeRaw.toString(),minimum_output_raw:minimumOutputRaw.toString(),pool_transfer_hook:found.isTransferHookPool,current_epoch:transferFees.currentEpoch?.toString()??null,base_transfer_fee_bps:config.transferFeeBasisPoints}});
 }catch(e){out.push({protocol:"meteora_dbc",verified:false,error:e instanceof Error?e.message:String(e),failed_checks:["METEORA_DBC_SDK_SIMULATION_FAILED"]});}
 try{
  const [chain,block,pairRaw,tokenRaw,nativeRaw,qd,td,launchRecord]=await Promise.all([rpc("eth_chainId",[]),rpc("eth_blockNumber",[]),call(CURVE,encodeFunctionData({abi,functionName:"pairToken"})),call(CURVE,encodeFunctionData({abi,functionName:"token"})),call(CURVE,encodeFunctionData({abi,functionName:"isNativeQuote"})),dec(USDG),dec(NBB),verifyPonsV2Launch()]);
  const pair="0x"+String(pairRaw).slice(-40),token="0x"+String(tokenRaw).slice(-40),blockNo=BigInt(block).toString();
  if(Number(BigInt(chain))!==RH||pair.toLowerCase()!==USDG.toLowerCase()||token.toLowerCase()!==NBB.toLowerCase()||BigInt(nativeRaw)!==0n||qd!==6||td!==18)throw new Error("Pons V2 chain, curve, quote, token or decimals identity check failed.");
  const amountIn=1000000n;
  const [balanceHex,allowHex]=await Promise.all([call(USDG,encodeFunctionData({abi:erc,functionName:"balanceOf",args:[RW]})),call(USDG,encodeFunctionData({abi:erc,functionName:"allowance",args:[RW,CURVE]}))]);
  const balance=decodeFunctionResult({abi:erc,functionName:"balanceOf",data:balanceHex}) as bigint;
  const allowance=decodeFunctionResult({abi:erc,functionName:"allowance",data:allowHex}) as bigint;
  if(balance<amountIn||allowance<amountIn)throw new Error("Pons V2 read-only buy simulation needs the central wallet to already hold and have approved the 1 USDG test amount; no approval will be created.");
  const buyHex=await call(CURVE,encodeFunctionData({abi,functionName:"buy",args:[amountIn,0n,RW]}),RW);
  const output=decodeFunctionResult({abi,functionName:"buy",data:buyHex}) as bigint;
  if(output<=0n)throw new Error("Pons V2 eth_call returned zero NBB output.");
  const minimumOutput=output*9950n/10000n;
  const protectedData=encodeFunctionData({abi,functionName:"buy",args:[amountIn,minimumOutput,RW]});
  const protectedOutput=BigInt(decodeFunctionResult({abi,functionName:"buy",data:await call(CURVE,protectedData,RW)}));
  if(minimumOutput<=0n||protectedOutput<minimumOutput)throw new Error("Pons V2 protected buy simulation failed its 50 bps minimum output.");
  const [reservesRaw,realQuoteRaw,sellableRaw,graduatedRaw,readyRaw,feeRaw,taxRaw]=await Promise.all([call(CURVE,encodeFunctionData({abi,functionName:"getReserves"})),call(CURVE,encodeFunctionData({abi,functionName:"realQuoteReserve"})),call(CURVE,encodeFunctionData({abi,functionName:"sellableTokens"})),call(CURVE,encodeFunctionData({abi,functionName:"graduated"})),call(CURVE,encodeFunctionData({abi,functionName:"readyToGraduate"})),call(CURVE,encodeFunctionData({abi,functionName:"feeBps"})),call(CURVE,encodeFunctionData({abi,functionName:"creatorTaxBps"}))]);
  const reserves=decodeFunctionResult({abi,functionName:"getReserves",data:reservesRaw}) as readonly [bigint,bigint];
  const quoteReserve=BigInt(reserves[0]),tokenReserve=BigInt(reserves[1]);
  const realQuote=BigInt(decodeFunctionResult({abi,functionName:"realQuoteReserve",data:realQuoteRaw}) as bigint);
  const sellable=BigInt(decodeFunctionResult({abi,functionName:"sellableTokens",data:sellableRaw}) as bigint);
  const graduated=decodeFunctionResult({abi,functionName:"graduated",data:graduatedRaw}) as boolean;
  const ready=decodeFunctionResult({abi,functionName:"readyToGraduate",data:readyRaw}) as boolean;
  const feeBps=BigInt(decodeFunctionResult({abi,functionName:"feeBps",data:feeRaw}) as bigint);
  const creatorTaxBps=BigInt(decodeFunctionResult({abi,functionName:"creatorTaxBps",data:taxRaw}) as bigint);
  if(quoteReserve<=0n||tokenReserve<=0n||realQuote<=0n||sellable<=0n||graduated||ready||feeBps+creatorTaxBps>=10000n)throw new Error("Pons V2 curve is graduated, exhausted, or has invalid reserves/fees.");
  out.push({protocol:"pons_v2",pool_address:CURVE,token_address:NBB,quote_token_address:USDG,input_raw:amountIn.toString(),output_raw:output.toString(),input_decimals:6,output_decimals:18,observed_at:new Date().toISOString(),state_slot_or_block:blockNo,simulation_method:"pons_v2_eth_call",simulation_succeeded:true,token_identity_verified:true,pool_identity_verified:true,quote_identity_verified:true,independent_reference_verified:false,reference_source_count:0,source_quote_id:"pons-v2-factory-launch-record:"+NBB,sdk_quote:{central_wallet_balance_usdg:balance.toString(),central_wallet_allowance_usdg:allowance.toString(),minimum_output_raw:minimumOutput.toString(),protected_output_raw:protectedOutput.toString(),protected_minimum_output_passed:true,curve_launch_record:launchRecord,quote_reserve_raw:quoteReserve.toString(),real_quote_reserve_raw:realQuote.toString(),token_reserve_raw:tokenReserve.toString(),sellable_tokens_raw:sellable.toString(),spot_price_usdg_per_nbb:(Number(quoteReserve)/1e6)/(Number(tokenReserve)/1e18),base_curve_fee_bps:feeBps.toString(),creator_tax_bps:creatorTaxBps.toString(),external_market_reference_required:false,call_type:"eth_call",state_mutation:false}});
 }catch(e){out.push({protocol:"pons_v2",verified:false,error:e instanceof Error?e.message:String(e),failed_checks:["PONS_V2_ETH_CALL_SIMULATION_FAILED"]});}
 return out;
}
async function loadMarketReferenceSnapshot(){
 const url=Deno.env.get("SUPABASE_URL")??"",service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
 if(!url||!service)return {ok:false,status:"unavailable",reason:"Supabase server credentials missing",read_only:true};
 const endpoint=url+"/rest/v1/rpc/get_latest_route_market_reference_snapshot";
 const r=await fetch(endpoint,{method:"POST",headers:{apikey:service,Authorization:"Bearer "+service,"Content-Type":"application/json",Accept:"application/json"},body:"{}",signal:AbortSignal.timeout(12000)});
 const rawBody=await r.text();
 let rows:any=null;try{rows=JSON.parse(rawBody);}catch{}
 if(!r.ok||!Array.isArray(rows))return {ok:false,status:"unavailable",http_status:r.status,response_detail:String(typeof rows==="string"?rows:JSON.stringify(rows??rawBody)).slice(0,500),read_only:true};
 const expected=[
  {symbol:"NBD",chain:SOL,address:NBD.toLowerCase()},
  {symbol:"USDG",chain:RH,address:USDG.toLowerCase()},
   {symbol:"USDC",chain:SOL,address:USDC.toLowerCase()}
 ];
 const selected:any[]=[];
 for(const t of expected){
  const matches=rows.filter((x:any)=>Number(x.chain_id)===t.chain&&String(x.token_address??"").toLowerCase()===t.address&&x.status!=="rejected");
  const bySource=new Map<string,any>();
  for(const x of matches){const k=String(x.source??"unknown");if(!bySource.has(k))bySource.set(k,x);}
  for(const x of bySource.values()){
   const e=x.verification_evidence??{},observed=Date.parse(x.observed_at??""),expires=Date.parse(x.expires_at??"");
   const age=Number.isFinite(observed)?Math.max(0,Math.floor((Date.now()-observed)/1000)):null;
   const fresh=Number.isFinite(expires)&&expires>Date.now()&&Number.isFinite(observed)&&observed<=Date.now()&&(Date.now()-observed)<=600000;
   selected.push({token:t.symbol,chain_id:Number(x.chain_id),token_address:x.token_address,price_usd:x.price_usd,liquidity_usd:x.liquidity_usd??e.liquidity_usd??e.reserve_in_usd??null,volume_24h_usd:e.volume_24h_usd??null,source:x.source,source_quote_id:x.source_quote_id,observed_at:x.observed_at,expires_at:x.expires_at,age_seconds:age,is_fresh:fresh,status:x.status,verification_method:x.verification_method,is_independently_verified:x.status==="verified"&&x.verification_method==="independent_market_quote_verifier",quality_classification:e.quality_classification??"UNKNOWN",eligible_for_cross_check:e.eligible_for_cross_check===true,transactions_24h:e.transactions_24h??null,source_independent:e.source_independent===true,token_identity_verified:e.token_identity_verified===true});
  }
 }
 const blockers:string[]=[];
 if(!selected.length)blockers.push("No market-reference registry rows were returned for configured route tokens.");
 for(const t of expected){if(!selected.some(x=>x.token===t.symbol&&x.is_fresh))blockers.push(t.symbol+" has no fresh market-reference observation.");}
 const curveEvidence = await collectBondingCurveSimulations(selected);
 const curveChecks = [
  { protocol:"meteora_dbc" as const, pool:"3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3", token:NBD, quote:USDC },
  { protocol:"pons_v2" as const, pool:CURVE, token:NBB, quote:USDG }
 ].map((expected:any) => {
  const item = curveEvidence.find((x:any) => x?.protocol === expected.protocol);
  if (!item) return { protocol:expected.protocol, verified:false, failed_checks:["PROTOCOL_NATIVE_SIMULATION_EVIDENCE_MISSING"] };
  if(item.verified===false)return {protocol:expected.protocol,verified:false,error:item.error??null,failed_checks:item.failed_checks??["PROTOCOL_NATIVE_SIMULATION_FAILED"]};
  return validateBondingCurveEvidence(item as BondingCurveSimulationEvidence, {
   protocol:expected.protocol, pool_address:expected.pool, token_address:expected.token,
   quote_token_address:expected.quote, max_age_seconds:600
  });
 });
 if(curveChecks.some(x=>!x.verified))blockers.push("One or more bonding-curve executable-size simulations are missing or failed.");

 return {ok:true,status:"reference_snapshot_only",read_only:true,independent_attestation:false,executable_quotes:false,checked_at:new Date().toISOString(),minimum_liquidity_usd:null,minimum_volume_24h_usd:null,prelaunch_policy:"BONDING_CURVE_SIMULATION_REQUIRED_VOLUME_DEFERRED_UNTIL_POST_LAUNCH",observations:selected,bonding_curve_simulation_evidence:curveEvidence,bonding_curve_checks:curveChecks,prelaunch_validation_passed:blockers.length===0&&curveChecks.every((x:any)=>x.verified),post_launch_volume_monitoring:{enabled:true,applies_when:"POST_LAUNCH",minimum_volume_24h_usd:100,volume_is_not_a_prelaunch_swap_eligibility_requirement:true,observations:selected.map((x:any)=>({token:x.token,source:x.source,volume_24h_usd:x.volume_24h_usd,transactions_24h:x.transactions_24h}))},blockers};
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
 const prices:any={USDC:1,USDT:1},priceEvidence:any={USDC:{method:"USD stablecoin reference assumption"},USDT:{method:"USD stablecoin reference assumption"}};
 for(const token of ["NBD","USDG"]){
  const rows=(Array.isArray(observations)?observations:[]).filter((x:any)=>x?.token===token&&Number(x?.price_usd)>0);
  const vals=rows.map((x:any)=>Number(x.price_usd)).filter((x:number)=>Number.isFinite(x)&&x>0).sort((a:number,b:number)=>a-b);
  if(vals.length){prices[token]=vals.length%2?vals[(vals.length-1)/2]:(vals[vals.length/2-1]+vals[vals.length/2])/2;priceEvidence[token]={method:"median of available market-reference prices",observations:rows.map((x:any)=>({source:x.source,price_usd:x.price_usd,is_fresh:x.is_fresh===true,is_independently_verified:x.is_independently_verified===true,age_seconds:x.age_seconds,source_quote_id:x.source_quote_id}))};}
 }
 const rows=legs.map((q:any)=>{
  const disclosed:any[]=[];
  if(q.provider==="Relay"){const d:any=relayById.get(q.id);for(const f of d?.disclosed_fee_items??[])disclosed.push({...f,classification:"PROVIDER_DISCLOSED_SEMANTICS_UNCONFIRMED"});}
  else if(q.provider==="Jupiter"){for(const f of q.fees??[])disclosed.push({raw_fee_field:f,currency:null,amount:null,amount_usd:null,classification:"UNPARSED_PROVIDER_FEE_FIELD"});}
  else if(q.provider==="Pons eth_call")disclosed.push({classification:"PONS_V2_QUOTE_SIDE_FEES_FROM_LAUNCHPAD_CURVE",currency_symbol:"USDG",base_fee_bps:q.pons_base_fee_bps??null,creator_tax_bps:q.pons_creator_tax_bps??null,fee_currency:q.pons_fee_currency??USDG,included_in_curve_output:true,deduct_again:false,exact_fee_amount_confirmed:false});
  const assetSymbol=(chain:number,address:string)=>{const a=String(address??"").toLowerCase();if(chain===SOL&&a===USDC.toLowerCase())return "USDC";if(chain===SOL&&a===NBD.toLowerCase())return "NBD";if(chain===RH&&a===NBB.toLowerCase())return "NBB";if(chain===RH&&a===USDG.toLowerCase())return "USDG";return "UNKNOWN";};const it=assetSymbol(q.input_chain_id,q.input_asset),ot=assetSymbol(q.output_chain_id,q.output_asset);
  const ia=Number(formatUnitsRaw(q.input_raw,q.input_decimals)),oa=Number(formatUnitsRaw(q.output_raw,q.output_decimals));
  const ip=prices[it]??null,op=prices[ot]??null,iv=ip===null?null:ia*ip,ov=op===null?null:oa*op,diff=iv===null||ov===null?null:iv-ov;
  const ponsCurvePrice=q.provider==="Pons eth_call"?(it==="NBB"&&ot==="USDG"&&ia>0?oa/ia:it==="USDG"&&ot==="NBB"&&oa>0?ia/oa:null):null;
  const pct=ot==="NBD"?2:0;
  return {leg_id:q.id,provider:q.provider,input_asset:q.input_asset,input_amount:formatUnitsRaw(q.input_raw,q.input_decimals),input_amount_raw:q.input_raw,input_decimals:q.input_decimals,output_asset:q.output_asset,output_amount:formatUnitsRaw(q.output_raw,q.output_decimals),output_amount_raw:q.output_raw,output_decimals:q.output_decimals,pons_curve_price_usdg_per_nbb:ponsCurvePrice,pons_curve_price_source:ponsCurvePrice===null?null:"PonsFamily Pons V2 per-token bonding curve exact-input eth_call",pons_base_fee_bps:q.pons_base_fee_bps??null,pons_creator_tax_bps:q.pons_creator_tax_bps??null,pons_fee_currency:q.pons_fee_currency??null,pons_fee_included_in_curve_output:q.provider==="Pons eth_call",reference_input_price_usd:ip,reference_output_price_usd:op,reference_input_value_usd:iv===null?null:iv.toFixed(8),reference_output_value_usd:ov===null?null:ov.toFixed(8),indicative_mark_to_market_difference_usd:diff===null?null:diff.toFixed(8),indicative_mark_to_market_loss_usd:diff===null?null:Math.max(0,diff).toFixed(8),user_stated_output_token_fee_assumption_pct:pct,assumed_fee_amount_output_tokens:pct?(oa*pct/100).toFixed(12):"0",assumed_fee_value_usd:pct&&op!==null?(oa*pct/100*op).toFixed(8):null,fee_assumption_note:pct?"User-stated 2% NBD assumption shown only; not deducted because quote may already be net of token tax.":"No output-token fee is assumed for Pons NBB; Pons V2 fees are charged in the quote asset and included in the curve quote.",quote_id:q.route_id??q.request_id??null,quote_time:q.quoted_at??null,quote_verified:q.quote_verified===true,disclosed_fee_items:disclosed,fee_inclusion_in_quote:q.provider==="Pons eth_call"?"Pons V2 quote-side fees included in curve output; do not deduct again":"UNKNOWN_NOT_ADDED_AGAIN",cost_confirmation:"UNCONFIRMED"};
 });
 const delta=BigInt(finalUsdcRaw)-BigInt(startUsdcRaw);
 return {status:"PER_LEG_REFERENCE_VALUE_AUDIT_NOT_REALIZED_PNL",comparable_start_asset:"USDC",starting_usdc:formatUnitsRaw(startUsdcRaw,6),quoted_final_usdc:formatUnitsRaw(finalUsdcRaw,6),quoted_difference_usdc:formatUnitsRaw(delta.toString(),6),quote_difference_is_not_confirmed_profit:true,market_reference_status:marketStatus,reference_prices_usd:prices,reference_price_evidence:priceEvidence,legs:rows,relay_disclosed_fee_summary:relayDiagnostics,token_fee_assumptions:{NBD_output_transfer_fee_pct:2,source:"user-stated NBD assumption",counted_against_cycle_pnl:false,reason:"May already be reflected in quoted token output; shown separately to avoid double counting."},separately_deducted_fees_usd:"0",reason_no_fee_deduction:"Provider fee inclusion and actual settled gas/Relay costs are not fully reconciled; Pons V2 quote-side fees are included in curve output and are not deducted again.",unresolved_cost_categories:["Jupiter fee-field meaning and inclusion","Relay fee inclusion and settlement currency","Pons execution gas and curve transaction costs","wallet/network gas on all legs","bridge/relayer settlement and failure/refund costs","slippage between quote and execution","quote expiry and block movement","whether the user-stated 2% NBD assumption is a transfer tax, swap tax, or network gas"],all_in_costs_confirmed:false,read_only:true,execution_authorized:false};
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
  stage="entry_usdc_to_nbd";const a=await jup(USDC,NBD,raw,jk,stage,market);legs.push(a);
  if(leg1Only)return response({ok:a.quote_verified&&market.prelaunch_validation_passed===true,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:a.quote_verified&&market.prelaunch_validation_passed===true?"LEG1_WALLET_ORDER_SIMULATED_DIAGNOSTIC_ONLY":"LEG1_WALLET_ORDER_NOT_VERIFIED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,leg1:a,checks:{central_wallet_taker_bound:a.taker_wallet===SW,unsigned_order_constructed:a.wallet_order_constructed===true,minimum_output_buffer_verified:a.wallet_order_validation?.failedChecks?.includes("POSITIVE_MINIMUM_OUTPUT_BUFFER_REQUIRED")===false,slippage_verified:a.wallet_order_validation?.failedChecks?.includes("POSITIVE_SLIPPAGE_BPS_REQUIRED")===false,output_usd_value_verified:a.wallet_order_validation?.failedChecks?.includes("POSITIVE_OUTPUT_USD_VALUE_REQUIRED")===false,read_only_simulation_passed:a.read_only_simulation?.ok===true,failed_checks:a.wallet_order_validation?.failedChecks??[]},execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});
  if(!a.quote_verified)throw new Error("Jupiter entry wallet-bound order or unsigned simulation failed.");
  stage="entry_nbd_to_nbb";const b=await relay(SOL,RH,SW,RW,NBD,NBB,a.output_raw,rk,stage);legs.push(b);
  if(!b.quote_verified)throw new Error("Relay entry quote unavailable or wallet identity unverified.");
  if(Number(b.reported_output_currency?.chainId)!==RH||String(b.reported_output_currency?.address??"").toLowerCase()!==NBB.toLowerCase())throw new Error("Relay entry output token identity mismatch.");
  stage="pons_curve_identity";
  const [chain,block,pairRaw,tokenRaw,nativeRaw,qd,td,launchRecord]=await Promise.all([rpc("eth_chainId",[]),rpc("eth_blockNumber",[]),call(CURVE,encodeFunctionData({abi,functionName:"pairToken"})),call(CURVE,encodeFunctionData({abi,functionName:"token"})),call(CURVE,encodeFunctionData({abi,functionName:"isNativeQuote"})),dec(USDG),dec(NBB),verifyPonsV2Launch()]);
  const pair="0x"+String(pairRaw).slice(-40),token="0x"+String(tokenRaw).slice(-40),blockNo=BigInt(block).toString();
  if(Number(BigInt(chain))!==RH||pair.toLowerCase()!==USDG.toLowerCase()||token.toLowerCase()!==NBB.toLowerCase()||BigInt(nativeRaw)!==0n||qd!==6||td!==18)throw new Error("Pons curve identity check failed.");
  stage="entry_nbb_to_usdg";
  const bRaw=BigInt(b.output_raw);
  const [allowHex,balanceHex]=await Promise.all([call(NBB,encodeFunctionData({abi:erc,functionName:"allowance",args:[RW,CURVE]})),call(NBB,encodeFunctionData({abi:erc,functionName:"balanceOf",args:[RW]}))]);
  const allowance=decodeFunctionResult({abi:erc,functionName:"allowance",data:allowHex}) as bigint;
  const balance=decodeFunctionResult({abi:erc,functionName:"balanceOf",data:balanceHex}) as bigint;
  allowanceReadiness={required_nbb:formatUnitsRaw(bRaw.toString(),18),current_allowance_nbb:formatUnitsRaw(allowance.toString(),18),wallet_balance_nbb:formatUnitsRaw(balance.toString(),18),allowance_sufficient:allowance>=bRaw,balance_sufficient:balance>=bRaw,approval_created:false,approval_signed:false,approval_broadcast:false};
  if(allowance<bRaw||balance<bRaw)return response({ok:false,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:"PARTIAL_ALLOWANCE_BLOCKED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,partial_legs:legs,allowance_readiness:allowanceReadiness,failed_stage:stage,quotes_skipped_after_block:true,execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});
  const sellHex=await call(CURVE,encodeFunctionData({abi,functionName:"sell",args:[bRaw,0n,RW]}),RW);
  const cRaw=decodeFunctionResult({abi,functionName:"sell",data:sellHex}) as bigint;
  if(cRaw<=0n)throw new Error("Pons sell eth_call returned zero.");
  const cMin=cRaw*9950n/10000n;
  const cProtected=decodeFunctionResult({abi,functionName:"sell",data:await call(CURVE,encodeFunctionData({abi,functionName:"sell",args:[bRaw,cMin,RW]}),RW)}) as bigint;
  if(cMin<=0n||cProtected<cMin)throw new Error("Pons sell protected minimum-output simulation failed.");
  legs.push(normalize(stage,"Pons eth_call",RH,RH,NBB,USDG,bRaw.toString(),cRaw.toString(),"pons:"+CURVE+":block:"+blockNo+":sell",[],{observed_block:blockNo,diagnostic_only:true,min_output_raw:cMin.toString(),protected_output_raw:cProtected.toString(),slippage_bps:50,protected_minimum_output_passed:true,curve_launch_record:launchRecord,pons_base_fee_bps:launchRecord.base_fee_bps,pons_creator_tax_bps:launchRecord.creator_tax_bps,pons_fee_currency:USDG,pons_fee_inclusion:"charged on quote side and reflected in Pons curve output; do not deduct again"}));
  stage="return_usdg_to_nbb";
  const buyHex=await call(CURVE,encodeFunctionData({abi,functionName:"buy",args:[cRaw,0n,RW]}),RW);
  const dRaw=decodeFunctionResult({abi,functionName:"buy",data:buyHex}) as bigint;
  if(dRaw<=0n)throw new Error("Pons buy eth_call returned zero.");
  const dMin=dRaw*9950n/10000n;
  const dProtected=decodeFunctionResult({abi,functionName:"buy",data:await call(CURVE,encodeFunctionData({abi,functionName:"buy",args:[cRaw,dMin,RW]}),RW)}) as bigint;
  if(dMin<=0n||dProtected<dMin)throw new Error("Pons buy protected minimum-output simulation failed.");
  legs.push(normalize(stage,"Pons eth_call",RH,RH,USDG,NBB,cRaw.toString(),dRaw.toString(),"pons:"+CURVE+":block:"+blockNo+":buy",[],{observed_block:blockNo,diagnostic_only:true,min_output_raw:dMin.toString(),protected_output_raw:dProtected.toString(),slippage_bps:50,protected_minimum_output_passed:true,curve_launch_record:launchRecord,pons_base_fee_bps:launchRecord.base_fee_bps,pons_creator_tax_bps:launchRecord.creator_tax_bps,pons_fee_currency:USDG,pons_fee_inclusion:"charged on quote side and reflected in Pons curve output; do not deduct again"}));
  stage="return_nbb_to_nbd";const e=await relay(RH,SOL,RW,SW,NBB,NBD,dRaw.toString(),rk,stage);legs.push(e);
  if(!e.quote_verified)throw new Error("Relay return quote unavailable or wallet identity unverified.");
  if(Number(e.reported_output_currency?.chainId)!==SOL||String(e.reported_output_currency?.address??"").toLowerCase()!==NBD.toLowerCase())throw new Error("Relay return output token identity mismatch.");
  stage="return_nbd_to_usdc";const f=await jup(NBD,USDC,e.output_raw,jk,stage,market);legs.push(f);
  if(!f.quote_verified)throw new Error("Jupiter final quote unavailable or untraceable.");
  const expected=[["entry_usdc_to_nbd",USDC,NBD,SOL,SOL],["entry_nbd_to_nbb",NBD,NBB,SOL,RH],["entry_nbb_to_usdg",NBB,USDG,RH,RH],["return_usdg_to_nbb",USDG,NBB,RH,RH],["return_nbb_to_nbd",NBB,NBD,RH,SOL],["return_nbd_to_usdc",NBD,USDC,SOL,SOL]];
  const identity=expected.every(([id,ia,oa,ic,oc])=>{const q:any=legs.find(x=>x.id===id);return q&&q.input_asset===ia&&q.output_asset===oa&&q.input_chain_id===ic&&q.output_chain_id===oc&&q.quote_verified;});
  const continuity=legs.length===6&&legs.slice(0,5).every((q,i)=>q.output_raw===legs[i+1].input_raw);
  const relayDiag=relayFeeDiagnostics(legs);
  const costAudit=buildCostAudit(legs,raw,f.output_raw,relayDiag.legs,market?.observations??[],market?.status??"unknown");
  return response({ok:identity&&continuity,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:identity&&continuity?"SIX_QUOTES_COLLECTED_DIAGNOSTIC_ONLY":"QUOTE_OR_CONTINUITY_FAILED",read_only:true,diagnostic_only:true,amount_usdc:usd,market_reference_snapshot:market,legs,cost_audit:costAudit,relay_fee_diagnostics:relayDiag,allowance_readiness:allowanceReadiness,checks:{all_six_quotes_present:legs.length===6,all_asset_identities_verified:identity,amount_continuity_verified:continuity},execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false,warning:"Quotes are diagnostic-only and may be unavailable or non-executable. NBB valuation comes only from its PonsFamily Pons V2 curve in USDG; no external NBB market reference is required. Both Pons directions use protected 50 bps minimum-output eth_call simulations; no transaction is signed or broadcast."});
 }catch(e){return response({ok:false,evaluator:"round_cycle_diagnostic_quote_audit",version:6,status:"PARTIAL_DIAGNOSTIC",read_only:true,diagnostic_only:true,market_reference_snapshot:market,failed_stage:stage,partial_legs:legs,allowance_readiness:allowanceReadiness,error:e instanceof Error?e.message:String(e),execution_authorized:false,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,funds_moved:false});}
});