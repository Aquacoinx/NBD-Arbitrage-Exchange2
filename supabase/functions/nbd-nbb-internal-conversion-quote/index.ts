import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure } from "../_shared/admin-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const MAX_AGE_SECONDS = 60;
const MIN_LIQUIDITY_USD = 1000;
const MIN_VOLUME_24H_USD = 100;
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

async function dbGet(path: string, schema: string) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      Accept: "application/json",
      "Accept-Profile": schema,
    },
    signal: AbortSignal.timeout(12000),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error("Database read failed (" + r.status + "): " + JSON.stringify(body));
  return body;
}
function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function assessPrices(rows: any[], symbol: string) {
  const now = Date.now();
  const fresh = rows.filter((r) => {
    const evidence = r.verification_evidence ?? {};
    const age = (now - Date.parse(r.observed_at)) / 1000;
    return r.status === "received"
      && r.verification_method === "provider_reference_quote_collector"
      && num(r.price_usd) > 0
      && age >= 0 && age <= MAX_AGE_SECONDS
      && Date.parse(r.expires_at) > now
      && num(r.liquidity_usd) >= MIN_LIQUIDITY_USD
      && num(evidence.volume_24h_usd) >= MIN_VOLUME_24H_USD
      && evidence.source_independent === true
      && evidence.eligible_for_cross_check === true;
  });
  const providers = [...new Set(fresh.map((r) => String(r.verification_evidence?.provider ?? r.source)))];
  const prices = fresh.map((r) => num(r.price_usd)).filter((v) => v > 0);
  const median = prices.length ? [...prices].sort((a,b)=>a-b)[Math.floor(prices.length/2)] : null;
  const spreadPct = prices.length > 1 && median ? ((Math.max(...prices)-Math.min(...prices))/median)*100 : null;
  return {
    symbol,
    valid: providers.length >= 2 && prices.length >= 2 && (spreadPct ?? 999) <= 5,
    provider_count: providers.length,
    providers,
    reference_price_usd: median,
    spread_percent: spreadPct,
    accepted_observations: fresh.length,
    latest_observation_at: rows[0]?.observed_at ?? null,
    rejected_observations: rows.slice(0,5).map((r) => ({
      provider: r.verification_evidence?.provider ?? r.source,
      observed_at: r.observed_at,
      liquidity_usd: num(r.liquidity_usd),
      volume_24h_usd: num(r.verification_evidence?.volume_24h_usd),
      source_independent: r.verification_evidence?.source_independent ?? false,
      eligible_for_cross_check: r.verification_evidence?.eligible_for_cross_check ?? false,
      quality: r.verification_evidence?.quality_classification ?? null,
    })),
  };
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "GET" && req.method !== "POST") {
    return new Response(JSON.stringify({ok:false,error:"GET or POST required"}),{status:405,headers});
  }
  const authFailure = await adminAuthFailure(req);
  if (authFailure) return authFailure;
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return new Response(JSON.stringify({ok:false,error:"Supabase service configuration missing",read_only:true}),{status:500,headers});
  }
  try {
    let input: any = {};
    if (req.method === "POST") input = await req.json();
    else {
      const u = new URL(req.url);
      input = { direction:u.searchParams.get("direction"), amount:u.searchParams.get("amount") };
    }
    const direction = String(input.direction ?? "NBD_TO_NBB").toUpperCase();
    if (!["NBD_TO_NBB","NBB_TO_NBD"].includes(direction)) {
      return new Response(JSON.stringify({ok:false,error:"direction must be NBD_TO_NBB or NBB_TO_NBD",read_only:true}),{status:400,headers});
    }
    const amount = num(input.amount);
    if (!(amount > 0) || amount > 1e15) {
      return new Response(JSON.stringify({ok:false,error:"amount must be a positive token quantity",read_only:true}),{status:400,headers});
    }
    const [inventoryRows, nbdRows, nbbRows] = await Promise.all([
      dbGet("inventory?select=chain,token_symbol,token_address,available_amount,reserved_amount,verification_status,observed_at,wallet_address,token_decimals&token_symbol=in.(NBD,NBB)", "arbitrage"),
      dbGet("route_token_usd_valuations?select=token_symbol,token_address,price_usd,source,observed_at,expires_at,verification_method,status,liquidity_usd,verification_evidence&token_symbol=eq.NBD&order=observed_at.desc&limit=20", "arbitrage"),
      dbGet("route_token_usd_valuations?select=token_symbol,token_address,price_usd,source,observed_at,expires_at,verification_method,status,liquidity_usd,verification_evidence&token_symbol=eq.NBB&order=observed_at.desc&limit=20", "arbitrage"),
    ]);
    const nbdInv = (inventoryRows ?? []).find((r:any)=>r.token_address===NBD && r.chain==="solana");
    const nbbInv = (inventoryRows ?? []).find((r:any)=>String(r.token_address).toLowerCase()===NBB && r.chain==="robinhood");
    const inventory = (r:any, symbol:string) => {
      const age = r?.observed_at ? (Date.now()-Date.parse(r.observed_at))/1000 : null;
      const fresh = !!r && r.verification_status==="verified" && age !== null && age>=0 && age<=MAX_AGE_SECONDS;
      return {symbol,exists:!!r,available:num(r?.available_amount),reserved:num(r?.reserved_amount),
        free:Math.max(0,num(r?.available_amount)-num(r?.reserved_amount)),
        verified:fresh,wallet:r?.wallet_address??null,observed_at:r?.observed_at??null,age_seconds:age};
    };
    const nbdStock=inventory(nbdInv,"NBD");
    const nbbStock=inventory(nbbInv,"NBB");
    const nbdPrice=assessPrices(nbdRows??[],"NBD");
    const nbbPrice=assessPrices(nbbRows??[],"NBB");
    const blockers:string[]=[];
    if(!nbdStock.verified) blockers.push("NBD platform inventory snapshot is missing, unverified, or stale");
    if(!nbbStock.verified) blockers.push("NBB platform inventory snapshot is missing, unverified, or stale");
    if(!nbdPrice.valid) blockers.push("NBD price lacks two fresh independent eligible sources with sufficient liquidity and volume");
    if(!nbbPrice.valid) blockers.push("NBB price lacks two fresh independent eligible sources with sufficient liquidity and volume");
    const inputSymbol=direction==="NBD_TO_NBB"?"NBD":"NBB";
    const outputSymbol=direction==="NBD_TO_NBB"?"NBB":"NBD";
    const sourcePrice=inputSymbol==="NBD"?nbdPrice.reference_price_usd:nbbPrice.reference_price_usd;
    const targetPrice=outputSymbol==="NBD"?nbdPrice.reference_price_usd:nbbPrice.reference_price_usd;
    const sourceStock=inputSymbol==="NBD"?nbdStock:nbbStock;
    const targetStock=outputSymbol==="NBD"?nbdStock:nbbStock;
    const sourceInventorySufficient=sourceStock.verified && sourceStock.free>=amount;
    if(!sourceInventorySufficient) blockers.push("Insufficient verified free source platform inventory for requested input");
    const outputFeePct=outputSymbol==="NBD"?2:4;
    const feeAssumptionsVerified=false;
    blockers.push("Output fee assumptions are modelling placeholders and are not independently verified; this reference calculation is not executable.");
    let indicative:any=null;
    if(sourcePrice && targetPrice && sourcePrice>0 && targetPrice>0) {
      const grossUsd=amount*sourcePrice;
      const grossOutput=grossUsd/targetPrice;
      const fee=grossOutput*(outputFeePct/100);
      const netOutput=grossOutput-fee;
      const targetInventorySufficient=targetStock.verified && targetStock.free>=netOutput;
      indicative={input_symbol:inputSymbol,input_amount:amount,input_reference_price_usd:sourcePrice,
        input_reference_value_usd:grossUsd,output_symbol:outputSymbol,output_reference_price_usd:targetPrice,
        gross_output: grossOutput, output_fee_assumption_percent:outputFeePct,
        output_fee_assumption_verified:feeAssumptionsVerified,
        output_fee_amount:fee, net_output:netOutput,
        source_inventory_free:sourceStock.free,source_inventory_sufficient:sourceInventorySufficient,
        target_inventory_free:targetStock.free,target_inventory_sufficient:targetInventorySufficient,
        inventory_sufficient:sourceInventorySufficient&&targetInventorySufficient,
        quote_type:"indicative_reference_only_not_executable"};
      if(!targetInventorySufficient) blockers.push("Insufficient verified free target platform inventory for requested output");
    } else {
      blockers.push("Cannot calculate indicative conversion without both token reference prices");
    }
    return new Response(JSON.stringify({
      ok:true,engine:"nbd_nbb_internal_conversion_quote",version:2,
      direction,read_only:true,reference_calculation_available:!!indicative,
      quote_available:false,fee_assumptions_verified:feeAssumptionsVerified,
      execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,
      participant_deposits_used:false,ledger_write:false,inventory_reservation_created:false,
      fee_assumptions:{NBD_output_fee_percent:2,NBB_output_fee_percent:4,verified:false,
        note:"User-supplied modelling assumptions only; not independently verified token transfer taxes."},
      inventory:{NBD:nbdStock,NBB:nbbStock},
      market_references:{NBD:nbdPrice,NBB:nbbPrice},
      indicative_quote:indicative,blockers,
      policy:{minimum_liquidity_usd:MIN_LIQUIDITY_USD,minimum_volume_24h_usd:MIN_VOLUME_24H_USD,
        maximum_snapshot_age_seconds:MAX_AGE_SECONDS,maximum_cross_source_price_spread_percent:5,
        relay_used:false,execution_requires_separate_authorization:true},
      checked_at:new Date().toISOString(),
    }),{headers});
  } catch(e) {
    return new Response(JSON.stringify({ok:false,engine:"nbd_nbb_internal_conversion_quote",version:1,
      read_only:true,execution_enabled:false,signing_enabled:false,broadcasting_enabled:false,
      error:e instanceof Error?e.message:String(e),checked_at:new Date().toISOString()}),{status:200,headers});
  }
});