/// <reference lib="deno.ns" />
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { encodeFunctionData, decodeFunctionResult, parseAbi, type Address, type Hex } from "npm:viem@2.21.54";

const RPC = "https://rpc.mainnet.chain.robinhood.com";
const FACTORY: Address = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";
const QUOTER: Address = "0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7";
const WETH: Address = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";
const USDG: Address = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const NBB: Address = "0xfc786a3d29753aea901020c628e57354a1361690";
const FEE = 10000;

const factoryAbi = parseAbi(["function getPool(address tokenA,address tokenB,uint24 fee) view returns(address pool)"]);
const poolAbi = parseAbi([
  "function token0() view returns(address)",
  "function token1() view returns(address)",
  "function fee() view returns(uint24)"
]);
const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)"
]);
const ercAbi = parseAbi(["function decimals() view returns(uint8)"]);
const H = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers:H});

async function rpc(method:string, params:unknown[]) {
  const r = await fetch(RPC, {method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});
  const j:any = await r.json().catch(()=>({}));
  if (!r.ok || j.error) throw new Error(JSON.stringify({method,status:r.status,error:j.error??null}));
  return j.result;
}
async function call(to:Address,data:Hex): Promise<Hex> {
  return await rpc("eth_call",[{to,data},"latest"]) as Hex;
}
async function decimals(token:Address) {
  const raw = await call(token,encodeFunctionData({abi:ercAbi,functionName:"decimals"}));
  return Number(decodeFunctionResult({abi:ercAbi,functionName:"decimals",data:raw}));
}
function amountRaw(value:string, d:number) {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error("Invalid decimal amount.");
  const [whole,frac=""] = value.split(".");
  if (frac.length>d) throw new Error("Amount has too many decimal places.");
  return (BigInt(whole)*10n**BigInt(d)+BigInt((frac+"0".repeat(d)).slice(0,d)||"0")).toString();
}
function fmt(raw:string,d:number) {
  const n=BigInt(raw),base=10n**BigInt(d),w=n/base,f=(n%base).toString().padStart(d,"0").replace(/0+$/,"");
  return f?w.toString()+"."+f:w.toString();
}
function same(a:string,b:string){return a.toLowerCase()===b.toLowerCase();}

