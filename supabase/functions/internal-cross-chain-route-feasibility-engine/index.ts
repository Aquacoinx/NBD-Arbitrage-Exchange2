import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const BASE=(Deno.env.get("SUPABASE_URL")??"").replace(/\/$/,"");
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const ADMIN=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type,x-admin-password","access-control-allow-methods":"GET,OPTIONS"};
const reply=(v:unknown,s=200)=>new Response(JSON.stringify(v),{status:s,headers:H});
async function call(slug:string,path=""){
 const r=await fetch(BASE+"/functions/v1/"+slug+path,{method:"GET",headers:{apikey:KEY,authorization:"Bearer "+KEY,accept:"application/json"},signal:AbortSignal.timeout(65000)});
 const body=await r.json().catch(()=>null);
 return {http_status:r.status,http_ok:r.ok,body};
}
const num=(v:unknown)=>{const n=Number(v);return Number.isFinite(n)?n:null};
const positive=(v:unknown)=>{const n=num(v);return n!==null&&n>0};
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return reply({ok:false,error:"GET_ONLY",read_only:true},405);
 if(!(req.headers.get("authorization")??"").startsWith("Bearer "))return reply({ok:false,error:"AUTH_REQUIRED"},401);
 if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED"},401);
 if(!BASE||!KEY)return reply({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE"},503);
 try{
  const [inventory,pons]=await Promise.all([
   call("nbd-independent-inventory-evaluator"),
   call("pons-v3-usdg-nbb-route-quote","?usdg_amount=1&nbb_amount=1")
  ]);
  const inv=inventory.body??{},rh=pons.body??{};
  const balances=inv.balances??{},liquidations=inv.liquidation_quotes??{},prices=inv.market_prices??{};
  const solNbd=positive(balances.solana_NBD),solUsdc=positive(balances.solana_USDC);
  const rhNbb=positive(balances.robinhood_NBB),rhUsdg=positive(balances.robinhood_USDG);
  const solNbdSell=liquidations.solana_NBD_to_USDC??{};
  const rhNbbSell=liquidations.robinhood_NBB_to_USDG??{};
  const solPrice=prices.solana_nbd??{},nbbPrice=prices.nbb??{},usdgPrice=prices.usdg??{};
  const pool1=rh.pools?.USDG_WETH??{},pool2=rh.pools?.WETH_NBB??{};
  const solanaLocalRoute=solNbdSell.ok===true&&solNbdSell.simulation?.ok===true;
  const robinhoodLocalRoute=rh.ok===true&&rh.quotes?.usdg_to_nbb?.ok===true&&rh.quotes?.nbb_to_usdg?.ok===true;
  const solInventoryReady=solNbd&&solUsdc&&solanaLocalRoute;
  const rhInventoryReady=rhNbb&&rhUsdg&&robinhoodLocalRoute&&rhNbbSell.ok===true&&rhNbbSell.reserve_covers_quote===true;
  const bothSidesFunded=solInventoryReady&&rhInventoryReady;
  const parityVerified=false;
  const freshSolPrice=solPrice.ok===true&&positive(solPrice.usd);
  const freshNbbPrice=nbbPrice.ok===true&&positive(nbbPrice.usd)&&nbbPrice.confidence==="high"&&nbbPrice.thin_liquidity===false;
  const freshUsdgPrice=usdgPrice.ok===true&&positive(usdgPrice.usd)&&usdgPrice.confidence==="high"&&usdgPrice.thin_liquidity===false;
  const priceBridgeReady=freshSolPrice&&freshNbbPrice&&freshUsdgPrice;
  const checks={
   inventory_evaluator_reachable:inventory.http_ok&&inv.ok===true,
   solana_NBD_inventory_present:solNbd,
   solana_USDC_inventory_present:solUsdc,
   robinhood_NBB_inventory_present:rhNbb,
   robinhood_USDG_inventory_present:rhUsdg,
   solana_local_liquidation_quote_and_simulation:solanaLocalRoute,
   robinhood_two_hop_USDG_WETH_NBB_quotes:robinhoodLocalRoute,
   robinhood_USDG_WETH_pool_exists:pool1.exists===true&&pool1.has_code===true,
   robinhood_WETH_NBB_pool_exists:pool2.exists===true&&pool2.has_code===true,
   robinhood_real_USDG_reserve_covers_NBB_sell:rhNbbSell.reserve_covers_quote===true,
   independent_fresh_asset_prices:priceBridgeReady,
   economic_parity_between_NBD_and_NBB:parityVerified,
   inventory_backing_on_both_chains:bothSidesFunded,
   atomic_cross_chain_settlement_mechanism:false,
   inventory_rebalancing_and_loss_recovery_policy:false,
   legally_reviewed_custody_and_counterparty_model:false
  };
  const failed=Object.entries(checks).filter(([,v])=>v!==true).map(([k])=>k);
  const canProgressToDesign=checks.inventory_evaluator_reachable===true;
  return reply({
   ok:true,engine:"internal-cross-chain-route-feasibility-engine",version:1,read_only:true,
   strategy:"PREFUNDED_TWO_SIDED_INVENTORY_EXCHANGE",
   strategy_explanation:"The platform would hold separately funded inventory on Solana and Robinhood Chain. It would execute local swaps on each chain and settle customer obligations from destination-side inventory. This is a custodial inventory/settlement model, not a trustless bridge and not an atomic cross-chain transfer.",
   chain_routes:{
    solana:"USDC <-> NBD via Jupiter/Meteora quote sources",
    robinhood:"USDG <-> WETH <-> NBB via Robinhood Chain DEX pools"
   },
   inventory_snapshot:{solana_NBD:balances.solana_NBD??null,solana_USDC:balances.solana_USDC??null,robinhood_NBB:balances.robinhood_NBB??null,robinhood_USDG:balances.robinhood_USDG??null},
   local_route_evidence:{solana_NBD_to_USDC:{quote_ok:solNbdSell.ok===true,simulation_ok:solNbdSell.simulation?.ok===true,output_usdc:solNbdSell.output_usdc??null},robinhood_USDG_to_NBB:rh.quotes?.usdg_to_nbb??null,robinhood_NBB_to_USDG:rh.quotes?.nbb_to_usdg??null,robinhood_pools:{USDG_WETH:pool1,WETH_NBB:pool2}},
   price_evidence:{solana_NBD:solPrice,robinhood_NBB:nbbPrice,robinhood_USDG:usdgPrice},
   checks,failed_checks:failed,
   decision:failed.length===0?"ELIGIBLE_FOR_SEPARATE_ARCHITECTURE_REVIEW":"NOT_FEASIBLE_OR_NOT_PROVEN",
   internal_route_approved:false,customer_deposits_enabled:false,customer_payouts_enabled:false,
   bridge_replaced:false,relay_still_required_for_any_actual_cross_chain_transfer:true,
   parity_assumed:false,inventory_double_counting_allowed:false,
   next_requirements:[
    "Independently establish economic conversion rates and price freshness for NBD versus NBB; never equate token quantities.",
    "Define a double-entry inventory ledger with per-chain reserved, available, pending and paid-out balances.",
    "Implement atomic reservation/idempotency and compensation logic for one-sided failures.",
    "Prove destination payout finality before acknowledging settlement; reconcile both chain transactions.",
    "Define inventory replenishment/rebalancing route and quantify bridge or market execution costs.",
    "Complete custody, counterparty, operational and legal review before accepting customer funds."
   ],
   safety:{database_write:false,transaction_building:false,approvals:false,signing:false,broadcasting:false,swaps:false,transfers:false,funds_moved:false,frontend_changed:false},
   evidence:{inventory_http_status:inventory.http_status,robinhood_quote_http_status:pons.http_status},
   checked_at:new Date().toISOString()
  });
 }catch(e){return reply({ok:false,engine:"internal-cross-chain-route-feasibility-engine",version:1,error:e instanceof Error?e.message:String(e),read_only:true,funds_moved:false},502);}
});