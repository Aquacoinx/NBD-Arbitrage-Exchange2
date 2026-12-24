const DBC_POOL="3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const UINT=/^\d+$/;
const POS=(v:string)=>UINT.test(v)&&BigInt(v)>0n;
const ceilDiv=(a:bigint,b:bigint)=>a===0n?0n:(a+b-1n)/b;

export interface ExactDbcSellQuote {
  provider:"Meteora DBC";
  pool:string;
  inputRaw:string;
  outputRaw:string;
  minimumOutputRaw:string;
  observedAt:string;
  priceImpactBps:number;
  tradingFeeRaw:string;
  protocolFeeRaw:string;
  referralFeeRaw:string;
  simulationOk?:boolean;
}
export interface NbdBonusSizingInput {
  receiptFinalized:boolean;
  costsVerified:boolean;
  startingUsdcRaw:string;
  finalNbdBeforeBonusRaw:string;
  costsUsdcRaw:string;
  maxBonusNbdRaw:string;
  targetProfitBps:number;
  nowMs?:number;
  maxQuoteAgeSeconds?:number;
  maxIterations?:number;
  quoteExactNbdToUsdc:(combinedNbdRaw:string)=>Promise<ExactDbcSellQuote>;
}
export interface NbdBonusSizingResult {
  ok:boolean;
  status:string;
  requiredBonusNbdRaw:string|null;
  combinedNbdInputRaw:string|null;
  conservativeFinalUsdcRaw:string|null;
  netAfterCostsUsdcRaw:string|null;
  netReturnBps:number|null;
  targetProfitBps:number;
  quote:ExactDbcSellQuote|null;
  iterations:number;
  privateCalculation:true;
  source:"Meteora DBC bonding curve only";
  reason?:string;
}

function validateQuote(q:ExactDbcSellQuote,inputRaw:string,nowMs:number,maxAgeSeconds:number,requireSimulation:boolean):string|null {
  if(q.provider!=="Meteora DBC"||q.pool!==DBC_POOL)return "DBC_SOURCE_OR_POOL_MISMATCH";
  if(q.inputRaw!==inputRaw||!POS(q.inputRaw)||!POS(q.outputRaw)||!POS(q.minimumOutputRaw)||BigInt(q.minimumOutputRaw)>=BigInt(q.outputRaw))return "EXACT_SIZE_DBC_QUOTE_INVALID";
  if(![q.tradingFeeRaw,q.protocolFeeRaw,q.referralFeeRaw].every(x=>UINT.test(x)))return "DBC_FEE_BREAKDOWN_MISSING";
  if(!Number.isFinite(q.priceImpactBps)||q.priceImpactBps<0||q.priceImpactBps>10000)return "DBC_PRICE_IMPACT_INVALID";
  const observed=Date.parse(q.observedAt),age=nowMs-observed;
  if(!Number.isFinite(observed)||age<0||age>maxAgeSeconds*1000)return "DBC_QUOTE_STALE";
  if(requireSimulation&&q.simulationOk!==true)return "FINAL_DBC_QUOTE_SIMULATION_REQUIRED";
  return null;
}

