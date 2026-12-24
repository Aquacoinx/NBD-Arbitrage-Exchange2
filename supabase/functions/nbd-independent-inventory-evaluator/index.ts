import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, parseAbi } from "npm:viem@2.21.54";
import { Connection, PublicKey, Transaction } from "npm:@solana/web3.js@1.98.4";
import BN from "npm:bn.js@5.2.1";
import { calculateLeg1DbcPriceImpactBps, validateLeg1DbcEvidence, LEG1_DBC_POOL, LEG1_NBD_MINT, LEG1_USDC_MINT } from "../_shared/leg1-dbc-evidence.ts";
import { DynamicBondingCurveClient, SwapMode } from "npm:@meteora-ag/dynamic-bonding-curve-sdk@2.0.1";

const RH_RPC="https://rpc.mainnet.chain.robinhood.com";
const SOL_RPC="https://api.mainnet-beta.solana.com";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const NBD="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v";
const API_KEY=Deno.env.get("JUPITER_API_KEY")??"";
const WSOL="So11111111111111111111111111111111111111112";
const DBC_POOL="3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const DBC_PROGRAM="dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
const DBC_POOL_AUTHORITY="FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLu";
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const erc20=parseAbi(["function balanceOf(address) view returns(uint256)","function allowance(address,address) view returns(uint256)"]);
const curveAbi=parseAbi(["function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function realQuoteReserve() view returns(uint256)","function feeBps() view returns(uint256)","function creatorTaxBps() view returns(uint256)"]);
async function rpc(url:string,method:string,params:unknown[]){const r=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(18000)});const j=await r.json();if(!r.ok||j.error)throw new Error(j.error?.message??method+" failed");return j.result;}
function fmt(v:bigint,d:number){const b=10n**BigInt(d),w=v/b,f=(v%b).toString().padStart(d,"0").replace(/0+$/,"");return f?w+"."+f:w.toString();}

function txMessageBase64(tx64:string){const bin=atob(tx64);const bytes=Uint8Array.from(bin,c=>c.charCodeAt(0));let offset=0,shift=0,sigs=0;for(let i=0;i<3;i++){const b=bytes[offset++];sigs|=(b&127)<<shift;if(!(b&128))break;shift+=7;}const start=offset+sigs*64;if(start>=bytes.length)throw new Error("Unable to parse Solana transaction message");let raw="";for(const b of bytes.slice(start))raw+=String.fromCharCode(b);return btoa(raw);}

