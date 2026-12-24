import "jsr:@supabase/functions-js/edge-runtime.d.ts";
const URL=Deno.env.get("SUPABASE_URL")!;
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H={"Content-Type":"application/json","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS","Cache-Control":"no-store"};
async function call(path:string,method="GET",body?:unknown){
 const r=await fetch(URL+"/functions/v1/"+path,{method,headers:{apikey:KEY,Authorization:"Bearer "+KEY,"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(55000)});
 const data=await r.json().catch(()=>null);return {http_status:r.status,http_ok:r.ok,data};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:H});
 if(req.method!=="GET")return new Response(JSON.stringify({ok:false,error:"GET required",read_only:true,trading_enabled:false}),{status:405,headers:H});
 try{
  const feed=await call("nbd-arbitrage-market-feed","POST",{});
  const root=feed.data?.result??{};
  const j=root.jupiter??{};
  const tests=Array.isArray(j.trade_size_tests)?j.trade_size_tests:[];
  const cycles=tests.map((t:any)=>({
   starting_asset:"USDC",ending_asset:"USDC",chain:"solana",
   starting_amount_usdc:t.size_usdc??null,
   buy_fee_percent:2,sell_fee_percent:2,
   usdc_after_buy_fee:t.usdc_used_for_buy_after_solana_fee??null,
   nbd_received:t.exact_nbd_amount_sold??null,
   usdc_sell_quote_before_sell_fee:t.round_trip_usdc_out_before_solana_sell_fee??null,
   usdc_after_both_user_fees:t.net_round_trip_usdc_out_after_transaction_fees??null,
   quote_only_net_return_percent:t.round_trip_return_pct_after_transaction_fees??null,
   buy_quote_ok:t.buy_usdc_to_nbd?.ok===true,
   sell_quote_ok:t.sell_exact_buy_output_nbd_to_usdc?.ok===true,
   buy_unsigned_order_simulation:t.buy_usdc_to_nbd?.read_only_simulation??null,
   sell_unsigned_order_simulation:t.sell_exact_buy_output_nbd_to_usdc?.read_only_simulation??null,
   both_wallet_orders_constructed:t.both_wallet_orders_constructed===true,
   both_unsigned_simulations_passed:t.both_unsigned_simulations_passed===true,
   qualifies_2_percent:false,
   reason:"Quote-only result. Additional protected-minOut/stateful round-trip verification and gas valuation are required before qualification."
  }));
  const response={
   ok:feed.http_ok&&feed.data?.ok===true,
   evaluator:"nbd_solana_usdc_cycle_evaluator",version:1,
   cycle_id:"solana_usdc_nbd_usdc",
   route:"USDC -> NBD -> USDC",
   starting_asset:"USDC",ending_asset:"USDC",chain:"solana",
   target_minimum_net_return_percent:2,preferred_net_return_percent:{minimum:3,maximum:5},
   fee_model:{user_buy_fee_percent:2,user_sell_fee_percent:2,venue_fee_included_in_quotes:true,network_gas_usd_included:false},
   route_status:root.status??feed.data?.error??null,
   pool_address:root.pool_address??null,
   pool_identity_verified:root.pool_identity_verified??false,
   liquidity_usd:root.liquidity_usd??null,
   wallet_specific_quotes_verified:j.two_way_quote_verified===true,
   quote_tests:cycles,
   depth_test_status:j.trade_size_test_status??null,
   evaluation_status:"DIAGNOSTIC_ONLY_NOT_QUALIFIED",
   qualifying_opportunity:false,
   blockers:[
    ...(!feed.http_ok||feed.data?.ok!==true?["Solana market feed did not return successfully."]:[]),
    ...(root.pool_identity_verified!==true?["Solana NBD/USDC pool identity is not verified."]:[]),
    ...(j.two_way_quote_verified!==true?["Wallet-bound two-way buy/sell quotes are not both verified."]:[]),
    ...(!tests.length?["No matched cycle-size quote tests were returned."]:[]),
    "The feed's quotes and unsigned simulations are not a sequential stateful round-trip simulation.",
    "Gas cost is not converted into USDC and deducted from net return.",
    "A protected minimum-output transaction pair has not been validated as a sequential cycle.",
    "Market liquidity and 24-hour volume have not met the market registry verification requirements."
   ],
   safety:{read_only:true,trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,approvals_enabled:false},
   checked_at:new Date().toISOString()
  };
  return new Response(JSON.stringify(response),{headers:H});
 }catch(e){return new Response(JSON.stringify({ok:false,evaluator:"nbd_solana_usdc_cycle_evaluator",version:1,read_only:true,trading_enabled:false,qualifying_opportunity:false,error:e instanceof Error?e.message:"Unknown error"}),{headers:H});}
});