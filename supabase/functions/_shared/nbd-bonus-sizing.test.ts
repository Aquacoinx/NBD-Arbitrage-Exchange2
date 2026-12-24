import { assertEquals } from "jsr:@std/assert@1";
import { calculateNbdBonusByExactDbcQuote, type ExactDbcSellQuote } from "./nbd-bonus-sizing.ts";

const now=Date.parse("2026-12-24T12:00:00Z");
const pool="3Jt1Eyr3zjoZXFVhHFh1WWTyVtsA1PsTN8jck8PUVSr3";
const quote=(inputRaw:string,overrides:Partial<ExactDbcSellQuote>={}):ExactDbcSellQuote=>({
 provider:"Meteora DBC",pool,inputRaw,outputRaw:inputRaw,
 minimumOutputRaw:(BigInt(inputRaw)-1n).toString(),observedAt:new Date(now).toISOString(),
 priceImpactBps:25,tradingFeeRaw:"0",protocolFeeRaw:"0",referralFeeRaw:"0",simulationOk:true,
 ...overrides
});
const base={
 receiptFinalized:true,costsVerified:true,startingUsdcRaw:"100000000",
 finalNbdBeforeBonusRaw:"98000000",costsUsdcRaw:"1000000",maxBonusNbdRaw:"10000000",
 targetProfitBps:200,nowMs:now,quoteExactNbdToUsdc:async(inputRaw:string)=>quote(inputRaw)
};

Deno.test("sizes the minimum NBD bonus from exact Meteora DBC output after costs",async()=>{
 const result=await calculateNbdBonusByExactDbcQuote(base);
 assertEquals(result.ok,true);
 assertEquals(result.status,"EXACT_DBC_BONUS_SIZED");
 assertEquals(result.requiredBonusNbdRaw,"5000001");
 assertEquals(result.netReturnBps,200);
 assertEquals(result.quote?.provider,"Meteora DBC");
});

Deno.test("does not size a bonus before a finalized participant receipt",async()=>{
 const result=await calculateNbdBonusByExactDbcQuote({...base,receiptFinalized:false});
 assertEquals(result.status,"BLOCKED_RECEIPT_NOT_FINALIZED");
});

Deno.test("does not size a bonus while all-in costs remain unverified",async()=>{
 const result=await calculateNbdBonusByExactDbcQuote({...base,costsVerified:false});
 assertEquals(result.status,"BLOCKED_COSTS_UNVERIFIED");
});

Deno.test("rejects stale or wrong-pool DBC quote evidence",async()=>{
 const stale=await calculateNbdBonusByExactDbcQuote({...base,quoteExactNbdToUsdc:async input=>quote(input,{observedAt:"2026-12-24T11:00:00Z"})});
 assertEquals(stale.status,"BLOCKED_BASE_DBC_QUOTE_INVALID");
 const wrong=await calculateNbdBonusByExactDbcQuote({...base,quoteExactNbdToUsdc:async input=>quote(input,{pool:"wrong"})});
 assertEquals(wrong.status,"BLOCKED_BASE_DBC_QUOTE_INVALID");
});

Deno.test("blocks when verified NBD inventory cannot achieve the minimum return",async()=>{
 const result=await calculateNbdBonusByExactDbcQuote({...base,maxBonusNbdRaw:"1000000"});
 assertEquals(result.status,"BLOCKED_INSUFFICIENT_VERIFIED_NBD_INVENTORY");
});

Deno.test("does not add a bonus when the conservative base return is already within policy",async()=>{
 const result=await calculateNbdBonusByExactDbcQuote({...base,finalNbdBeforeBonusRaw:"103000002"});
 assertEquals(result.ok,true);
 assertEquals(result.status,"NO_BONUS_REQUIRED");
 assertEquals(result.requiredBonusNbdRaw,"0");
});

Deno.test("allows a zero-inventory no-bonus result when the cycle already meets target",async()=>{
 const result=await calculateNbdBonusByExactDbcQuote({...base,finalNbdBeforeBonusRaw:"103000002",maxBonusNbdRaw:"0"});
 assertEquals(result.ok,true);
 assertEquals(result.status,"NO_BONUS_REQUIRED");
 assertEquals(result.requiredBonusNbdRaw,"0");
});