async function meteoraPoolDiagnostics(){
 try{
  const program=new PublicKey(DBC_PROGRAM),poolKey=new PublicKey(DBC_POOL),baseMint=new PublicKey(NBD),quoteMint=new PublicKey(USDC);
  const [baseVault]=PublicKey.findProgramAddressSync([new TextEncoder().encode("token_vault"),baseMint.toBytes(),poolKey.toBytes()],program);
  const [quoteVault]=PublicKey.findProgramAddressSync([new TextEncoder().encode("token_vault"),quoteMint.toBytes(),poolKey.toBytes()],program);
  const [pool,base,quote]=await Promise.all([
   rpc(SOL_RPC,"getAccountInfo",[DBC_POOL,{encoding:"base64",commitment:"confirmed"}]),
   rpc(SOL_RPC,"getAccountInfo",[baseVault.toBase58(),{encoding:"jsonParsed",commitment:"confirmed"}]),
   rpc(SOL_RPC,"getAccountInfo",[quoteVault.toBase58(),{encoding:"jsonParsed",commitment:"confirmed"}])
  ]);
  const tokenInfo=(a:any)=>{const i=a?.value?.data?.parsed?.info,t=i?.tokenAmount;return {exists:!!a?.value,address:a?.value?undefined:null,program_owner:a?.value?.owner??null,mint:i?.mint??null,token_authority:i?.owner??null,raw_amount:t?.amount??null,ui_amount:t?.uiAmountString??null,decimals:t?.decimals??null,lamports:a?.value?.lamports??null}};
  const baseInfo=tokenInfo(base),quoteInfo=tokenInfo(quote);baseInfo.address=baseVault.toBase58();quoteInfo.address=quoteVault.toBase58();
  const data=pool?.value?.data?.[0]??"";
  return {ok:!!pool?.value&&!!base?.value&&!!quote?.value,pool_address:DBC_POOL,pool_exists:!!pool?.value,pool_program_owner:pool?.value?.owner??null,expected_dbc_program:DBC_PROGRAM,program_owner_matches:pool?.value?.owner===DBC_PROGRAM,lamports:pool?.value?.lamports??null,account_data_bytes:typeof data==="string"?Math.floor(atob(data).length):null,base_vault:baseInfo,quote_vault:quoteInfo,vault_derivation:"PDA seeds: token_vault + mint + pool, under Meteora DBC program",note:"Directly derived DBC vault PDA account reads; balances are current account data, not an executable liquidation quote."};
 }catch(e){return {ok:false,error:String(e),pool_address:DBC_POOL}}
}
async function meteoraSdkExactInQuote(amountRaw:string,swapBaseForQuote:boolean,observedSlot:number){
 try{
  const connection=new Connection(SOL_RPC,"confirmed"),client=new DynamicBondingCurveClient(connection,"confirmed");
  const poolKey=new PublicKey(DBC_POOL),owner=new PublicKey(SOL_WALLET);
  const state=await client.state.getPoolWithKind(poolKey);
  if(!state?.virtualPool)throw new Error("Meteora DBC pool state not found");
  const virtualPool=state.virtualPool;
  const configState=await client.state.getPoolConfigWithKind(virtualPool.poolState.config);
  if(!configState?.poolConfig)throw new Error("Meteora DBC pool config state not found");
  const config=configState.poolConfig;
  const baseMint=new PublicKey(virtualPool.poolState.baseMint).toBase58(),quoteMint=new PublicKey(config.quoteMint).toBase58();
  if(baseMint!==LEG1_NBD_MINT||quoteMint!==LEG1_USDC_MINT)throw new Error("DBC pool mint identity mismatch");
  const activationType=Number(config.activationType);
  if(activationType!==0&&activationType!==1)throw new Error("Unsupported DBC activation type");
  const slot=await connection.getSlot("confirmed"),blockTime=activationType===1?await connection.getBlockTime(slot):null;
  if(slot<observedSlot)throw new Error("Confirmed DBC slot moved behind the evaluator snapshot");
  if(activationType===1&&(!Number.isSafeInteger(blockTime)||Number(blockTime)<=0))throw new Error("Could not resolve timestamp activation currentPoint from confirmed block time");
  const currentPoint=activationType===1?Number(blockTime):slot;
  const stateObservedAt=new Date().toISOString();
  const [baseInfo,quoteInfo]=await Promise.all([
   connection.getParsedAccountInfo(new PublicKey(baseMint),"confirmed"),connection.getParsedAccountInfo(new PublicKey(quoteMint),"confirmed")
  ]);
  const baseDecimals=Number((baseInfo.value?.data as any)?.parsed?.info?.decimals),quoteDecimals=Number((quoteInfo.value?.data as any)?.parsed?.info?.decimals);
  if(baseDecimals!==6||quoteDecimals!==6)throw new Error("On-chain NBD/USDC mint decimals do not match expected six decimals");
  const preTradeSqrtPrice=String((virtualPool.poolState as any).sqrtPrice??"");
  if(!/^[1-9][0-9]*$/.test(preTradeSqrtPrice))throw new Error("DBC pool state omitted valid pre-trade sqrtPrice");
  const quote:any=client.pool.swapQuote2({virtualPool,config,swapBaseForQuote,swapMode:SwapMode.ExactIn,amountIn:new BN(amountRaw),slippageBps:50,hasReferral:false,currentPoint:new BN(currentPoint)});
  const outputAmount=quote?.outputAmount,minimumAmountOut=quote?.minimumAmountOut,nextSqrtPrice=quote?.nextSqrtPrice;
  if(outputAmount===undefined||minimumAmountOut===undefined||nextSqrtPrice===undefined)throw new Error("Meteora ExactIn quote omitted output, minimum output, or post-trade sqrt price");
  if(BigInt(outputAmount.toString())<=0n||BigInt(minimumAmountOut.toString())<=0n||BigInt(minimumAmountOut.toString())>=BigInt(outputAmount.toString()))throw new Error("Meteora ExactIn quote returned invalid directional minimum output");
  const amountLeft=BigInt(quote.amountLeft?.toString?.()??"0");
  if(amountLeft!==0n)throw new Error("Meteora ExactIn quote left unfilled input");
  const direction=swapBaseForQuote?"NBD_TO_USDC":"USDC_TO_NBD";
  const inputMint=swapBaseForQuote?LEG1_NBD_MINT:LEG1_USDC_MINT,outputMint=swapBaseForQuote?LEG1_USDC_MINT:LEG1_NBD_MINT;
  const inputDecimals=swapBaseForQuote?baseDecimals:quoteDecimals,outputDecimals=swapBaseForQuote?quoteDecimals:baseDecimals;
  const priceImpactBps=calculateLeg1DbcPriceImpactBps({direction,pre_trade_sqrt_price:preTradeSqrtPrice,post_trade_sqrt_price:nextSqrtPrice.toString()});
  const priceImpactSource="pre_trade_vs_post_trade_sqrt_price_curve_movement";
  const tradingFeeRaw=quote.tradingFee==null?"":quote.tradingFee.toString(),protocolFeeRaw=quote.protocolFee==null?"":quote.protocolFee.toString(),referralFeeRaw=quote.referralFee==null?"":quote.referralFee.toString();
  const built=await client.pool.swap2({pool:poolKey,owner,payer:owner,amountIn:new BN(amountRaw),minimumAmountOut,swapBaseForQuote,swapMode:SwapMode.ExactIn,referralTokenAccount:null});
  if(!Array.isArray(built?.instructions)||built.instructions.length===0)throw new Error("Meteora swap2 returned no transaction instructions");
  const latest=await connection.getLatestBlockhash("confirmed");
  const transaction=new Transaction({feePayer:owner,recentBlockhash:latest.blockhash}).add(...built.instructions);
  const serialized=transaction.serialize({requireAllSignatures:false,verifySignatures:false});
  let binary="";for(const byte of serialized)binary+=String.fromCharCode(byte);
  const sim=await rpc(SOL_RPC,"simulateTransaction",[btoa(binary),{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true,innerInstructions:false}]);
  const simulation={ok:sim?.value?.err===null,error:sim?.value?.err??null,units_consumed:sim?.value?.unitsConsumed??null,logs:sim?.value?.logs??[],signature_verification:false};
  return {ok:simulation.ok,source:"Meteora official Dynamic Bonding Curve SDK 2.0.1",direction,pool:DBC_POOL,base_mint:baseMint,quote_mint:quoteMint,input_mint:inputMint,output_mint:outputMint,mode:"ExactIn",input_raw:amountRaw,output_raw:outputAmount.toString(),minimum_output_raw:minimumAmountOut.toString(),input_decimals:inputDecimals,output_decimals:outputDecimals,price_impact_bps:priceImpactBps,price_impact_source:priceImpactSource,pre_trade_sqrt_price:preTradeSqrtPrice,next_sqrt_price:nextSqrtPrice.toString(),trading_fee_raw:tradingFeeRaw,protocol_fee_raw:protocolFeeRaw,referral_fee_raw:referralFeeRaw,fee_collection_mode:Number(config.collectFeeMode),fee_token_mint:Number(config.collectFeeMode)===0?quoteMint:outputMint,included_fee_input_amount:quote.includedFeeInputAmount?.toString?.()??null,excluded_fee_input_amount:quote.excludedFeeInputAmount?.toString?.()??null,amount_left:amountLeft.toString(),activation_type:activationType,current_point:currentPoint,slot,observed_at:stateObservedAt,sdk_quote_succeeded:true,unsigned_transaction_built:true,transaction_instruction_count:built.instructions.length,simulation,warning:"Unsigned simulation only; transaction was not signed, submitted, or executed."};
 }catch(e){const message=e instanceof Error?e.message:String(e);return {ok:false,source:"Meteora official Dynamic Bonding Curve SDK 2.0.1",pool:DBC_POOL,input_raw:amountRaw,error:message,sdk_quote_succeeded:false,unsigned_transaction_built:false,simulation:{ok:false,error:message}};}
}
async function meteoraSdkSellQuote(amountRaw:string,slot:number){return await meteoraSdkExactInQuote(amountRaw,true,slot);}
async function meteoraSdkBuyQuote(amountRaw:string,slot:number){return await meteoraSdkExactInQuote(amountRaw,false,slot);}
async function dexPrice(mint:string,quoteMint:string){try{const r=await fetch("https://api.dexscreener.com/latest/dex/tokens/"+mint,{signal:AbortSignal.timeout(12000)});const j:any=await r.json();const pairs=(j?.pairs??[]).filter((p:any)=>p.chainId==="solana"&&((p.baseToken?.address===mint&&p.quoteToken?.address===quoteMint)||(p.quoteToken?.address===mint&&p.baseToken?.address===quoteMint)));pairs.sort((a:any,b:any)=>Number(b.liquidity?.usd??0)-Number(a.liquidity?.usd??0));const p=pairs[0];if(!r.ok||!p)return {ok:false,error:"No matching Solana NBD/USDC pool returned"};const price=Number(p.priceUsd);const liquidity=Number(p.liquidity?.usd??0);return {ok:Number.isFinite(price)&&price>0,usd:Number.isFinite(price)&&price>0?price:null,liquidity_usd:liquidity,pair_address:p.pairAddress??null,dex_id:p.dexId??null,quote_mint:quoteMint,base_token:p.baseToken?.address??null,price_native:p.priceNative??null,pair_created_at:p.pairCreatedAt??null,volume_24h_usd:Number(p.volume?.h24??0),source:"DexScreener matching Solana NBD/USDC pool",confidence:liquidity>=1000?"medium":"low",liquidity_threshold_usd:1000,volume_24h_threshold_usd:100,accepted_for_valuation:liquidity>=1000&&Number(p.volume?.h24??0)>=100};}catch(e){return {ok:false,error:String(e)}}}
async function jupPrice(mint:string){try{const u=new URL("https://api.jup.ag/price/v3");u.searchParams.set("ids",mint);const h:Record<string,string>={};if(API_KEY)h["x-api-key"]=API_KEY;const r=await fetch(u,{headers:h,signal:AbortSignal.timeout(12000)});const j:any=await r.json();const p=j?.[mint]??j?.data?.[mint]??null;if(!r.ok||!p)return {ok:false,http_status:r.status,error:"Jupiter Price v3 did not return token price"};return {ok:true,usd:p.usdPrice??null,block_id:p.blockId??null,price_change_24h:p.priceChange24h??null};}catch(e){return {ok:false,error:String(e)}}}
async function jupSell(amount:string){const u=new URL("https://api.jup.ag/swap/v2/order");u.searchParams.set("inputMint",NBD);u.searchParams.set("outputMint",USDC);u.searchParams.set("amount",amount);u.searchParams.set("taker",SOL_WALLET);u.searchParams.set("maxSupportedTransactionVersion","0");const h:Record<string,string>={};if(API_KEY)h["x-api-key"]=API_KEY;const r=await fetch(u,{headers:h,signal:AbortSignal.timeout(18000)});const q:any=await r.json().catch(()=>({}));if(!r.ok)return {ok:false,http_status:r.status,error:q.errorMessage??q.message??"Jupiter quote failed"};let sim:any=null;let feeLamports:string|null=null;let feeError:string|null=null;if(q.transaction&&q.requestId){try{const s=await rpc(SOL_RPC,"simulateTransaction",[q.transaction,{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true,innerInstructions:false}]);sim={ok:s?.value?.err===null,error:s?.value?.err??null,units_consumed:s?.value?.unitsConsumed??null,signature_verification:false};try{const message=txMessageBase64(q.transaction);const fee=await rpc(SOL_RPC,"getFeeForMessage",[message,{commitment:"confirmed"}]);feeLamports=fee?.value==null?null:String(fee.value);}catch(e){feeError=String(e)}}catch(e){sim={ok:false,error:String(e)}}}const threshold=String(q.otherAmountThreshold??"");
const thresholdValid=/^[1-9][0-9]*$/.test(threshold)&&!!q.outAmount&&BigInt(threshold)<=BigInt(q.outAmount);
return {ok:!!q.outAmount&&!!q.transaction&&!!q.requestId&&thresholdValid&&q.priceImpactPct!=null&&Number.isFinite(Number(q.priceImpactPct))&&Number(q.priceImpactPct)>=0&&sim?.ok===true,input_amount:amount,output_usdc_raw:q.outAmount??null,output_usdc:q.outAmount?fmt(BigInt(q.outAmount),6):null,minimum_output_raw:threshold||null,slippage_bps:q.slippageBps??null,price_impact_pct:q.priceImpactPct??null,price_impact_valid:q.priceImpactPct!=null&&Number.isFinite(Number(q.priceImpactPct))&&Number(q.priceImpactPct)>=0,route_fee_bps:q.feeBps??null,router:q.router??null,unsigned_transaction_created:!!q.transaction,simulation:sim,solana_fee_lamports:feeLamports,solana_fee_error:feeError,error:q.errorMessage??null};}
async function ponsSell(amount:bigint){const data=encodeFunctionData({abi:curveAbi,functionName:"sell",args:[amount,0n,RH_WALLET]});const tx={from:RH_WALLET,to:CURVE,data,value:"0x0"};let out:bigint|null=null,err:string|null=null,gas:string|null=null;try{out=BigInt(await rpc(RH_RPC,"eth_call",[tx,"latest"]));}catch(e){err=String(e)}try{gas=String(await rpc(RH_RPC,"eth_estimateGas",[tx]));}catch{}return {ok:out!==null,amount_nbb:fmt(amount,18),gross_usdg:out===null?null:fmt(out,6),gross_usdg_raw:out?.toString()??null,eth_call_error:err,estimated_gas:gas,minimum_output:"0 diagnostic only"};}
Deno.serve(async(req:Request)=>{if(req.method==="OPTIONS")return new Response("ok",{headers});if(req.method!=="GET")return new Response(JSON.stringify({ok:false,error:"GET required",read_only:true}),{status:405,headers});try{
const [nbbH,usdgH,nbbA,usdgA,resH,feeH,taxH,gasH,blockH,nAccounts,uAccounts,slot]=await Promise.all([
rpc(RH_RPC,"eth_call",[{to:NBB,data:encodeFunctionData({abi:erc20,functionName:"balanceOf",args:[RH_WALLET]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:USDG,data:encodeFunctionData({abi:erc20,functionName:"balanceOf",args:[RH_WALLET]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:NBB,data:encodeFunctionData({abi:erc20,functionName:"allowance",args:[RH_WALLET,CURVE]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:USDG,data:encodeFunctionData({abi:erc20,functionName:"allowance",args:[RH_WALLET,CURVE]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi:curveAbi,functionName:"realQuoteReserve"})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi:curveAbi,functionName:"feeBps"})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi:curveAbi,functionName:"creatorTaxBps"})},"latest"]),
rpc(RH_RPC,"eth_gasPrice",[]),rpc(RH_RPC,"eth_blockNumber",[]),
rpc(SOL_RPC,"getTokenAccountsByOwner",[SOL_WALLET,{mint:NBD},{encoding:"jsonParsed",commitment:"confirmed"}]),
rpc(SOL_RPC,"getTokenAccountsByOwner",[SOL_WALLET,{mint:USDC},{encoding:"jsonParsed",commitment:"confirmed"}]),
rpc(SOL_RPC,"getSlot",[{commitment:"confirmed"}])
]);
const sum=(x:any)=> (x?.value??[]).reduce((a:bigint,v:any)=>a+BigInt(v.account.data.parsed.info.tokenAmount.amount),0n);
const nbd=sum(nAccounts),usdc=sum(uAccounts),nbb=BigInt(nbbH),usdg=BigInt(usdgH),nbbAllow=BigInt(nbbA),usdgAllow=BigInt(usdgA),reserve=BigInt(resH);
const [solLiquidation,rhLiquidation]=await Promise.all([
nbd>0n?jupSell(nbd.toString()):Promise.resolve({ok:false,error:"No NBD inventory"}),
nbb>0n&&nbbAllow>0n?ponsSell(nbb<nbbAllow?nbb:nbbAllow):Promise.resolve({ok:false,error:nbb===0n?"No NBB inventory":"No NBB allowance available"})
]);
const solanaNbdSizeTests=await Promise.all([1,5,10].map(async(percent)=>{const amount=nbd*BigInt(percent)/100n;if(amount<=0n)return {inventory_percent:percent,input_amount_raw:"0",ok:false,error:"Amount rounds to zero"};const [jupiter,meteora_sdk]=await Promise.all([jupSell(amount.toString()),meteoraSdkSellQuote(amount.toString(),Number(slot))]);return {inventory_percent:percent,jupiter,meteora_sdk,meteora_sdk_output_usdc:meteora_sdk.output_raw?fmt(BigInt(meteora_sdk.output_raw),6):null,meteora_sdk_minimum_usdc:meteora_sdk.minimum_output_raw?fmt(BigInt(meteora_sdk.minimum_output_raw),6):null};}));
const rhOut=rhLiquidation.ok&&rhLiquidation.gross_usdg_raw?BigInt(rhLiquidation.gross_usdg_raw):null;
const priceFetch=async(address:string)=>{try{const r=await fetch("https://api.crius.sh/v1/robinhood/token/"+address+"/price",{signal:AbortSignal.timeout(12000)});const j:any=await r.json();if(!r.ok||!j.data)return {ok:false,http_status:r.status,error:j?.error?.message??"Crius price unavailable"};return {ok:true,...j.data,meta:j.meta??null};}catch(e){return {ok:false,error:String(e)}}};
const [usdgPrice,nbbPrice]=await Promise.all([priceFetch(USDG),priceFetch(NBB)]);
const [nbdSpotPrice,solSpotPrice]=await Promise.all([jupPrice(NBD),jupPrice(WSOL)]);
const meteoraPool=await meteoraPoolDiagnostics();
const nbdDexPrice=await dexPrice(NBD,USDC);
const geckoNbdPool=await (async()=>{
 try{
  const response=await fetch("https://api.geckoterminal.com/api/v2/networks/solana/pools/"+DBC_POOL,{headers:{Accept:"application/json;version=20230203","User-Agent":"NBD-two-cycle-valuation/1.0"},signal:AbortSignal.timeout(15000)});
  const body:any=await response.json().catch(()=>null);
  if(!response.ok||!body?.data?.attributes)return {ok:false,http_status:response.status,error:"GECKOTERMINAL_POOL_UNAVAILABLE"};
  const a=body.data.attributes,rel=body.data.relationships??{};
  const tokenId=(x:any)=>String(x?.data?.id??"").replace(/^solana_/,"");
  const base=tokenId(rel.base_token),quote=tokenId(rel.quote_token);
  const price=base===NBD?Number(a.base_token_price_usd):quote===NBD?Number(a.quote_token_price_usd):null;
  const quoteUsd=quote===USDC?Number(a.quote_token_price_usd):base===USDC?Number(a.base_token_price_usd):null;
  const liquidity=Number(a.reserve_in_usd),volume=Number(a.volume_usd?.h24);
  const buys=Number(a.transactions?.h24?.buys??0),sells=Number(a.transactions?.h24?.sells??0);
  const valid=price!==null&&Number.isFinite(price)&&price>0&&quoteUsd!==null&&Number.isFinite(quoteUsd)&&quoteUsd>=0.98&&quoteUsd<=1.02&&Number.isFinite(liquidity)&&liquidity>=1000&&Number.isFinite(volume)&&volume>=100&&buys+sells>0;
  return {ok:true,provider:"GeckoTerminal",pool_address:a.address??DBC_POOL,base_token:base,quote_token:quote,nbd_price_usd:price,usdc_price_usd:quoteUsd,liquidity_usd:liquidity,volume_24h_usd:volume,transactions_24h:{buys,sells},pool_created_at:a.pool_created_at??null,accepted:valid,checked_at:new Date().toISOString()};
 }catch(e){return {ok:false,error:e instanceof Error?e.message:String(e)};}
})();
const priceIsTrusted=(p:any)=>p?.ok===true&&p.confidence==="high"&&p.thin_liquidity===false&&Number.isFinite(Number(p.usd))&&Number(p.usd)>0&&Number(p.meta?.lag_ms??999999)<=15000;
const usdgUsd=priceIsTrusted(usdgPrice)?Number(usdgPrice.usd):null;
const ethUsd=priceIsTrusted(usdgPrice)?(Number(usdgPrice.eth_usd)>0?Number(usdgPrice.eth_usd):(Number(usdgPrice.eth)>0?usdgUsd/Number(usdgPrice.eth):null)):null;
const rhGasUnits=rhLiquidation.estimated_gas?BigInt(rhLiquidation.estimated_gas):null;
const rhGasWei=rhGasUnits===null?null:rhGasUnits*BigInt(gasH);
const rhGasEth=rhGasWei===null?null:Number(rhGasWei)/1e18;
const rhGasUsd=rhGasEth===null||ethUsd===null?null:rhGasEth*ethUsd;
const nbbUsd=priceIsTrusted(nbbPrice)?Number(nbbPrice.usd):null;
const nbdJupiterCandidateUsd=nbdSpotPrice.ok&&Number.isFinite(Number(nbdSpotPrice.usd))&&Number(nbdSpotPrice.usd)>0?Number(nbdSpotPrice.usd):null;
const nbdDexUsd=nbdDexPrice.ok&&Number.isFinite(Number(nbdDexPrice.usd))&&Number(nbdDexPrice.usd)>0&&Number(nbdDexPrice.liquidity_usd)>=1000&&Number(nbdDexPrice.volume_24h_usd)>=100?Number(nbdDexPrice.usd):null;
const nbdDexPriceAccepted=nbdDexUsd!==null;
const geckoNbdUsd=geckoNbdPool?.accepted===true?Number(geckoNbdPool.nbd_price_usd):null;
const geckoPriceDifferenceBps=geckoNbdUsd!==null&&nbdDexUsd!==null?Math.round(Math.abs(geckoNbdUsd-nbdDexUsd)/nbdDexUsd*10000):null;
const independentMarketAttestation=geckoNbdUsd!==null&&nbdDexPriceAccepted&&geckoPriceDifferenceBps!==null&&geckoPriceDifferenceBps<=100;
const nbdJupiterUsd=nbdDexPriceAccepted&&independentMarketAttestation?nbdJupiterCandidateUsd:null;
const nbdUsd=nbdJupiterUsd??null;
const nbdPriceSource=nbdJupiterUsd!==null?"Jupiter Price v3 corroborated by qualifying NBD/USDC pool":nbdDexUsd!==null?"DexScreener NBD/USDC pool with liquidity and volume checks":"unavailable_or_untrusted";
 const valuationQuery=new URL(req.url).searchParams;
 const leg1DbcRequested=valuationQuery.has("valuation_usdc_raw")||valuationQuery.has("valuation_nbd_raw");
const [nbbH,usdgH,nbbA,usdgA,resH,feeH,taxH,gasH,blockH,nAccounts,uAccounts,slot]=await Promise.all([
rpc(RH_RPC,"eth_call",[{to:NBB,data:encodeFunctionData({abi:erc20,functionName:"balanceOf",args:[RH_WALLET]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:USDG,data:encodeFunctionData({abi:erc20,functionName:"balanceOf",args:[RH_WALLET]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:NBB,data:encodeFunctionData({abi:erc20,functionName:"allowance",args:[RH_WALLET,CURVE]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:USDG,data:encodeFunctionData({abi:erc20,functionName:"allowance",args:[RH_WALLET,CURVE]})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi:curveAbi,functionName:"realQuoteReserve"})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi:curveAbi,functionName:"feeBps"})},"latest"]),
rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi:curveAbi,functionName:"creatorTaxBps"})},"latest"]),
rpc(RH_RPC,"eth_gasPrice",[]),rpc(RH_RPC,"eth_blockNumber",[]),
rpc(SOL_RPC,"getTokenAccountsByOwner",[SOL_WALLET,{mint:NBD},{encoding:"jsonParsed",commitment:"confirmed"}]),
rpc(SOL_RPC,"getTokenAccountsByOwner",[SOL_WALLET,{mint:USDC},{encoding:"jsonParsed",commitment:"confirmed"}]),
rpc(SOL_RPC,"getSlot",[{commitment:"confirmed"}])
]);
const sum=(x:any)=> (x?.value??[]).reduce((a:bigint,v:any)=>a+BigInt(v.account.data.parsed.info.tokenAmount.amount),0n);
const nbd=sum(nAccounts),usdc=sum(uAccounts),nbb=BigInt(nbbH),usdg=BigInt(usdgH),nbbAllow=BigInt(nbbA),usdgAllow=BigInt(usdgA),reserve=BigInt(resH);
const [solLiquidation,rhLiquidation]:[JupiterSellResult,PonsSellResult]=await Promise.all([
nbd>0n?jupSell(nbd.toString()):Promise.resolve<JupiterSellResult>({ok:false,error:"No NBD inventory"}),
nbb>0n&&nbbAllow>0n?ponsSell(nbb<nbbAllow?nbb:nbbAllow):Promise.resolve<PonsSellResult>({ok:false,error:nbb===0n?"No NBB inventory":"No NBB allowance available"})
]);
const solanaNbdSizeTests=await Promise.all([1,5,10].map(async(percent)=>{const amount=nbd*BigInt(percent)/100n;if(amount<=0n)return {inventory_percent:percent,input_amount_raw:"0",ok:false,error:"Amount rounds to zero"};const [jupiter,meteora_sdk]=await Promise.all([jupSell(amount.toString()),meteoraSdkSellQuote(amount.toString(),Number(slot))]);return {inventory_percent:percent,jupiter,meteora_sdk,meteora_sdk_output_usdc:meteora_sdk.output_raw?fmt(BigInt(meteora_sdk.output_raw),6):null,meteora_sdk_minimum_usdc:meteora_sdk.minimum_output_raw?fmt(BigInt(meteora_sdk.minimum_output_raw),6):null};}));
const rhOut=rhLiquidation.ok&&rhLiquidation.gross_usdg_raw?BigInt(rhLiquidation.gross_usdg_raw):null;
const priceFetch=async(address:string)=>{try{const r=await fetch("https://api.crius.sh/v1/robinhood/token/"+address+"/price",{signal:AbortSignal.timeout(12000)});const j:any=await r.json();if(!r.ok||!j.data)return {ok:false,http_status:r.status,error:j?.error?.message??"Crius price unavailable"};return {ok:true,...j.data,meta:j.meta??null};}catch(e){return {ok:false,error:String(e)}}};
const [usdgPrice,nbbPrice]=await Promise.all([priceFetch(USDG),priceFetch(NBB)]);
const [nbdSpotPrice,solSpotPrice]=await Promise.all([leg1DbcRequested?Promise.resolve({ok:false,usd:null,block_id:null,price_change_24h:null}):jupPrice(NBD),jupPrice(WSOL)]);
const meteoraPool=await meteoraPoolDiagnostics();
const nbdDexPrice=leg1DbcRequested?{ok:false,error:"NOT_USED_SINGLE_MARKET_LEG1"}:await dexPrice(NBD,USDC);
const geckoNbdPool:any=leg1DbcRequested?{ok:false,accepted:false,rejection_reason:"NOT_USED_SINGLE_MARKET_LEG1",nbd_price_usd:null,pool_address:null}:await (async()=>{
 try{
  const response=await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/"+NBD+"/pools?page=1",{headers:{Accept:"application/json;version=20230302","User-Agent":"NBD-two-cycle-valuation/1.0"},signal:AbortSignal.timeout(15000)});
  const body:any=await response.json().catch(()=>null);
  if(!response.ok||!Array.isArray(body?.data))return {ok:false,http_status:response.status,error:"GECKOTERMINAL_NBD_TOKEN_POOLS_UNAVAILABLE",candidates:[]};
  const tokenId=(x:any)=>String(x?.data?.id??"").replace(/^solana_/,"");
  const candidates=body.data.map((pool:any)=>{
   const a=pool?.attributes??{},rel=pool?.relationships??{};
   const base=tokenId(rel.base_token),quote=tokenId(rel.quote_token);
   const address=String(a.address??"");
   const nbdIsBase=base===NBD,nbdIsQuote=quote===NBD;
   const pairMatches=(nbdIsBase&&quote===USDC)||(nbdIsQuote&&base===USDC);
   const price=nbdIsBase?Number(a.base_token_price_usd):nbdIsQuote?Number(a.quote_token_price_usd):null;
   const usdcPrice=quote===USDC?Number(a.quote_token_price_usd):base===USDC?Number(a.base_token_price_usd):null;
   const liquidity=Number(a.reserve_in_usd);
   return {provider:"GeckoTerminal",pool_address:address,base_token:base,quote_token:quote,nbd_price_usd:price,usdc_price_usd:usdcPrice,liquidity_usd:liquidity,volume_24h_usd:Number(a.volume_usd?.h24),transactions_24h:{buys:Number(a.transactions?.h24?.buys??0),sells:Number(a.transactions?.h24?.sells??0)},pool_created_at:a.pool_created_at??null,pair_matches:pairMatches};
  }).filter((p:any)=>p.pair_matches&&p.pool_address&&p.pool_address.toLowerCase()!==DBC_POOL.toLowerCase()&&Number.isFinite(p.nbd_price_usd)&&p.nbd_price_usd>0&&Number.isFinite(p.usdc_price_usd)&&p.usdc_price_usd>=0.98&&p.usdc_price_usd<=1.02&&Number.isFinite(p.liquidity_usd)&&p.liquidity_usd>=1000);
  candidates.sort((a:any,b:any)=>b.liquidity_usd-a.liquidity_usd);
  const selected=candidates[0]??null;
  return {ok:true,provider:"GeckoTerminal token-pools discovery",candidates_seen:body.data.length,independent_pool_candidates:candidates,selected_pool:selected, pool_address:selected?.pool_address??null,base_token:selected?.base_token??null,quote_token:selected?.quote_token??null,nbd_price_usd:selected?.nbd_price_usd??null,usdc_price_usd:selected?.usdc_price_usd??null,liquidity_usd:selected?.liquidity_usd??null,volume_24h_usd:selected?.volume_24h_usd??null,transactions_24h:selected?.transactions_24h??null,pool_created_at:selected?.pool_created_at??null,accepted:selected!==null,checked_at:new Date().toISOString(),rejection_reason:selected?null:"NO_DISTINCT_NBD_USDC_POOL_WITH_MINIMUM_REAL_LIQUIDITY"};
 }catch(e){return {ok:false,error:e instanceof Error?e.message:String(e),accepted:false};}
})();
const priceIsTrusted=(p:any)=>p?.ok===true&&p.confidence==="high"&&p.thin_liquidity===false&&Number.isFinite(Number(p.usd))&&Number(p.usd)>0&&Number(p.meta?.lag_ms??999999)<=15000;
const usdgUsd=priceIsTrusted(usdgPrice)?Number(usdgPrice.usd):null;
const ethUsd=priceIsTrusted(usdgPrice)&&usdgUsd!==null?(Number(usdgPrice.eth_usd)>0?Number(usdgPrice.eth_usd):(Number(usdgPrice.eth)>0?usdgUsd/Number(usdgPrice.eth):null)):null;
const rhGasUnits=rhLiquidation.estimated_gas?BigInt(rhLiquidation.estimated_gas):null;
const rhGasWei=rhGasUnits===null?null:rhGasUnits*BigInt(gasH);
const rhGasEth=rhGasWei===null?null:Number(rhGasWei)/1e18;
const rhGasUsd=rhGasEth===null||ethUsd===null?null:rhGasEth*ethUsd;
const nbbUsd=priceIsTrusted(nbbPrice)?Number(nbbPrice.usd):null;
const nbdJupiterCandidateUsd=nbdSpotPrice.ok&&Number.isFinite(Number(nbdSpotPrice.usd))&&Number(nbdSpotPrice.usd)>0?Number(nbdSpotPrice.usd):null;
const nbdDexUsd=nbdDexPrice.ok&&Number.isFinite(Number(nbdDexPrice.usd))&&Number(nbdDexPrice.usd)>0&&Number(nbdDexPrice.liquidity_usd)>=1000?Number(nbdDexPrice.usd):null;
const nbdDexPriceAccepted=nbdDexUsd!==null;
const geckoNbdUsd=geckoNbdPool?.accepted===true?Number(geckoNbdPool.nbd_price_usd):null;
const geckoPriceDifferenceBps=geckoNbdUsd!==null&&nbdDexUsd!==null?Math.round(Math.abs(geckoNbdUsd-nbdDexUsd)/nbdDexUsd*10000):null;
const independentMarketAttestation=geckoNbdUsd!==null&&nbdDexPriceAccepted&&Boolean(geckoNbdPool?.pool_address)&&Boolean(nbdDexPrice.pair_address)&&geckoNbdPool.pool_address.toLowerCase()!==nbdDexPrice.pair_address.toLowerCase()&&geckoNbdPool.pool_address.toLowerCase()!==DBC_POOL.toLowerCase()&&geckoPriceDifferenceBps!==null&&geckoPriceDifferenceBps<=100;
const nbdJupiterUsd=nbdDexPriceAccepted&&independentMarketAttestation?nbdJupiterCandidateUsd:null;
const nbdUsd=nbdJupiterUsd??null;
const nbdPriceSource=nbdJupiterUsd!==null?"Jupiter Price v3 corroborated by qualifying NBD/USDC pool":nbdDexUsd!==null?"DexScreener NBD/USDC external pool with pre-launch liquidity check":"unavailable_or_untrusted";
 const valuationParams=new URL(req.url).searchParams;
 const valuationUsdcRaw=valuationParams.get("valuation_usdc_raw"),valuationNbdRaw=valuationParams.get("valuation_nbd_raw");
 if(valuationUsdcRaw!==null&&valuationNbdRaw!==null)throw new Error("Supply only one exact-size DBC direction per request");
 let exactAmountValuation:any=null,exactAmountSellValuation:any=null;
 if(valuationUsdcRaw!==null){
  if(!/^[1-9][0-9]{0,37}$/.test(valuationUsdcRaw))throw new Error("Invalid valuation_usdc_raw");
  const quote=await meteoraSdkBuyQuote(valuationUsdcRaw,Number(slot));
  const evidence={direction:"USDC_TO_NBD" as const,pool_address:DBC_POOL,base_mint:quote.base_mint??"",quote_mint:quote.quote_mint??"",input_mint:quote.input_mint??USDC,output_mint:quote.output_mint??NBD,input_raw:valuationUsdcRaw,output_raw:quote.output_raw??"0",minimum_output_raw:quote.minimum_output_raw??"0",input_decimals:quote.input_decimals??6,output_decimals:quote.output_decimals??6,price_impact_bps:quote.price_impact_bps??null,price_impact_source:quote.price_impact_source??"",trading_fee_raw:quote.trading_fee_raw??"",protocol_fee_raw:quote.protocol_fee_raw??"",referral_fee_raw:quote.referral_fee_raw??"",observed_at:quote.observed_at??"",slot:Number(quote.slot??slot),current_point:Number(quote.current_point??0),activation_type:Number(quote.activation_type??-1),simulation_ok:quote.simulation?.ok===true,unsigned_transaction_built:quote.unsigned_transaction_built===true,sdk_quote_succeeded:quote.sdk_quote_succeeded===true};
  const validation=validateLeg1DbcEvidence(evidence,{direction:"USDC_TO_NBD",input_raw:valuationUsdcRaw,max_age_seconds:60,max_slippage_bps:50});
  exactAmountValuation={direction:"USDC_TO_NBD",input_usdc_raw:valuationUsdcRaw,input_usdc:fmt(BigInt(valuationUsdcRaw),6),meteora_dbc_sdk_exact_in:quote,validation,valuation_eligible:validation.verified,valuation_verified:validation.verified,reference_market:"Meteora DBC bonding curve only",separate_market_required:false,execution_enabled:false,checked_at:new Date().toISOString()};
 }
 if(valuationNbdRaw!==null){
  if(!/^[1-9][0-9]{0,37}$/.test(valuationNbdRaw))throw new Error("Invalid valuation_nbd_raw");
  const quote=await meteoraSdkSellQuote(valuationNbdRaw,Number(slot));
  const evidence={direction:"NBD_TO_USDC" as const,pool_address:DBC_POOL,base_mint:quote.base_mint??"",quote_mint:quote.quote_mint??"",input_mint:quote.input_mint??NBD,output_mint:quote.output_mint??USDC,input_raw:valuationNbdRaw,output_raw:quote.output_raw??"0",minimum_output_raw:quote.minimum_output_raw??"0",input_decimals:quote.input_decimals??6,output_decimals:quote.output_decimals??6,price_impact_bps:quote.price_impact_bps??null,price_impact_source:quote.price_impact_source??"",trading_fee_raw:quote.trading_fee_raw??"",protocol_fee_raw:quote.protocol_fee_raw??"",referral_fee_raw:quote.referral_fee_raw??"",observed_at:quote.observed_at??"",slot:Number(quote.slot??slot),current_point:Number(quote.current_point??0),activation_type:Number(quote.activation_type??-1),simulation_ok:quote.simulation?.ok===true,unsigned_transaction_built:quote.unsigned_transaction_built===true,sdk_quote_succeeded:quote.sdk_quote_succeeded===true};
  const validation=validateLeg1DbcEvidence(evidence,{direction:"NBD_TO_USDC",input_raw:valuationNbdRaw,max_age_seconds:60,max_slippage_bps:50});
  exactAmountSellValuation={direction:"NBD_TO_USDC",input_nbd_raw:valuationNbdRaw,input_nbd:fmt(BigInt(valuationNbdRaw),6),meteora_dbc_sdk_exact_in:quote,validation,valuation_eligible:validation.verified,valuation_verified:validation.verified,reference_market:"Meteora DBC bonding curve only",separate_market_required:false,execution_enabled:false,checked_at:new Date().toISOString()};
 }
const solUsd=solSpotPrice.ok&&Number.isFinite(Number(solSpotPrice.usd))&&Number(solSpotPrice.usd)>0?Number(solSpotPrice.usd):null;
const solFeeLamports=solLiquidation.solana_fee_lamports?BigInt(solLiquidation.solana_fee_lamports):null;
const solFeeSol=solFeeLamports===null?null:Number(solFeeLamports)/1e9;
const solFeeUsd=solFeeSol===null||solUsd===null?null:solFeeSol*solUsd;
const solNbdInventoryUsd=nbdUsd===null?null:Number(nbd)*nbdUsd/1e6;
const nbbInventoryUsd=nbbUsd===null?null:Number(nbb)*nbbUsd/1e18;
const nbbLiquidityUsd=priceIsTrusted(nbbPrice)&&Number.isFinite(Number(nbbPrice.quote_liquidity_usd))?Number(nbbPrice.quote_liquidity_usd):null;
const nbbValuationCappedUsd=nbbInventoryUsd===null||nbbLiquidityUsd===null?null:Math.min(nbbInventoryUsd,nbbLiquidityUsd);

return new Response(JSON.stringify({
ok:true,evaluator:"nbd_independent_asset_inventory_valuator",version:14,read_only:true,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,
strategy:"INDEPENDENT_ASSET_INVENTORY_VALUATION",asset_relationship:"NBD and NBB are treated as separate assets; no unit parity or convertibility is assumed.",arbitrage_signal_enabled:false,
wallets:{solana:SOL_WALLET,robinhood:RH_WALLET},
observed:{robinhood_block:BigInt(blockH).toString(),solana_slot:slot,robinhood_gas_price_wei:BigInt(gasH).toString()},
balances:{solana_NBD:fmt(nbd,6),solana_USDC:fmt(usdc,6),robinhood_NBB:fmt(nbb,18),robinhood_USDG:fmt(usdg,6)},
allowances:{robinhood_NBB_to_curve:fmt(nbbAllow,18),robinhood_USDG_to_curve:fmt(usdgAllow,6)},
liquidation_quotes:{
solana_NBD_to_USDC:{...solLiquidation},
solana_NBD_size_ladder:solanaNbdSizeTests.map(q=>({...q})),
robinhood_NBB_to_USDG:{...rhLiquidation,real_usdg_reserve:fmt(reserve,6),reserve_covers_quote:rhOut!==null&&rhOut<=reserve,pons_curve_fee_bps:BigInt(feeH).toString(),pons_creator_tax_bps:BigInt(taxH).toString()}
},
market_prices:{solana_provider:"Jupiter Price v3",meteora_dbc_pool:meteoraPool,solana_nbd:{ok:nbdUsd!==null,usd:nbdUsd,price_source:nbdPriceSource,jupiter_price_v3:nbdJupiterCandidateUsd,jupiter_price_v3_accepted:nbdJupiterUsd!==null,price_corroboration_gate:{required:true,minimum_dex_liquidity_usd:1000,minimum_dex_volume_24h_usd:100,geckoterminal:geckoNbdPool,independent_price_difference_bps:geckoPriceDifferenceBps,maximum_price_difference_bps:100,passed:nbdDexPriceAccepted&&independentMarketAttestation},dexscreener:nbdDexPrice,block_id:nbdSpotPrice.block_id??null,price_change_24h:nbdSpotPrice.price_change_24h??null},solana_sol:{ok:solSpotPrice.ok,usd:solUsd,block_id:solSpotPrice.block_id??null},solana_nbd_inventory_indicative_usd:solNbdInventoryUsd,provider:"Crius on-chain Robinhood Chain price API",usdg:{ok:usdgPrice.ok===true,usd:usdgUsd,confidence:usdgPrice.confidence??null,thin_liquidity:usdgPrice.thin_liquidity??null,source_pool:usdgPrice.source_pool??null,block:usdgPrice.meta?.block??null,lag_ms:usdgPrice.meta?.lag_ms??null},nbb:{ok:nbbPrice.ok===true,usd:nbbUsd,confidence:nbbPrice.confidence??null,thin_liquidity:nbbPrice.thin_liquidity??null,source_pool:nbbPrice.source_pool??null,quote_liquidity_usd:nbbLiquidityUsd,block:nbbPrice.meta?.block??null,lag_ms:nbbPrice.meta?.lag_ms??null},nbb_inventory_indicative_usd:nbbInventoryUsd,nbb_inventory_value_capped_to_quote_liquidity_usd:nbbValuationCappedUsd},
gas_costs:{robinhood:{estimated_gas_units:rhGasUnits?.toString()??null,gas_price_wei:BigInt(gasH).toString(),estimated_cost_wei:rhGasWei?.toString()??null,estimated_cost_eth:rhGasEth,eth_usd:ethUsd,estimated_cost_usd:rhGasUsd,price_source:ethUsd===null?null:"Crius USDG on-chain price response"},solana:{estimated_fee_lamports:solFeeLamports?.toString()??null,estimated_fee_sol:solFeeSol,sol_usd:solUsd,estimated_fee_usd:solFeeUsd,fee_source:solFeeLamports===null?null:"Solana getFeeForMessage on unsigned Jupiter transaction"}},
comparison:{cross_chain_usd_comparison_permitted:false,reason:"NBD and NBB are independent assets. Jupiter spot price and current-state liquidation quotes do not establish a realizable full-inventory value or a cross-chain arbitrage route. Sequential execution and protected minOut remain unverified.",solana_nbd_spot_price_available:nbdUsd!==null,solana_gas_usd_conversion_available:solFeeUsd!==null,robinhood_usdg_usd_conversion_available:usdgUsd!==null,robinhood_gas_usd_conversion_available:rhGasUsd!==null},
exact_amount_valuation:exactAmountValuation,exact_amount_sell_valuation:exactAmountSellValuation,
policy:{minimum_net_return_after_all_costs_percent:2,preferred_target_percent:{minimum:3,maximum:5},reject_if_costs_or_prices_unknown:true,do_not_trade_on_matched_token_quantity:true},
qualification:{status:"VALUATION_ONLY_NOT_TRADE_READY",cycle_qualifies:false,executable:false,blockers:["NBD and NBB are independent assets with no verified conversion path.","Solana NBD price source is not sufficiently liquid or active (minimum $1,000 pool liquidity and $100 24h volume) and cannot be used for inventory valuation; Solana gas USD conversion is available.","Robinhood gas conversion or NBB valuation may be unavailable or below high-confidence freshness/liquidity thresholds.","Quotes are current-state read-only diagnostics; no sequential stateful execution simulation or protected minOut is used.","Full-wallet liquidation quotes may be rejected by route or liquidity limits."]},
safety:{all_wallet_funds_unchanged:true,no_approval_requested:true,no_transaction_signed:true,no_transaction_broadcast:true}
}),{headers});
}catch(e){return new Response(JSON.stringify({ok:false,evaluator:"nbd_independent_asset_inventory_valuator",read_only:true,trading_enabled:false,error:e instanceof Error?e.message:String(e)}),{status:200,headers});}});