export async function calculateNbdBonusByExactDbcQuote(input:NbdBonusSizingInput):Promise<NbdBonusSizingResult>{
  const base={targetProfitBps:input.targetProfitBps,iterations:0,privateCalculation:true as const,source:"Meteora DBC bonding curve only" as const};
  const blocked=(status:string,reason:string):NbdBonusSizingResult=>({...base,ok:false,status,reason,requiredBonusNbdRaw:null,combinedNbdInputRaw:null,conservativeFinalUsdcRaw:null,netAfterCostsUsdcRaw:null,netReturnBps:null,quote:null});
  if(!input.receiptFinalized)return blocked("BLOCKED_RECEIPT_NOT_FINALIZED","A finalized participant NBD receipt is required before bonus sizing.");
  if(!input.costsVerified)return blocked("BLOCKED_COSTS_UNVERIFIED","Gas, bridge, provider and conversion costs must be verified before bonus sizing.");
  if(!POS(input.startingUsdcRaw)||!POS(input.finalNbdBeforeBonusRaw)||!UINT.test(input.maxBonusNbdRaw)||!UINT.test(input.costsUsdcRaw))return blocked("BLOCKED_INVALID_CAPITAL_INPUTS","Capital, final NBD and bonus inventory must be valid raw-unit amounts.");
  if(!Number.isInteger(input.targetProfitBps)||input.targetProfitBps<200||input.targetProfitBps>500)return blocked("BLOCKED_TARGET_OUT_OF_RANGE","Target return must be between 200 and 500 basis points.");
  const nowMs=input.nowMs??Date.now(),maxAge=input.maxQuoteAgeSeconds??60,maxIterations=input.maxIterations??64;
  if(!Number.isInteger(maxIterations)||maxIterations<1||maxIterations>128)return blocked("BLOCKED_INVALID_SEARCH_LIMIT","Binary-search iteration limit is invalid.");
  const start=BigInt(input.startingUsdcRaw),costs=BigInt(input.costsUsdcRaw),baseNbd=BigInt(input.finalNbdBeforeBonusRaw),maxBonus=BigInt(input.maxBonusNbdRaw);
  const targetMin=ceilDiv(start*BigInt(10000+input.targetProfitBps),10000n)+costs;
  const targetMax=start*10500n/10000n+costs;
  const quote=async(amount:bigint,requireSimulation=false)=>{
    const q=await input.quoteExactNbdToUsdc(amount.toString());
    const error=validateQuote(q,amount.toString(),nowMs,maxAge,requireSimulation);
    return {q,error};
  };
  let iterations=0;
  let low=0n,high=maxBonus;
  const baseQuote=await quote(baseNbd);
  iterations++;
  if(baseQuote.error)return {...blocked("BLOCKED_BASE_DBC_QUOTE_INVALID",baseQuote.error),iterations};
  const baseNet=BigInt(baseQuote.q.minimumOutputRaw)-costs-start;
  const baseBps=Number(baseNet*10000n/start);
  if(baseBps>500)return {...blocked("BLOCKED_BASE_RETURN_ABOVE_MAX", "The cycle already exceeds the 5% ceiling before any bonus."),iterations};
  if(baseBps>=input.targetProfitBps){
    const finalCheck=await quote(baseNbd,true);iterations++;
    if(finalCheck.error)return {...blocked("BLOCKED_FINAL_DBC_SIMULATION",finalCheck.error),iterations};
    const net=BigInt(finalCheck.q.minimumOutputRaw)-costs-start;
    const bps=Number(net*10000n/start);
    if(bps<200||bps>500)return {...blocked("BLOCKED_FINAL_RETURN_OUTSIDE_POLICY","Conservative final return is outside the 2–5% policy."),iterations};
    return {...base,ok:true,status:"NO_BONUS_REQUIRED",requiredBonusNbdRaw:"0",combinedNbdInputRaw:baseNbd.toString(),conservativeFinalUsdcRaw:finalCheck.q.minimumOutputRaw,netAfterCostsUsdcRaw:(BigInt(finalCheck.q.minimumOutputRaw)-costs).toString(),netReturnBps:bps,quote:finalCheck.q,iterations};
  }
  const highQuote=await quote(baseNbd+high);
  iterations++;
  if(highQuote.error)return {...blocked("BLOCKED_MAX_BONUS_DBC_QUOTE_INVALID",highQuote.error),iterations};
  if(BigInt(highQuote.q.minimumOutputRaw)<targetMin)return {...blocked("BLOCKED_INSUFFICIENT_VERIFIED_NBD_INVENTORY","Maximum verified bonus inventory cannot meet the minimum net return target."),iterations};
  let converged=false;
  for(let i=0;i<maxIterations&&high-low>1n;i++){
    const mid=(low+high)/2n;
    const candidate=await quote(baseNbd+mid);iterations++;
    if(candidate.error)return {...blocked("BLOCKED_INTERMEDIATE_DBC_QUOTE_INVALID",candidate.error),iterations};
    if(BigInt(candidate.q.minimumOutputRaw)>=targetMin)high=mid;else low=mid;
  }
  converged=high-low<=1n;
  if(!converged)return {...blocked("BLOCKED_BONUS_SEARCH_DID_NOT_CONVERGE","Exact raw-unit bonus search did not converge within the configured quote limit."),iterations};
  const final=await quote(baseNbd+high,true);iterations++;
  if(final.error)return {...blocked("BLOCKED_FINAL_DBC_SIMULATION",final.error),iterations};
  const finalUsdc=BigInt(final.q.minimumOutputRaw),netAfterCosts=finalUsdc-costs,net=netAfterCosts-start,bps=Number(net*10000n/start);
  if(bps<200||bps>500||finalUsdc<targetMin||finalUsdc>targetMax)return {...blocked("BLOCKED_FINAL_RETURN_OUTSIDE_POLICY","Exact DBC minimum output does not place net return within 2–5% after verified costs."),iterations};
  return {...base,ok:true,status:"EXACT_DBC_BONUS_SIZED",requiredBonusNbdRaw:high.toString(),combinedNbdInputRaw:(baseNbd+high).toString(),conservativeFinalUsdcRaw:finalUsdc.toString(),netAfterCostsUsdcRaw:netAfterCosts.toString(),netReturnBps:bps,quote:final.q,iterations};
}
