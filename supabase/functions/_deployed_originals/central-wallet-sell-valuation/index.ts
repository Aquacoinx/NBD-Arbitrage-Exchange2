import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, parseAbi } from "npm:viem@2.21.54";

const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!;
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD");
const JUP_KEY=Deno.env.get("JUPITER_API_KEY")??"";
const SOL_RPC="https://api.mainnet-beta.solana.com";
const RH_RPC="https://rpc.mainnet.chain.robinhood.com";
const SOL_WALLET="6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET="0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const WSOL="So11111111111111111111111111111111111111112";
const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NBB="0xfc786a3d29753aea901020c628e57354a1361690";
const USDG="0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const CURVE="0x5a2e89e8b759468c5e87cfb043fe42668fcd277b";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"POST,OPTIONS"};
const abi=parseAbi(["function sell(uint256 tokensIn,uint256 minQuoteOut,address recipient) returns(uint256 quoteOut)","function realQuoteReserve() view returns(uint256)"]);
const erc20=parseAbi(["function allowance(address owner,address spender) view returns(uint256)"]);
async function rpc(url:string,method:string,params:unknown[]){const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});const j:any=await r.json();if(!r.ok||j.error){const e=j.error??{};throw new Error(JSON.stringify({rpc_method:method,rpc_code:e.code??null,rpc_message:e.message??"RPC request failed",rpc_data:e.data??null}));}return j.result;}
async function db(path:string,method="GET",body?:unknown){const h:Record<string,string>={apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="return=representation";}const r=await fetch(new URL("/rest/v1/"+path,SUPABASE_URL),{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const t=await r.text();if(!r.ok)throw new Error("Database error: "+t.slice(0,350));return t?JSON.parse(t):null;}
function units(raw:bigint,d:number){const b=10n**BigInt(d),w=raw/b,f=(raw%b).toString().padStart(d,"0").replace(/0+$/,"");return f?w.toString()+"."+f:w.toString();}
function toRaw(value:string,decimals:number){
 const parts=value.split(".");
 if(parts.length>2||!parts[0]||!/^[0-9]+$/.test(parts[0]))throw new Error("Invalid decimal token balance");
 const frac=parts[1]??"";
 if(frac&&!/^[0-9]+$/.test(frac))throw new Error("Invalid decimal token balance");
 if(frac.length>decimals)throw new Error("Balance precision exceeds on-chain decimals");
 return BigInt(parts[0])*10n**BigInt(decimals)+BigInt((frac+"0".repeat(decimals)).slice(0,decimals)||"0");
}
async function jupiterSell(mint:string,amount:string){
 const u=new URL("https://api.jup.ag/swap/v2/order");u.searchParams.set("inputMint",mint);u.searchParams.set("outputMint",USDC);u.searchParams.set("amount",amount);u.searchParams.set("taker",SOL_WALLET);u.searchParams.set("maxSupportedTransactionVersion","0");
 const h:Record<string,string>={};if(JUP_KEY)h["x-api-key"]=JUP_KEY;
 const r=await fetch(u,{headers:h,signal:AbortSignal.timeout(20000)});const q:any=await r.json().catch(()=>({}));
 if(!r.ok||!q.outAmount||typeof q.transaction!=="string"||q.transaction.length===0||!q.requestId) return {ok:false,error:q.errorMessage??q.message??"Jupiter order is not executable for this request",http_status:r.status,error_code:q.errorCode??null,router:q.router??null,mode:q.mode??null,response_keys:Object.keys(q??{}),transaction_state:q.transaction===null?"null":typeof q.transaction==="string"?(q.transaction.length===0?"empty_string":"present"):"missing_or_non_string",in_amount:q.inAmount??null,out_amount_present:!!q.outAmount,request_id_present:!!q.requestId,response_error:q.error??null};
 // Swap API v2 /order does not document priceImpactPct. The full-size exact-in quote is used as the liquidation value; price impact is reflected in its actual output amount. Do not invent a price-impact figure.

 const sim=await rpc(SOL_RPC,"simulateTransaction",[q.transaction,{encoding:"base64",commitment:"confirmed",sigVerify:false,replaceRecentBlockhash:true,innerInstructions:false}]);
 if(sim?.value?.err!==null) return {ok:false,error:"Unsigned transaction simulation failed",simulation_error:sim?.value?.err??"unknown"};
 let feeLamports:string|null=null;
 try{const bin=atob(q.transaction);const bytes=Uint8Array.from(bin,c=>c.charCodeAt(0));let o=0,shift=0,sigs=0;for(let i=0;i<3;i++){const b=bytes[o++];sigs|=(b&127)<<shift;if(!(b&128))break;shift+=7;}const start=o+sigs*64;const msg=btoa(Array.from(bytes.slice(start)).map(c=>String.fromCharCode(c)).join(""));const f=await rpc(SOL_RPC,"getFeeForMessage",[msg,{commitment:"confirmed"}]);feeLamports=f?.value==null?null:String(f.value);}catch{}
 return {ok:true,provider:"Jupiter Swap API v2 order",input_mint:mint,input_raw:amount,output_mint:USDC,output_raw:String(q.outAmount),output_usdc:units(BigInt(q.outAmount),6),price_impact_pct:null,price_impact_status:"not_returned_by_swap_v2_order; full-size executable quote output used as liquidation value",route_fee_bps:q.feeBps??null,router:q.router??null,simulation_ok:true,simulation_units:sim?.value?.unitsConsumed??null,estimated_network_fee_lamports:feeLamports,request_id:q.requestId,quoted_at:new Date().toISOString(),unsigned_order:true};
}
async function criusPrice(address:string){const r=await fetch("https://api.crius.sh/v1/robinhood/token/"+address+"/price",{signal:AbortSignal.timeout(12000)});const j:any=await r.json().catch(()=>({}));if(!r.ok||!j.data)throw new Error("Crius token valuation unavailable");const d=j.data;const usd=Number(d.usd);if(d.confidence!=="high"||d.thin_liquidity!==false||!Number.isFinite(usd)||usd<=0||Number(j.meta?.lag_ms??999999)>15000)throw new Error("Crius price failed confidence, liquidity or freshness gate");const eth=Number(d.eth??0);const eth_usd=Number(d.eth_usd??(eth>0?usd/eth:0));return {usd,eth_usd,confidence:d.confidence,thin_liquidity:d.thin_liquidity,quote_liquidity_usd:Number(d.quote_liquidity_usd??0),source_pool:d.source_pool??null,block:j.meta?.block??null,lag_ms:j.meta?.lag_ms??null};}
async function nbbSell(amount:bigint){
 const allowanceRaw=await rpc(RH_RPC,"eth_call",[{to:NBB,data:encodeFunctionData({abi:erc20,functionName:"allowance",args:[RH_WALLET,CURVE]})},"latest"]);
 const allowance=BigInt(allowanceRaw);
 if(allowance<amount){
  let partial:any={attempted:false,reason:"No existing allowance"};
  if(allowance>0n){
   const partialData=encodeFunctionData({abi,functionName:"sell",args:[allowance,0n,RH_WALLET]});
   const partialTx={from:RH_WALLET,to:CURVE,data:partialData,value:"0x0"};
   partial={attempted:true,input_nbb:units(allowance,18),input_raw:allowance.toString(),full_inventory_quote:false,valuation_credit_usd:0};
   try{const out=await rpc(RH_RPC,"eth_call",[partialTx,"latest"]);partial.eth_call_ok=true;partial.output_usdg=units(BigInt(out),6);partial.output_usdg_raw=String(BigInt(out));}
   catch(e){partial.eth_call_ok=false;partial.eth_call_error=e instanceof Error?e.message:String(e);}
   try{const gas=await rpc(RH_RPC,"eth_estimateGas",[partialTx]);partial.gas_estimation_ok=true;partial.estimated_gas=String(BigInt(gas));}
   catch(e){partial.gas_estimation_ok=false;partial.gas_estimation_error=e instanceof Error?e.message:String(e);}
   if(partial.eth_call_ok&&partial.gas_estimation_ok){
    try{
     const [reserve,curveBalance,gasPrice,price]=await Promise.all([
      rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi,functionName:"realQuoteReserve"})},"latest"]),
      rpc(RH_RPC,"eth_call",[{to:USDG,data:"0x70a08231"+CURVE.slice(2).padStart(64,"0")},"latest"]),
      rpc(RH_RPC,"eth_gasPrice",[]),
      criusPrice(USDG)
     ]);
     const out=BigInt(partial.output_usdg_raw),reserveRaw=BigInt(reserve),curveRaw=BigInt(curveBalance);
     const gasWei=BigInt(partial.estimated_gas)*BigInt(gasPrice);
     const ethUsd=Number(price.eth_usd??(Number(price.eth)>0?Number(price.usd)/Number(price.eth):0));
     if(!Number.isFinite(ethUsd)||ethUsd<=0)throw new Error("Fresh ETH/USD gas price unavailable");
     const gasUsd=Number(gasWei)/1e18*ethUsd;
     const grossUsd=Number(out)/1e6*price.usd;
     partial.payout_capacity_usdg=units(reserveRaw<curveRaw?reserveRaw:curveRaw,6);
     partial.quote_within_payout_capacity=out<=reserveRaw&&out<=curveRaw;
     partial.usdg_price_usd=price.usd;
     partial.usdg_price_confidence=price.confidence;
     partial.usdg_quote_liquidity_usd=price.quote_liquidity_usd;
     partial.estimated_gas_usd=gasUsd;
     partial.indicative_net_usd=Math.max(0,grossUsd-gasUsd);
     partial.all_in_diagnostic_ok=partial.quote_within_payout_capacity&&partial.indicative_net_usd>0;
     partial.valuation_credit_usd=0;
    }catch(e){partial.all_in_diagnostic_ok=false;partial.all_in_diagnostic_error=e instanceof Error?e.message:String(e);}
   }
  }
  throw new Error("Full-inventory NBB valuation blocked: existing allowance is insufficient. required_raw="+amount.toString()+", existing_allowance_raw="+allowance.toString()+". Allowance-limited all-in quote is diagnostic only and receives $0 working-capital credit: "+JSON.stringify(partial)+". No approval was requested or submitted.");
 }
 const data=encodeFunctionData({abi,functionName:"sell",args:[amount,0n,RH_WALLET]});
 const tx={from:RH_WALLET,to:CURVE,data,value:"0x0"};
 const [out,gas,gasPrice,reserve,usdgBalance,price]=await Promise.all([
  rpc(RH_RPC,"eth_call",[tx,"latest"]),rpc(RH_RPC,"eth_estimateGas",[tx]),rpc(RH_RPC,"eth_gasPrice",[]),
  rpc(RH_RPC,"eth_call",[{to:CURVE,data:encodeFunctionData({abi,functionName:"realQuoteReserve"})},"latest"]),
  rpc(RH_RPC,"eth_call",[{to:USDG,data:"0x70a08231"+CURVE.slice(2).padStart(64,"0")},"latest"]),
  criusPrice(USDG)
 ]);
 const outRaw=BigInt(out),reserveRaw=BigInt(reserve),curveBal=BigInt(usdgBalance);
 if(outRaw>reserveRaw||outRaw>curveBal)throw new Error("Pons real USDG payout capacity is below the full-inventory quote");
 const gasWei=BigInt(gas)*BigInt(gasPrice),ethUsd=Number(price.eth_usd??(Number(price.eth)>0?Number(price.usd)/Number(price.eth):0));if(!Number.isFinite(ethUsd)||ethUsd<=0)throw new Error("Cannot independently value Robinhood gas cost in USD");
 const gasUsd=Number(gasWei)/1e18*ethUsd;
 const gross=Number(outRaw)/1e6*price.usd;
 const net=Math.max(0,gross-gasUsd);
 return {ok:true,provider:"Pons sell eth_call + eth_estimateGas; USDG valued by fresh high-confidence Crius market data",input_raw:amount.toString(),output_usdg_raw:outRaw.toString(),output_usdg:units(outRaw,6),usd_per_usdg:price.usd,gross_usd:gross,estimated_gas_units:String(gas),gas_price_wei:String(gasPrice),estimated_gas_usd:gasUsd,net_usd:net,real_usdg_reserve:units(reserveRaw,6),curve_usdg_balance:units(curveBal,6),price_evidence:price,eth_call_success:true,gas_estimation_success:true,unsigned_call_only:true};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="POST")return new Response(JSON.stringify({ok:false,error:"POST required"}),{status:405,headers:H});
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return new Response(JSON.stringify({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"}),{status:401,headers:H});
 try{
  const rows:any[]=await db("inventory?select=chain,token_symbol,token_address,available_amount,reserved_amount,token_decimals,verification_status,observed_at&order=chain,token_symbol");
  const now=Date.now(),results:any[]=[];
  for(const row of rows){
   const address=String(row.token_address??"");
   const free=Number(row.available_amount??0)-Number(row.reserved_amount??0);
   const observed=Date.parse(row.observed_at??"");
   if(row.verification_status!=="verified"||!Number.isFinite(observed)||now-observed>60000||free<=0){results.push({chain:row.chain,token:row.token_symbol,status:"pending",reason:"No positive unreserved balance with a fresh verified snapshot"});continue;}
   try{
    let valuation:any=null;
    if(row.chain==="solana"&&address===USDC){
      const decimals=Number(row.token_decimals);
      if(decimals!==6)throw new Error("USDC mint decimals mismatch; direct settlement valuation refused");
      const mintCheck=await rpc(SOL_RPC,"getAccountInfo",[USDC,{encoding:"base64",commitment:"confirmed"}]);
      if(!mintCheck?.value||mintCheck.value.owner!=="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")throw new Error("USDC mint account or token program verification failed");
      const raw=toRaw(String(row.available_amount),6)-toRaw(String(row.reserved_amount??"0"),6);
      if(raw<=0n)throw new Error("Unreserved USDC balance is zero");
      const directUsd=Number(units(raw,6));
      valuation={value_usd:directUsd,valuation_source:"verified_usdc_direct_settlement_balance_at_face_value",valuation_quote_snapshot:{asset_mint:USDC,token_program:mintCheck.value.owner,unreserved_usdc:units(raw,6),usd_value_at_face_value:directUsd,valuation_method:"direct_usdc_settlement_asset_not_a_swap_quote",peg_risk_note:"USD stablecoin peg and issuer risks remain; no liquidation transaction is represented."}};
    }else if(row.chain==="solana"){
      const mint=address==="native"?WSOL:address;
      if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint))throw new Error("Invalid Solana mint");
      const decimals=Number(row.token_decimals);
      if(!Number.isInteger(decimals)||decimals<0||decimals>18)throw new Error("Missing or invalid token decimals");
      const raw=toRaw(String(row.available_amount),decimals)-toRaw(String(row.reserved_amount??"0"),decimals);
      if(raw<=0n)throw new Error("Unreserved raw amount is zero");
      const q=await jupiterSell(mint,raw.toString());
      if(!q.ok)throw new Error("Jupiter order diagnostics: "+JSON.stringify(q));
      const feeLamports=q.estimated_network_fee_lamports?BigInt(q.estimated_network_fee_lamports):null;
      if(feeLamports===null)throw new Error("Solana network fee could not be estimated; valuation fails closed");
      const solPrice=await fetch("https://api.jup.ag/price/v3?ids="+WSOL,{headers:JUP_KEY?{"x-api-key":JUP_KEY}:{},signal:AbortSignal.timeout(10000)});
      const p:any=await solPrice.json();
      const usd=Number(p?.[WSOL]?.usdPrice??p?.data?.[WSOL]?.usdPrice??0);
      if(!Number.isFinite(usd)||usd<=0)throw new Error("Cannot independently value Solana network fee");
      const feeUsd=Number(feeLamports)/1e9*usd;
      const net=Math.max(0,Number(q.output_usdc)-feeUsd);
      if(net<=0)throw new Error("Net executable sell proceeds are not positive");
      valuation={value_usd:net,valuation_source:"jupiter_swap_v2_exact_in_simulated_net_usdc",valuation_quote_snapshot:{...q,estimated_network_fee_usd:feeUsd,unreserved_token_amount:free,net_sellable_usd:net}};
    }else if(row.chain==="robinhood"&&address.toLowerCase()==="native"&&String(row.token_symbol??"").toUpperCase()==="ETH"){
      const raw=toRaw(String(row.available_amount),18)-toRaw(String(row.reserved_amount??"0"),18);
      if(raw<=0n)throw new Error("Unreserved native ETH balance is zero");
      const chainId=BigInt(await rpc(RH_RPC,"eth_chainId",[]));
      if(chainId!==4663n)throw new Error("ETH route RPC is not Robinhood Chain 4663");
      const weth="0x0bd7d308f8e1639fab988df18a8011f41eacad73";
      const router="0xcaf681a66d020601342297493863e78c959e5cb2";
      const quoter="0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7";
      const [wethCode,routerCode,quoterCode]=await Promise.all([
       rpc(RH_RPC,"eth_getCode",[weth,"latest"]),rpc(RH_RPC,"eth_getCode",[router,"latest"]),rpc(RH_RPC,"eth_getCode",[quoter,"latest"])
      ]);
      if([wethCode,routerCode,quoterCode].some((x:any)=>!x||x==="0x"))throw new Error("Uniswap WETH/router/quoter deployment check failed");
      const gasReserve=200000000000000n;
      const amountIn=raw>gasReserve?raw-gasReserve:0n;
      if(amountIn<=0n)throw new Error("ETH balance is too small after conservative gas reserve");
      const quoterAbi=parseAbi(["function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns(uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)"]);
      const routerAbi=parseAbi(["function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns(uint256 amountOut)"]);
      const factory="0x1f7d7550b1b028f7571e69a784071f0205fd2efa";
      const factoryCode=await rpc(RH_RPC,"eth_getCode",[factory,"latest"]);
      const poolAbi=parseAbi(["function getPool(address tokenA,address tokenB,uint24 fee) view returns(address pool)"]);
      const fees=[100,500,3000,10000];
      const quotes:any[]=[];
      const quoteAttempts:any[]=[];
      const poolChecks:any[]=[];
      for(const fee of fees){
       try{
        const poolData=encodeFunctionData({abi:poolAbi,functionName:"getPool",args:[weth,USDG,fee]});
        const pool=await rpc(RH_RPC,"eth_call",[{to:factory,data:poolData},"latest"]);
        const poolAddress="0x"+String(pool).slice(-40);
        const exists=poolAddress.toLowerCase()!=="0x0000000000000000000000000000000000000000";
        const poolCode=exists?await rpc(RH_RPC,"eth_getCode",[poolAddress,"latest"]):"0x";
        const state:any={fee,pool:poolAddress,pool_exists:exists,pool_has_code:poolCode!=="0x"};
        if(exists&&poolCode!=="0x"){
         const poolStateAbi=parseAbi(["function token0() view returns(address)","function token1() view returns(address)","function fee() view returns(uint24)","function liquidity() view returns(uint128)","function slot0() view returns(uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)"]);
         try{
          const [t0,t1,pf,liq,s0]=await Promise.all([
           rpc(RH_RPC,"eth_call",[{to:poolAddress,data:encodeFunctionData({abi:poolStateAbi,functionName:"token0"})},"latest"]),
           rpc(RH_RPC,"eth_call",[{to:poolAddress,data:encodeFunctionData({abi:poolStateAbi,functionName:"token1"})},"latest"]),
           rpc(RH_RPC,"eth_call",[{to:poolAddress,data:encodeFunctionData({abi:poolStateAbi,functionName:"fee"})},"latest"]),
           rpc(RH_RPC,"eth_call",[{to:poolAddress,data:encodeFunctionData({abi:poolStateAbi,functionName:"liquidity"})},"latest"]),
           rpc(RH_RPC,"eth_call",[{to:poolAddress,data:encodeFunctionData({abi:poolStateAbi,functionName:"slot0"})},"latest"])
          ]);
          const slot=String(s0);
          state.token0="0x"+String(t0).slice(-40);state.token1="0x"+String(t1).slice(-40);
          state.pool_fee=Number(BigInt(pf));state.liquidity=String(BigInt(liq));
          state.sqrt_price_x96=slot.length>=66?BigInt("0x"+slot.slice(2,66)).toString():null;
          state.tick=slot.length>=130?Number(BigInt("0x"+slot.slice(66,130))>=1n<<255n?BigInt("0x"+slot.slice(66,130))-(1n<<256n):BigInt("0x"+slot.slice(66,130))):null;
          if(state.sqrt_price_x96&&state.tick!==null){
           const sqrt=BigInt(state.sqrt_price_x96),q96=1n<<96n;
           const tickSqrt=(tick:number)=>{const ratio=Math.pow(1.0001,tick);return BigInt(Math.floor(Math.sqrt(ratio)*Number(q96)));};
           const lower=tickSqrt(state.tick),upper=tickSqrt(state.tick+1);
           state.tick_price_consistent=sqrt>=lower&&sqrt<upper;
           state.sqrt_price_tick_lower=lower.toString();state.sqrt_price_tick_upper=upper.toString();
           const rawPrice=Number((sqrt*sqrt*1000000000000000000n)/(q96*q96))/1e18;
           state.price_token1_per_token0_raw=rawPrice;
           state.price_token1_per_token0_human=rawPrice*1e12;
          }
         }catch(e){state.state_read_error=e instanceof Error?e.message:String(e);}
        }
        poolChecks.push(state);
       }catch(e){poolChecks.push({fee,error:e instanceof Error?e.message:String(e)});}
      }
      for(const p of poolChecks){if(p.pool_exists&&p.pool_has_code&&p.tick_price_consistent===false)throw new Error("Pool state integrity check failed: sqrtPriceX96 does not match slot0 tick for fee "+p.fee);}
      for(const fee of fees){
       const data=encodeFunctionData({abi:quoterAbi,functionName:"quoteExactInputSingle",args:[{tokenIn:weth,tokenOut:USDG,fee,amountIn,sqrtPriceLimitX96:0n}]});
       try{
        const out=await rpc(RH_RPC,"eth_call",[{to:quoter,data},"latest"]);
        const encoded=String(out);
        if(!/^0x[0-9a-fA-F]{256,}$/.test(encoded))throw new Error("Quoter returned malformed ABI data: "+encoded.slice(0,160));
        const amountOut=BigInt("0x"+encoded.slice(2,66));
        quoteAttempts.push({fee,status:amountOut>0n?"quoted":"zero_output",amount_out_raw:amountOut.toString()});
        if(amountOut>0n)quotes.push({fee,amount_out_raw:amountOut.toString(),amount_out_usdg:units(amountOut,6)});
       }catch(e){
        const v2Error=e instanceof Error?e.message:String(e);
        try{
         const quoterV1Abi=parseAbi(["function quoteExactInputSingle(address tokenIn,address tokenOut,uint24 fee,uint256 amountIn,uint160 sqrtPriceLimitX96) returns(uint256 amountOut)"]);
         const v1Data=encodeFunctionData({abi:quoterV1Abi,functionName:"quoteExactInputSingle",args:[weth,USDG,fee,amountIn,0n]});
         const v1Out=await rpc(RH_RPC,"eth_call",[{to:quoter,data:v1Data},"latest"]);
         const amountOut=BigInt(v1Out);
         quoteAttempts.push({fee,status:amountOut>0n?"quoted_legacy_signature":"zero_output_legacy_signature",abi:"QuoterV1_flat_arguments",amount_out_raw:amountOut.toString(),quoter_v2_error:v2Error});
         if(amountOut>0n)quotes.push({fee,amount_out_raw:amountOut.toString(),amount_out_usdg:units(amountOut,6),quote_abi:"QuoterV1_flat_arguments"});
        }catch(v1e){
         quoteAttempts.push({fee,status:"both_signatures_reverted",quoter_v2_error:v2Error,legacy_signature_error:v1e instanceof Error?v1e.message:String(v1e)});
        }
       }
      }
      if(!quotes.length)throw new Error("Uniswap V3 QuoterV2 diagnostics: "+JSON.stringify({chain_id:Number(chainId),factory,factory_has_code:factoryCode!=="0x",weth,usdG:USDG,quoter,quoter_code_bytes:(String(quoterCode).length-2)/2,quoter_v2_tuple_order:"tokenIn,tokenOut,amountIn,fee,sqrtPriceLimitX96",quoter_v2_selector:data.slice(0,10),amount_in_raw:amountIn.toString(),pool_checks:poolChecks,quote_attempts:quoteAttempts}));
      quotes.sort((a,b)=>BigInt(a.amount_out_raw)>BigInt(b.amount_out_raw)?-1:1);
      const best=quotes[0];
      // SwapRouter02 accepts native ETH directly for WETH-input exactInputSingle; it has no wrapETH method.
      // Keep this as an unsigned eth_call / gas-estimation diagnostic only.
      const swap=encodeFunctionData({abi:routerAbi,functionName:"exactInputSingle",args:[{tokenIn:weth,tokenOut:USDG,fee:best.fee,recipient:RH_WALLET,amountIn,amountOutMinimum:0n,sqrtPriceLimitX96:0n}]});
      const tx={from:RH_WALLET,to:router,data:swap,value:"0x"+amountIn.toString(16)};
      const gas=BigInt(await rpc(RH_RPC,"eth_estimateGas",[tx]));
      const [gasPrice,price]=await Promise.all([rpc(RH_RPC,"eth_gasPrice",[]),criusPrice(USDG)]);
      const gasWei=gas*BigInt(gasPrice);
      const ethUsd=Number(price.eth_usd??0);
      if(!Number.isFinite(ethUsd)||ethUsd<=0)throw new Error("Fresh ETH/USD gas valuation unavailable");
      const gasUsd=Number(gasWei)/1e18*ethUsd;
      const grossUsd=Number(best.amount_out_raw)/1e6*price.usd;
      const netUsd=grossUsd-gasUsd;
      if(netUsd<=0)throw new Error("ETH/USDG route net proceeds are not positive after gas");
      valuation={value_usd:netUsd,valuation_source:"uniswap_v3_weth_usdg_exact_input_quoter_and_router_gas_estimate",valuation_quote_snapshot:{chain_id:4663,weth,usdG:USDG,router,quoter,amount_in_eth:units(amountIn,18),native_eth_balance:units(raw,18),gas_reserve_eth:units(gasReserve,18),fee_tier:best.fee,amount_out_usdg:best.amount_out_usdg,quote_fee_tiers_tested:fees,valid_quotes:quotes,router_multicall_gas_estimate:gas.toString(),gas_price_wei:String(gasPrice),estimated_gas_usd:gasUsd,usdG_price_usd:price.usd,usdG_price_confidence:price.confidence,usdG_quote_liquidity_usd:price.quote_liquidity_usd,net_sell_value_usd:netUsd,transaction_unsigned:true,eth_call_and_gas_estimate_only:true,verified_at:new Date().toISOString()}};
    }else if(row.chain==="robinhood"&&address.toLowerCase()===USDG.toLowerCase()){
      const decimals=Number(row.token_decimals);
      if(decimals!==6)throw new Error("USDG inventory decimals mismatch; expected 6");
      const [chainId,code,decimalsHex,symbolHex,nameHex]=await Promise.all([
       rpc(RH_RPC,"eth_chainId",[]),
       rpc(RH_RPC,"eth_getCode",[USDG,"latest"]),
       rpc(RH_RPC,"eth_call",[{to:USDG,data:"0x313ce567"},"latest"]),
       rpc(RH_RPC,"eth_call",[{to:USDG,data:"0x95d89b41"},"latest"]),
       rpc(RH_RPC,"eth_call",[{to:USDG,data:"0x06fdde03"},"latest"])
      ]);
      if(BigInt(chainId)!==4663n)throw new Error("RPC chain ID is not Robinhood Chain 4663");
      if(!code||code==="0x")throw new Error("USDG contract has no deployed code");
      if(BigInt(decimalsHex)!==6n)throw new Error("On-chain USDG decimals are not 6");
      const decodeString=(hex:string)=>{const raw=hex.replace(/^0x/,"");if(!raw||raw.length<64)throw new Error("Malformed ERC20 metadata");const first=BigInt("0x"+raw.slice(0,64));let bytes="";if(first===32n&&raw.length>=128){const offset=Number(first)*2;const len=Number(BigInt("0x"+raw.slice(offset,offset+64)));bytes=raw.slice(offset+64,offset+64+len*2);}else{bytes=raw.slice(0,64).replace(/(00)+$/,"");}return new TextDecoder().decode(Uint8Array.from(bytes.match(/.{2}/g)??[],b=>parseInt(b,16))).replace(/\u0000/g,"").trim();};
      const symbol=decodeString(symbolHex),name=decodeString(nameHex);
      if(symbol!=="USDG"||!name.toLowerCase().includes("global dollar"))throw new Error("On-chain USDG metadata mismatch: symbol="+symbol+", name="+name);
      const raw=toRaw(String(row.available_amount),6)-toRaw(String(row.reserved_amount??"0"),6);
      if(raw<=0n)throw new Error("Unreserved USDG balance is zero");
      const faceUsd=Number(units(raw,6));
      valuation={value_usd:faceUsd,valuation_source:"verified_usdg_direct_settlement_balance_at_face_value",valuation_quote_snapshot:{chain_id:4663,token:USDG,onchain_name:name,onchain_symbol:symbol,onchain_decimals:6,unreserved_usdg:units(raw,6),usd_value_at_face_value:faceUsd,valuation_method:"direct_verified_global_dollar_settlement_balance_not_a_swap_quote",issuer:"Paxos",peg_risk_note:"USDG is a dollar stablecoin; face-value accounting carries issuer, redemption, liquidity and peg risk. No liquidation transaction is represented.",verified_at:new Date().toISOString()}};
    }else if(row.chain==="robinhood"&&address.toLowerCase()===NBB.toLowerCase()){
      const decimals=Number(row.token_decimals);if(decimals!==18)throw new Error("NBB decimals must equal 18");
      const raw=toRaw(String(row.available_amount),18)-toRaw(String(row.reserved_amount??"0"),18);if(raw<=0n)throw new Error("Unreserved NBB amount is zero");
      const q=await nbbSell(raw);
      valuation={value_usd:q.net_usd,valuation_source:"pons_nbb_exact_sell_eth_call_net_usdg",valuation_quote_snapshot:{...q,unreserved_token_amount:free,net_sellable_usd:q.net_usd}};
    }else{
      throw new Error("No verified executable sell route to USD stablecoin for this asset; it remains valued at $0 until a route is independently proven");
    }
    const verifiedAt=new Date().toISOString(),expires=new Date(now+30000).toISOString();
    await db("inventory?chain=eq."+encodeURIComponent(row.chain)+"&token_address=eq."+encodeURIComponent(address),"PATCH",{valuation_status:"verified",value_usd:valuation.value_usd,valuation_source:valuation.valuation_source,valuation_quote_snapshot:valuation.valuation_quote_snapshot,valuation_verified_at:verifiedAt,valuation_expires_at:expires});
    results.push({chain:row.chain,token:row.token_symbol,status:"verified",unreserved_amount:free,value_usd:valuation.value_usd,expires_at:expires,source:valuation.valuation_source});
   }catch(e){
    await db("inventory?chain=eq."+encodeURIComponent(row.chain)+"&token_address=eq."+encodeURIComponent(address),"PATCH",{valuation_status:"pending",value_usd:0,valuation_source:null,valuation_quote_snapshot:null,valuation_verified_at:null,valuation_expires_at:null});
    results.push({chain:row.chain,token:row.token_symbol,status:"pending",value_usd:0,reason:e instanceof Error?e.message:String(e)});
   }
  }
  return new Response(JSON.stringify({ok:true,valuation_engine:"central_wallet_independent_sell_valuation",version:12,read_only_quotes:true,database_valuation_updates:true,assets_checked:rows.length,verified_assets:results.filter(x=>x.status==="verified").length,unvalued_assets:results.filter(x=>x.status!=="verified").length,results,valuation_ttl_seconds:30,policy:"Exact full-size executable sell quotes count for non-settlement assets. Verified native USDC settlement balances are counted at face value; unsupported or illiquid assets remain $0.",trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,approvals_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false}),{headers:H});
 }catch(e){const message=e instanceof Error?e.message:String(e);console.error("central_wallet_sell_valuation_failed",message);return new Response(JSON.stringify({ok:false,error:message,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false}),{status:400,headers:H});}
});