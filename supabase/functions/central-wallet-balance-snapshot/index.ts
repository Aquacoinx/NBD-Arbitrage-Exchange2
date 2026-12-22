import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN = Deno.env.get("NBD_ADMIN_PASSWORD");
const RH_RPC = "https://rpc.mainnet.chain.robinhood.com";
const SOL_RPC = "https://api.mainnet-beta.solana.com";
const RH_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const H = {"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"GET,POST,OPTIONS"};

async function rpc(url:string, method:string, params:unknown[]) {
  const r = await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),signal:AbortSignal.timeout(20000)});
  const j:any = await r.json();
  if(!r.ok || j.error) throw new Error(j.error?.message ?? method+" RPC failed");
  return j.result;
}
async function rest(path:string, method="GET", body?:unknown) {
  const u = new URL("/rest/v1/"+path,SUPABASE_URL);
  const h:Record<string,string> = {apikey:KEY,authorization:"Bearer "+KEY,"accept-profile":"arbitrage"};
  if(body!==undefined){h["content-type"]="application/json";h["content-profile"]="arbitrage";h.prefer="resolution=merge-duplicates,return=representation";}
  const r=await fetch(u,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  const t=await r.text();
  if(!r.ok) throw new Error("Database request failed: "+t.slice(0,400));
  return t?JSON.parse(t):null;
}
function hexBigInt(v:string){return BigInt(v||"0x0");}
function decimal(raw:bigint, decimals:number):string {
  const base=10n**BigInt(decimals), whole=raw/base, frac=(raw%base).toString().padStart(decimals,"0").replace(/0+$/,"");
  return frac ? whole.toString()+"."+frac : whole.toString();
}
async function rhToken(address:string,symbol:string,blockTag:string) {
  const [d,b] = await Promise.all([
    rpc(RH_RPC,"eth_call",[{to:address,data:"0x313ce567"},blockTag]),
    rpc(RH_RPC,"eth_call",[{to:address,data:"0x70a08231"+RH_WALLET.slice(2).toLowerCase().padStart(64,"0")},blockTag])
  ]);
  const decimals=Number(hexBigInt(String(d)));
  if(!Number.isInteger(decimals)||decimals<0||decimals>36) throw new Error("Invalid decimals for "+address);
  const raw=hexBigInt(String(b));
  return {chain:"robinhood",token_address:address,token_symbol:symbol,available_amount:decimal(raw,decimals),token_decimals:decimals,raw_balance:raw.toString(),wallet_address:RH_WALLET};
}
Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS") return new Response("ok",{headers:H});
  if(req.method!=="POST"&&req.method!=="GET") return new Response(JSON.stringify({ok:false,error:"GET or POST required"}),{status:405,headers:H});
  if(!ADMIN||req.headers.get("x-admin-password")!==ADMIN) return new Response(JSON.stringify({ok:false,error:"Admin authentication failed or NBD_ADMIN_PASSWORD is not configured"}),{status:401,headers:H});
  try {
    if(req.method==="GET") {
      const rows=await rest("inventory?select=chain,token_symbol,token_address,available_amount,reserved_amount,token_decimals,verification_status,observed_at,valuation_status,value_usd&order=chain,token_symbol");
      return new Response(JSON.stringify({ok:true,inventory:rows,mode:"read_only_snapshot_view",trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false}),{headers:H});
    }
    const requestBody:any = await req.json().catch(()=>({}));
    const [chainId,finalizedBlock,solBalance,solTokens,sol2022Tokens,trackedInventory,trackedDeposits,creatorFees,creatorReserve] = await Promise.all([
      rpc(RH_RPC,"eth_chainId",[]),
      rpc(RH_RPC,"eth_getBlockByNumber",["finalized",false]),
      rpc(SOL_RPC,"getBalance",[SOL_WALLET,{commitment:"finalized"}]),
      rpc(SOL_RPC,"getTokenAccountsByOwner",[SOL_WALLET,{programId:"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"},{encoding:"jsonParsed",commitment:"finalized"}]),
      rpc(SOL_RPC,"getTokenAccountsByOwner",[SOL_WALLET,{programId:"TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"},{encoding:"jsonParsed",commitment:"finalized"}]),
      rest("inventory?select=chain,token_address,token_symbol,reserved_amount,token_decimals"),
      rest("central_wallet_funding_deposits?select=chain,token_address,token_symbol"),
      rest("creator_fee_revenue_ledger?select=id,deposit_status,deposit_amount_verified_raw,deposit_amount_verified_at,deposit_valuation_status,deposit_valuation_snapshot,deposit_value_verified_at,treasury_allocation_status,treasury_allocation_snapshot,central_wallet_deposit_tx_hash,deposit_verified_at,deposit_verification_source"),
      rest("creator_payout_reserve_ledger?select=source_type,source_id,direction,amount_usd,status")
    ]);
    if(BigInt(String(chainId))!==4663n) throw new Error("Robinhood RPC chain ID mismatch");
    if(!finalizedBlock?.number) throw new Error("Robinhood finalized block unavailable");
    if(solBalance?.context?.slot==null||solTokens?.context?.slot==null||sol2022Tokens?.context?.slot==null) throw new Error("Solana finalized context slot missing");
    if(!finalizedBlock?.number) throw new Error("Robinhood finalized block unavailable");
    const rhBlockTag=String(finalizedBlock.number);
    const observedAt=new Date().toISOString();
    const rows:any[]=[];
    const solRaw=BigInt(String(solBalance.value));
    rows.push({chain:"solana",token_address:"native",token_symbol:"SOL",available_amount:decimal(solRaw,9),token_decimals:9,wallet_address:SOL_WALLET,verification_status:"verified",observed_at:observedAt,block_number:String(solBalance.context.slot),balance_source:"solana_finalized_rpc",valuation_status:"pending",value_usd:0,valuation_source:null,valuation_quote_snapshot:null,valuation_verified_at:null,valuation_expires_at:null});
    const tokenAccounts=[...(solTokens?.value??[]).map((a:any)=>({...a,__slot:solTokens.context?.slot})),...(sol2022Tokens?.value??[]).map((a:any)=>({...a,__slot:sol2022Tokens.context?.slot}))];
    const solMap=new Map<string,{raw:bigint,decimals:number,slot:number}>();
    const solSymbols=new Map<string,string>();
    for(const x of (trackedInventory??[])) if(x.chain==="solana"&&x.token_address&&x.token_address!=="native"){solMap.set(x.token_address,{raw:0n,decimals:Number(x.token_decimals??0),slot:Math.min(Number(solTokens.context.slot),Number(sol2022Tokens.context.slot))});solSymbols.set(x.token_address,String(x.token_symbol??"SPL"));}
    for(const a of tokenAccounts){
      const info=a.account?.data?.parsed?.info;
      if(!info?.mint||!info?.tokenAmount) continue;
      const raw=BigInt(String(info.tokenAmount.amount));
      if(raw<=0n) continue;
      const old=solMap.get(info.mint);
      solMap.set(info.mint,{raw:(old?.raw??0n)+raw,decimals:Number(info.tokenAmount.decimals),slot:Number(a.__slot??old?.slot??Math.min(Number(solTokens.context.slot),Number(sol2022Tokens.context.slot)))});
    }
    for(const [mint,v] of solMap){
      rows.push({chain:"solana",token_address:mint,token_symbol:mint=== "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx"?"NBD":(solSymbols.get(mint)??"SPL"),available_amount:decimal(v.raw,v.decimals),token_decimals:v.decimals,wallet_address:SOL_WALLET,verification_status:"verified",observed_at:observedAt,block_number:String(v.slot),balance_source:"solana_finalized_rpc",valuation_status:"pending",value_usd:0,valuation_source:null,valuation_quote_snapshot:null,valuation_verified_at:null,valuation_expires_at:null});
    }
    rows.push({chain:"robinhood",token_address:"native",token_symbol:"ETH",available_amount:decimal(hexBigInt(String(await rpc(RH_RPC,"eth_getBalance",[RH_WALLET,rhBlockTag]))),18),token_decimals:18,wallet_address:RH_WALLET,verification_status:"verified",observed_at:observedAt,block_number:BigInt(rhBlockTag).toString(),balance_source:"robinhood_finalized_rpc",valuation_status:"pending",value_usd:0,valuation_source:null,valuation_quote_snapshot:null,valuation_verified_at:null,valuation_expires_at:null});
    const tracked=new Map<string,string>();
    for(const x of [...(trackedInventory??[]),...(trackedDeposits??[])]) if(x.chain==="robinhood"&&x.token_address&&x.token_address!=="native"&&/^0x[0-9a-fA-F]{40}$/.test(x.token_address)) tracked.set(x.token_address.toLowerCase(),String(x.token_symbol??"ERC20"));
    tracked.set(NBB.toLowerCase(),"NBB"); tracked.set(USDG.toLowerCase(),"USDG");
    const rhResults=await Promise.all([...tracked.entries()].map(async ([address,symbol])=>await rhToken(address,symbol,rhBlockTag)));
    for(const x of rhResults) rows.push({...x,verification_status:"verified",observed_at:observedAt,block_number:BigInt(rhBlockTag).toString(),balance_source:"robinhood_finalized_rpc",valuation_status:"pending",value_usd:0,valuation_source:null,valuation_quote_snapshot:null,valuation_verified_at:null,valuation_expires_at:null});
    const existing=new Map((trackedInventory??[]).map((x:any)=>[x.chain+":"+String(x.token_address).toLowerCase(),Number(x.reserved_amount??0)]));
    const blocked=rows.filter(x=>Number(x.available_amount)<(existing.get(x.chain+":"+x.token_address.toLowerCase())??0));
    if(blocked.length) throw new Error("Snapshot halted: live wallet balance is below an existing reservation for "+blocked.map(x=>x.chain+":"+x.token_symbol).join(", "));
    const normalizedRows=rows.map((x:any)=>{const key=x.chain+":"+String(x.token_address).toLowerCase();return {chain:x.chain,token_symbol:x.token_symbol,token_address:x.token_address,available_amount:x.available_amount,reserved_amount:existing.get(key)??0,wallet_address:x.wallet_address,verification_status:x.verification_status,observed_at:x.observed_at,block_number:x.block_number,token_decimals:x.token_decimals,balance_source:x.balance_source,valuation_status:x.valuation_status,value_usd:x.value_usd,valuation_source:x.valuation_source,valuation_quote_snapshot:x.valuation_quote_snapshot,valuation_verified_at:x.valuation_verified_at,valuation_expires_at:x.valuation_expires_at};});
    const saved=await rest("inventory?on_conflict=chain,token_address","POST",normalizedRows);
    const ledger=await rest("rpc/initialize_inventory_ledger_from_finalized_inventory","POST",{});
    let payoutReadiness:any=null;
    const roundTripId=String(requestBody?.round_trip_id??"");
    if(roundTripId){
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roundTripId)) throw new Error("Invalid round_trip_id for payout readiness");
      const tripRows=await rest("nbd_nbb_round_trips?id=eq."+encodeURIComponent(roundTripId)+"&select=id,queue_id,participant_user_id,status,return_nbd_amount,participant_payout_nbd_amount,participant_payout_usdc,net_return_bps,net_pnl_verified,initial_valuation_verified,final_valuation_verified,settlement_evidence_verified,verified_costs_complete,payout_status");
      const trip=Array.isArray(tripRows)?tripRows[0]:null;
      if(!trip) throw new Error("NBD-NBB round trip not found");
      const eligible=trip.status==="valued"&&trip.net_pnl_verified===true&&trip.initial_valuation_verified===true&&trip.final_valuation_verified===true&&trip.settlement_evidence_verified===true&&trip.verified_costs_complete===true&&Number(trip.net_return_bps)>=200&&Number(trip.net_return_bps)<=500;
      const amount=Number(trip.participant_payout_nbd_amount??0);
      const payoutUsd=Number(trip.participant_payout_usdc??0);
      const fullyVerifiedFees=(creatorFees??[]).filter((f:any)=>f.deposit_status==="verified"&&!!f.deposit_amount_verified_raw&&!!f.deposit_amount_verified_at&&f.deposit_valuation_status==="verified"&&!!f.deposit_value_verified_at&&!!f.central_wallet_deposit_tx_hash&&!!f.deposit_verified_at&&f.deposit_verification_source==="independent_chain_receipt_verifier"&&f.deposit_valuation_snapshot?.independent_sources_passed===true&&f.deposit_valuation_snapshot?.time_alignment_passed===true&&String(f.deposit_valuation_snapshot?.input_amount_raw??"")===String(f.deposit_amount_verified_raw));
      const allocatedFees=fullyVerifiedFees.filter((f:any)=>f.treasury_allocation_status==="posted");
      const postedReserve=(creatorReserve??[]).filter((x:any)=>x.status==="posted");
      const sumUsd=(xs:any[])=>xs.reduce((n:number,x:any)=>n+Number(x.amount_usd??0),0);
      const reserveMismatches=allocatedFees.filter((f:any)=>!Number.isFinite(Number(f.treasury_allocation_snapshot?.working_capital_posted_usd))||Math.abs(sumUsd(postedReserve.filter((x:any)=>x.source_type==="creator_fee_allocation"&&x.direction==="credit"&&String(x.source_id)===String(f.id)))-Number(f.treasury_allocation_snapshot.working_capital_posted_usd))>0.00000001);
      const validFeeIds=new Set(allocatedFees.filter((f:any)=>!reserveMismatches.includes(f)).map((f:any)=>String(f.id)));
      const feeCredits=sumUsd(postedReserve.filter((x:any)=>x.source_type==="creator_fee_allocation"&&x.direction==="credit"&&validFeeIds.has(String(x.source_id))));
      const payoutDebits=sumUsd(postedReserve.filter((x:any)=>x.source_type==="payout"&&x.direction==="debit"));
      const creatorFeeReserveAvailable=Math.max(0,feeCredits-payoutDebits);
      const creatorFeeReserveSufficient=fullyVerifiedFees.length>0&&allocatedFees.length===fullyVerifiedFees.length&&reserveMismatches.length===0&&Number.isFinite(payoutUsd)&&payoutUsd>0&&creatorFeeReserveAvailable>=payoutUsd;
      const queueRows=await rest("trade_queue?id=eq."+encodeURIComponent(String(trip.queue_id))+"&select=id,user_id,wallet_id");
      const queue=Array.isArray(queueRows)?queueRows[0]:null;
      let destination:any=null;
      if(queue?.wallet_id){
        const walletRows=await rest("wallets?id=eq."+encodeURIComponent(String(queue.wallet_id))+"&user_id=eq."+encodeURIComponent(String(trip.participant_user_id))+"&select=id,user_id,chain,wallet_address");
        destination=Array.isArray(walletRows)?walletRows[0]??null:null;
      }
      const nbdRow=rows.find((x:any)=>x.chain==="solana"&&x.token_address===NBD);
      const liveNbd=Number(nbdRow?.available_amount??0);
      const reservedNbd=Number(existing.get("solana:"+NBD.toLowerCase())??0);
      const availableNbd=Math.max(0,liveNbd-reservedNbd);
      const destinationValid=!!queue&&queue.user_id===trip.participant_user_id&&destination?.chain==="solana"&&/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(destination.wallet_address??""));
      const fundsSufficient=eligible&&destinationValid&&Number.isFinite(amount)&&amount>0&&Number.isFinite(availableNbd)&&availableNbd>=amount&&creatorFeeReserveSufficient;
      const payoutStatus=fundsSufficient?"wallet_funds_verified":eligible?"blocked":"not_eligible";
      const snapshot={asset:"NBD",chain:"solana",token_address:NBD,central_wallet_address:SOL_WALLET,live_balance_nbd:liveNbd,reserved_balance_nbd:reservedNbd,available_balance_nbd:availableNbd,participant_payout_nbd:amount,participant_payout_usdc:payoutUsd,creator_fee_working_capital_reserve_available_usd:creatorFeeReserveAvailable,creator_fee_reserve_sufficient:creatorFeeReserveSufficient,verified_creator_fee_deposit_count:fullyVerifiedFees.length,treasury_allocated_fee_count:allocatedFees.length,treasury_reserve_mismatch_count:reserveMismatches.length,destination_wallet:destination?.wallet_address??null,observed_at:observedAt,solana_finalized_slot:String(solTokens.context.slot),balance_source:"solana_finalized_rpc_plus_verified_creator_fee_ledger"};
      const update=await rest("nbd_nbb_round_trips?id=eq."+encodeURIComponent(roundTripId),"PATCH",{central_wallet_available_nbd:availableNbd,central_wallet_snapshot:snapshot,central_wallet_verified_at:observedAt,participant_payout_destination:destination?.wallet_address??null,payout_status:payoutStatus});
      if(!Array.isArray(update)||update.length!==1) throw new Error("Failed to persist central-wallet payout readiness snapshot");
      const event=await rest("nbd_nbb_round_trip_events","POST",{round_trip_id:roundTripId,event_type:"central_wallet_balance_verified",evidence:{eligible,participant_payout_nbd:amount,participant_payout_usdc:payoutUsd,available_balance_nbd:availableNbd,reserved_balance_nbd:reservedNbd,creator_fee_working_capital_reserve_available_usd:creatorFeeReserveAvailable,creator_fee_reserve_sufficient:creatorFeeReserveSufficient,destination_wallet:destination?.wallet_address??null,payout_status:payoutStatus,snapshot}});
      payoutReadiness={round_trip_id:roundTripId,eligible,payout_status:payoutStatus,asset:"NBD",participant_payout_nbd:amount,participant_payout_usdc:payoutUsd,central_wallet_available_nbd:availableNbd,creator_fee_working_capital_reserve_available_usd:creatorFeeReserveAvailable,creator_fee_reserve_sufficient:creatorFeeReserveSufficient,reserved_nbd:reservedNbd,destination_wallet:destination?.wallet_address??null,event_persisted:Array.isArray(event)||event!==null};
    }
    return new Response(JSON.stringify({ok:true,observed_at:observedAt,assets_observed:rows.length,solana_token_accounts:solMap.size,robinhood_erc20_assets:rhResults.length,inventory_rows_written:Array.isArray(saved)?saved.length:null,ledger_initialization:ledger,valuation_status:"pending_for_all_assets",payout_readiness:payoutReadiness,next_step:"Independent USDC valuation and two-sided settlement evidence are required before payout eligibility.",trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,payout_enabled:false,funds_moved:false}),{headers:H});
  } catch(e) {
    return new Response(JSON.stringify({ok:false,error:e instanceof Error?e.message:String(e),trading_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false}),{status:400,headers:H});
  }
});