async function pool(a:Address,b:Address) {
  const raw=await call(FACTORY,encodeFunctionData({abi:factoryAbi,functionName:"getPool",args:[a,b,FEE]}));
  const address=("0x"+raw.slice(-40)) as Address;
  const exists=address.toLowerCase()!=="0x0000000000000000000000000000000000000000";
  const bytecode=exists?String(await rpc("eth_getCode",[address,"latest"])):"0x";
  if(!exists||bytecode==="0x") return {token_a:a,token_b:b,fee_tier_units:FEE,pool:address,exists,has_code:bytecode!=="0x",identity_verified:false,identity_error:"Pool missing or has no runtime bytecode."};
  const [t0raw,t1raw,feeRaw]=await Promise.all([
    call(address,encodeFunctionData({abi:poolAbi,functionName:"token0"})),
    call(address,encodeFunctionData({abi:poolAbi,functionName:"token1"})),
    call(address,encodeFunctionData({abi:poolAbi,functionName:"fee"}))
  ]);
  const token0=String(decodeFunctionResult({abi:poolAbi,functionName:"token0",data:t0raw}));
  const token1=String(decodeFunctionResult({abi:poolAbi,functionName:"token1",data:t1raw}));
  const fee=Number(decodeFunctionResult({abi:poolAbi,functionName:"fee",data:feeRaw}));
  const expected=[a,b].sort((x,y)=>x.toLowerCase().localeCompare(y.toLowerCase()));
  const actual=[token0,token1];
  const identity=same(actual[0],expected[0])&&same(actual[1],expected[1])&&fee===FEE;
  return {token_a:a,token_b:b,fee_tier_units:FEE,pool:address,exists,has_code:true,token0,token1,observed_fee_tier_units:fee,identity_verified:identity,identity_error:identity?null:"Pool token order or fee tier does not match the requested market."};
}
async function quote(input:Address,output:Address,amount:string) {
  const data=encodeFunctionData({abi:quoterAbi,functionName:"quoteExactInputSingle",args:[{
    tokenIn:input,tokenOut:output,amountIn:BigInt(amount),fee:FEE,sqrtPriceLimitX96:0n
  }]});
  const raw=await call(QUOTER,data);
  const decoded=decodeFunctionResult({abi:quoterAbi,functionName:"quoteExactInputSingle",data:raw});
  return {amount_out_raw:decoded[0].toString(),sqrt_price_x96_after:decoded[1].toString(),
    initialized_ticks_crossed:Number(decoded[2]),gas_estimate:decoded[3].toString()};
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS") return new Response("ok",{headers:H});
  if(req.method!=="GET") return reply({ok:false,error:"GET_ONLY",read_only:true},405);
  try {
    const [chain,block,decWeth,decUsdg,decNbb,factoryCode,quoterCode]=await Promise.all([
      rpc("eth_chainId",[]),rpc("eth_blockNumber",[]),decimals(WETH),decimals(USDG),decimals(NBB),
      rpc("eth_getCode",[FACTORY,"latest"]),rpc("eth_getCode",[QUOTER,"latest"])
    ]);
    const chainId=Number(BigInt(chain));
    if(chainId!==4663) throw new Error("Wrong chain: expected Robinhood Chain 4663.");
    if(decWeth!==18||decUsdg!==6||decNbb!==18) throw new Error("Token decimals do not match expected WETH 18, USDG 6, NBB 18.");
    if(typeof factoryCode!=="string"||factoryCode==="0x") throw new Error("Configured Pons V3 factory has no runtime bytecode.");
    if(typeof quoterCode!=="string"||quoterCode==="0x") throw new Error("Configured Pons V3 quoter has no runtime bytecode.");

    const u=new URL(req.url);
    const usdgAmount=u.searchParams.get("usdg_amount")??"1";
    const nbbAmount=u.searchParams.get("nbb_amount")??"1";
    const usdgRaw=amountRaw(usdgAmount,decUsdg),nbbRaw=amountRaw(nbbAmount,decNbb);
    if(BigInt(usdgRaw)===0n||BigInt(nbbRaw)===0n) throw new Error("Amounts must be greater than zero.");

    const [usdWeth,wethNbb]=await Promise.all([pool(USDG,WETH),pool(WETH,NBB)]);
    const poolsValid=usdWeth.identity_verified===true&&wethNbb.identity_verified===true;
    let nbbToUsdg:any={ok:false,route:["NBB","WETH","USDG"],error:""};
    let usdgToNbb:any={ok:false,route:["USDG","WETH","NBB"],error:""};
    if(poolsValid){
      const [sell1,buy1]=await Promise.allSettled([quote(NBB,WETH,nbbRaw),quote(USDG,WETH,usdgRaw)]);
      if(sell1.status==="fulfilled"){
        try{
          const second=await quote(WETH,USDG,sell1.value.amount_out_raw);
          nbbToUsdg={ok:true,route:["NBB","WETH","USDG"],input_amount:nbbAmount,input_amount_raw:nbbRaw,
            intermediate_weth:fmt(sell1.value.amount_out_raw,18),output_usdg:fmt(second.amount_out_raw,6),
            output_usdg_raw:second.amount_out_raw,first_hop:sell1.value,second_hop:second};
        }catch(e){nbbToUsdg.error=e instanceof Error?e.message:String(e);}
      }else nbbToUsdg.error=String(sell1.reason);
      if(buy1.status==="fulfilled"){
        try{
          const second=await quote(WETH,NBB,buy1.value.amount_out_raw);
          usdgToNbb={ok:true,route:["USDG","WETH","NBB"],input_amount:usdgAmount,input_amount_raw:usdgRaw,
            intermediate_weth:fmt(buy1.value.amount_out_raw,18),output_nbb:fmt(second.amount_out_raw,18),
            output_nbb_raw:second.amount_out_raw,first_hop:buy1.value,second_hop:second};
        }catch(e){usdgToNbb.error=e instanceof Error?e.message:String(e);}
      }else usdgToNbb.error=String(buy1.reason);
    }else{
      const errors=[usdWeth.identity_error,wethNbb.identity_error].filter(Boolean).join(" ");
      nbbToUsdg.error=errors||"Pons V3 pool identity verification failed.";
      usdgToNbb.error=nbbToUsdg.error;
    }
    const routesPass=nbbToUsdg.ok===true&&usdgToNbb.ok===true;
    return reply({
      ok:true,validator:"pons-v3-usdg-nbb-route-quote",version:2,read_only:true,
      chain_id:chainId,observed_block:String(BigInt(block)),factory:FACTORY,factory_runtime_code_verified:true,
      quoter:QUOTER,quoter_runtime_code_verified:true,fee_tier_units:FEE,fee_tier_percent:"1.00%",
      tokens:{WETH,USDG,NBB},decimals:{WETH:decWeth,USDG:decUsdg,NBB:decNbb},
      pools:{USDG_WETH:usdWeth,WETH_NBB:wethNbb},pool_identity_verified:poolsValid,
      quotes:{nbb_to_usdg:nbbToUsdg,usdg_to_nbb:usdgToNbb},route_quotes_passed:routesPass,
      transaction_built:false,approval_requested:false,signing_enabled:false,
      broadcasting_enabled:false,trading_enabled:false,funds_moved:false,
      note:"Read-only Pons V3 Quoter calls. Factory and pool identities are checked against the expected token pair and 1% fee tier before quoting. This does not create a swap transaction or prove profitability.",
      checked_at:new Date().toISOString()
    });
  } catch(e) {
    return reply({ok:false,validator:"pons-v3-usdg-nbb-route-quote",version:2,
      read_only:true,error:e instanceof Error?e.message:String(e),
      trading_enabled:false,funds_moved:false},200);
  }
});