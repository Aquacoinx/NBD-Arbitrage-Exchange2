import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { exactDecimalEqual, routeIdentity, sameChainSettlementMatches, uniqueGasEvidence, exactFeeCardinality, hashEqual, withinBpsExact, relayFeeEvidenceMatchesWriter, dflowTransferFeeEvidence } from "./audit-core.ts";

const SUPABASE_URL=Deno.env.get("SUPABASE_URL")??"";
const SERVICE_KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const ADMIN_PASSWORD=Deno.env.get("NBD_ADMIN_PASSWORD")??"";
const PAGE_SIZE=500, MAX_PAGES=100;
const H={"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"content-type,x-admin-password","access-control-allow-methods":"GET,OPTIONS"};
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:H});

async function readAll(table:string,select="*") {
  const all:any[]=[]; let offset=0, pages=0;
  while(pages<MAX_PAGES){
    const url=new URL(`${SUPABASE_URL}/rest/v1/${table}`);
    url.searchParams.set("select",select);
    if(table!=="startup_capital_status") url.searchParams.set("order","created_at.asc");
    const r=await fetch(url,{method:"GET",headers:{apikey:SERVICE_KEY,authorization:`Bearer ${SERVICE_KEY}`,"accept-profile":"arbitrage","range-unit":"items","range":`${offset}-${offset+PAGE_SIZE-1}`},signal:AbortSignal.timeout(20000)});
    const body=await r.text(); if(!r.ok) throw new Error(`DB_READ_${table}_${r.status}:${body.slice(0,180)}`);
    const page=body?JSON.parse(body):[]; if(!Array.isArray(page)) throw new Error(`DB_READ_INVALID_ARRAY:${table}`);
    all.push(...page); pages++;
    if(page.length<PAGE_SIZE) return {rows:all,complete:true,pages};
    offset+=PAGE_SIZE;
  }
  return {rows:all,complete:false,pages};
}
const n=(v:any)=>v===null||v===undefined||v===""?null:(Number.isFinite(Number(v))?Number(v):null);
const safeJson=(v:any)=>{try{return typeof v==="string"?JSON.parse(v):v??{};}catch{return {};}};

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:H});
  if(req.method!=="GET")return reply({ok:false,error:"GET_ONLY",read_only:true},405);
  if(!ADMIN_PASSWORD||req.headers.get("x-admin-password")!==ADMIN_PASSWORD)return reply({ok:false,error:"ADMIN_AUTHENTICATION_FAILED",read_only:true},401);
  if(!SUPABASE_URL||!SERVICE_KEY)return reply({ok:false,error:"SERVER_CONFIGURATION_UNAVAILABLE",read_only:true},503);
  try{
    const names=["cycle_accounting","cycle_leg_accounting","settlement_reconciliation","cross_chain_settlement_pairs","cycle_leg_fee_evidence","cycle_leg_fee_applicability","round_trip_accounting","platform_operating_capital_reservations","startup_capital_status"];
    const loaded=await Promise.all(names.map(t=>readAll(t)));
    const data=Object.fromEntries(names.map((t,i)=>[t,loaded[i].rows])) as Record<string,any[]>;
    const coverage=Object.fromEntries(names.map((t,i)=>[t,{complete:loaded[i].complete,pages:loaded[i].pages,rows:loaded[i].rows.length}]));
    const coverageComplete=loaded.every(x=>x.complete);
    const {cycle_accounting:cycles,cycle_leg_accounting:legs,settlement_reconciliation:settlements,cross_chain_settlement_pairs:pairs,cycle_leg_fee_evidence:fees,cycle_leg_fee_applicability:applicabilityRows,round_trip_accounting:roundTrips,platform_operating_capital_reservations:reservations,startup_capital_status:capital}=data;
    const legsFor=(id:string)=>legs.filter(l=>String(l.cycle_id)===id).sort((a,b)=>Number(a.leg_number)-Number(b.leg_number));
    const feesFor=(id:string)=>fees.filter(f=>String(f.leg_id)===id);
    const relayChecks=new Map<string,any>();

    // Only GET calls to the already-existing read-only verifiers; no evidence writer is invoked.
    const crossLegs=legs.filter(l=>String(l.from_chain).toLowerCase()!==String(l.to_chain).toLowerCase());
    for(let i=0;i<crossLegs.length;i+=5){
      await Promise.all(crossLegs.slice(i,i+5).map(async l=>{
        try{const u=new URL(`${SUPABASE_URL}/functions/v1/relay-message-correlation-verifier`);u.searchParams.set("leg_id",String(l.id));const r=await fetch(u,{method:"GET",headers:{apikey:SERVICE_KEY,authorization:`Bearer ${SERVICE_KEY}`,"x-admin-password":ADMIN_PASSWORD},signal:AbortSignal.timeout(30000)});const t=await r.text();relayChecks.set(String(l.id),{http_ok:r.ok,...safeJson(t)});}catch(e){relayChecks.set(String(l.id),{http_ok:false,error:String(e)});}
      }));
    }
    // Pons v66 is intentionally never called: source inspection found database
    // persistence side effects despite its read_only response flag. Pons fee
    // semantics are accepted only from independently persisted evidence below.

    const audited=await Promise.all(cycles.map(async c=>{
      const cl=legsFor(String(c.id)), route=routeIdentity(String(c.cycle_type),cl);
      const legResults=await Promise.all(cl.map(async l=>{
        const cross=String(l.from_chain).toLowerCase()!==String(l.to_chain).toLowerCase();
        const settlementRows=settlements.filter(s=>String(s.leg_id)===String(l.id));
        const pairRows=pairs.filter(p=>String(p.leg_id)===String(l.id));
        const same= cross?null:sameChainSettlementMatches(l,settlementRows);
        const pair=pairRows.length===1?pairRows[0]:null;
        const src=safeJson(pair?.source_evidence),dst=safeJson(pair?.destination_evidence);
        const pairOk=!!pair&&String(pair.cycle_id)===String(l.cycle_id)&&String(pair.source_chain).toLowerCase()===String(l.from_chain).toLowerCase()&&String(pair.destination_chain).toLowerCase()===String(l.to_chain).toLowerCase()&&hashEqual(String(l.from_chain).toLowerCase(),pair.source_tx_hash,l.source_tx_hash??l.tx_hash)&&hashEqual(String(l.to_chain).toLowerCase(),pair.destination_tx_hash,l.destination_tx_hash)&&pair.source_confirmed===true&&pair.destination_confirmed===true&&String(pair.pair_status).toLowerCase()==="awaiting_linkage"&&pair.linkage_proven===false&&pair.counted_as_recovered_capital===false&&src.success===true&&src.confirmed===true&&dst.success===true&&dst.confirmed===true&&withinBpsExact(pair.source_actual_input,l.input_amount,50)&&withinBpsExact(pair.destination_actual_output,l.output_amount,50);
        const relay=relayChecks.get(String(l.id));
        const relayOk=!cross||(relay?.http_ok===true&&relay?.ok===true&&relay?.correlation_proven===true&&relay?.settlement_accepted===false&&relay?.counted_as_recovered_capital===false);
        const hashes=cross?[l.source_tx_hash??l.tx_hash,l.destination_tx_hash].filter(Boolean).map(String):[l.tx_hash].filter(Boolean).map(String);
        const legFees=feesFor(String(l.id));
        const expectedChainByHash:Record<string,string>={}; if(cross){if(l.source_tx_hash||l.tx_hash)expectedChainByHash[String(l.source_tx_hash??l.tx_hash).toLowerCase()]=String(l.from_chain).toLowerCase();if(l.destination_tx_hash)expectedChainByHash[String(l.destination_tx_hash).toLowerCase()]=String(l.to_chain).toLowerCase();}else if(l.tx_hash)expectedChainByHash[String(l.tx_hash).toLowerCase()]=String(l.from_chain).toLowerCase();
        const gas=uniqueGasEvidence(hashes,legFees,expectedChainByHash);
        const provider=String(l.quote_provider??"").toLowerCase();
        const providerFeeBase=cross?{ok:true,reason:"RELAY_FEE_CHECKED_SEPARATELY"}:exactFeeCardinality(legFees,l,["swap_fee","platform_fee"]);
        const providerFeeRows=legFees.filter(f=>["swap_fee","platform_fee"].includes(String(f.fee_category).toLowerCase()));
        const expectedProvider=String(l.from_asset).toUpperCase()==="USDC"||String(l.to_asset).toUpperCase()==="USDC"?"jupiter":"pons";
        const providerFeeSemanticOk=cross||providerFeeRows.every(f=>{
          const d=safeJson(f.evidence_reference),category=String(f.fee_category).toLowerCase(),method=String(f.verification_method??"").toUpperCase();
          const sourceOk=expectedProvider==="jupiter"?["solana_rpc_transaction_meta","decoded_protocol_event","independent_transfer_delta"].includes(String(f.evidence_source)):["robinhood_receipt_and_logs","decoded_protocol_event","independent_transfer_delta"].includes(String(f.evidence_source));
          const prefix=expectedProvider.toUpperCase()+"_FINALIZED_TRANSACTION_";
          const methodOk=expectedProvider==="pons"?(method.startsWith(prefix)||method.startsWith("VERIFIED_PONS_SOURCE_")):method.startsWith(prefix);
          const common=sourceOk&&methodOk&&method.includes(category.toUpperCase())&&String(d.provider??"").toLowerCase()===expectedProvider&&String(d.fee_category??"").toLowerCase()===category&&hashEqual(String(l.from_chain).toLowerCase(),d.transaction_hash,f.transaction_hash)&&String(d.fee_asset??"").toUpperCase()===String(f.fee_asset??"").toUpperCase()&&exactDecimalEqual(d.fee_amount,f.fee_amount)&&exactDecimalEqual(d.fee_value_usd,f.fee_value_usd)&&d.fee_amount_verified===true&&d.fee_asset_verified===true&&d.payer_attribution_complete===true&&d.fee_debit_reconciliation_status==="VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA"&&d.fee_debit_in_round_trip_balance_delta==="VERIFIED"&&d.fee_included_in_actual_output_delta===true&&(Number(f.fee_amount)>0||d.zero_fee_attested===true);
          if(!common) return false;
          if(expectedProvider!=="pons") return true;
          if(category==="platform_fee") return false; // Fail closed: persisted Pons platform-fee contract unavailable.
          return d.source_semantics_verified===true&&d.exact_transfer_match_count===1&&d.transfer_unique_and_unreused===true&&d.historical_assignment_history_complete===true&&d.recipient_assignment_history_verified===true&&d.settlement_reconciliation_complete===true&&["VERIFIED_PLATFORM_FEE","VERIFIED_SWAP_FEE","PLATFORM_FEE_NOT_POOL_SETTLEMENT"].includes(String(d.transfer_classification??""))&&d.fee_is_embedded_in_balance_delta===true&&/^[0-9a-f]{64}$/i.test(String(d.evidence_digest??d.semantic_attestation_digest??""));
        });
        const providerFee={ok:providerFeeBase.ok&&providerFeeSemanticOk,reason:!providerFeeBase.ok?providerFeeBase.reason:providerFeeSemanticOk?"EXACT_AND_SEMANTIC_PROVIDER_FEE_EVIDENCE_VERIFIED":(expectedProvider==="pons"&&providerFeeRows.some(f=>String(f.fee_category).toLowerCase()==="platform_fee")?"PONS_PLATFORM_FEE_PERSISTED_CONTRACT_UNAVAILABLE":"PROVIDER_FEE_SEMANTICS_OR_BALANCE_DELTA_PROOF_MISSING")};
        const relayFeeRows=legFees.filter(f=>String(f.fee_category).toLowerCase()==="relay_fee");
        const relayFeeOk=!cross||(relayFeeRows.length===1&&relayFeeEvidenceMatchesWriter(relayFeeRows[0],l));
        const dflowFee=await dflowTransferFeeEvidence(legFees,l,applicabilityRows);
        return {leg_id:l.id,leg_number:l.leg_number,route:`${l.from_chain}:${l.from_asset} -> ${l.to_chain}:${l.to_asset}`,route_identity_ok:route.checks.find(x=>String(x.leg_id)===String(l.id))?.ok===true,settlement_records:settlementRows.length,same_chain_settlement:same?{ok:same.ok,reason:same.reason}:null,cross_chain_pair_records:pairRows.length,cross_chain_pair_ok:pairOk,relay_correlation_ok:relayOk,settlement_ok:cross?pairOk&&relayOk:same?.ok===true,expected_transaction_hashes:hashes,gas_evidence:gas,provider_fee_evidence:providerFee,relay_fee_evidence_ok:relayFeeOk,relay_fee_records:relayFeeRows.length,dflow_transfer_fee_evidence:dflowFee};
      }));
      const shape=cl.length===3&&cl.every((l,i)=>Number(l.leg_number)===i+1);
      const allSettlement=shape&&route.ok&&legResults.every(x=>x.settlement_ok&&x.route_identity_ok);
      const gasOk=shape&&legResults.every(x=>x.gas_evidence.ok);
      const providerFeesOk=shape&&legResults.every((x:any,i)=>String(cl[i].from_chain).toLowerCase()!==String(cl[i].to_chain).toLowerCase()||x.provider_fee_evidence.ok);
      const relayFeesOk=shape&&legResults.every((x:any,i)=>String(cl[i].from_chain).toLowerCase()===String(cl[i].to_chain).toLowerCase()||x.relay_fee_evidence_ok);
      const settled=String(c.status).toLowerCase()==="settled"&&!!c.settled_at;
      const dflowFeesOk=shape&&legResults.every(x=>x.dflow_transfer_fee_evidence.ok);
      const complete=coverageComplete&&allSettlement&&gasOk&&providerFeesOk&&relayFeesOk&&dflowFeesOk&&settled;
      return {cycle_id:c.id,cycle_type:c.cycle_type,status:c.status,settled_at:c.settled_at,three_leg_shape_ok:shape,route_identity_ok:route.ok,route_checks:route.checks,all_settlement_evidence_exact:allSettlement,all_native_gas_evidence_unique_and_valued:gasOk,all_provider_fee_evidence_exact:providerFeesOk,all_relay_fee_evidence_verified:relayFeesOk,all_dflow_transfer_fee_evidence_reconciled:dflowFeesOk,realized_settlement_evidence_complete:complete,start:{chain:c.start_chain,asset:String(c.start_asset??"").toUpperCase(),amount:String(c.start_amount??""),value_usd:n(c.start_value_usd)},end:{chain:c.end_chain,asset:String(c.end_asset??"").toUpperCase(),amount:String(c.end_amount??""),value_usd:n(c.end_value_usd)},legs:legResults,classification:complete?"THREE_LEG_CYCLE_EVIDENCE_COMPLETE_REQUIRES_PNL_REVIEW":"NOT_PROVEN_REALIZED"};
    }));
    const byId=new Map(audited.map(c=>[String(c.cycle_id),c]));
    const auditedRT=roundTrips.map(rt=>{
      const c1:any=byId.get(String(rt.cycle_1_id)),c2:any=byId.get(String(rt.cycle_2_id));
      const usdg=!!c1&&!!c2&&c1.cycle_type==="cycle_1_usdc_to_usdg"&&c2.cycle_type==="cycle_2_usdg_to_usdc"&&c1.end.asset==="USDG"&&c2.start.asset==="USDG"&&exactDecimalEqual(c1.end.amount,c2.start.amount)&&exactDecimalEqual(rt.usdg_link_amount,c1.end.amount);
      const boundaries=!!c1&&!!c2&&c1.start.asset==="USDC"&&c2.end.asset==="USDC"&&exactDecimalEqual(rt.start_usdc_amount,c1.start.amount)&&exactDecimalEqual(rt.end_usdc_amount,c2.end.amount);
      const six=[...(c1?.legs??[]),...(c2?.legs??[])];
      const gasComplete=six.length===6&&six.every(l=>l.gas_evidence.ok);
      const gasUsd=gasComplete?six.reduce((sum,l)=>sum+Number(l.gas_evidence.totalUsd),0):null;
      const valuations=c1?.start.value_usd>0&&c2?.end.value_usd>0;
      const relayFeesIncluded=six.filter(l=>l.relay_fee_records>0).every(l=>l.relay_fee_evidence_ok);
      const dflowFeesComplete=six.length===6&&six.every(l=>l.dflow_transfer_fee_evidence?.ok===true);
      const complete=coverageComplete&&!!c1?.realized_settlement_evidence_complete&&!!c2?.realized_settlement_evidence_complete&&usdg&&boundaries&&gasComplete&&valuations&&relayFeesIncluded&&dflowFeesComplete&&String(rt.status).toLowerCase()==="settled"&&!!rt.settled_at;
      const pnl=complete?Number((c2.end.value_usd-c1.start.value_usd-gasUsd!).toFixed(10)):null;
      return {round_trip_id:rt.id,status:rt.status,cycle_1_id:rt.cycle_1_id,cycle_2_id:rt.cycle_2_id,usdg_link_exact_decimal_match:usdg,start_end_usdc_boundary_exact_decimal_match:boundaries,all_six_legs_complete:!!c1?.realized_settlement_evidence_complete&&!!c2?.realized_settlement_evidence_complete,native_gas_evidence_complete:gasComplete,native_gas_cost_usd:gasUsd,start_usdc_value_usd:c1?.start.value_usd??null,end_usdc_value_usd:c2?.end.value_usd??null,calculated_net_pnl_usd_after_native_gas:pnl,provider_and_relay_fees_subtracted_again_usd:0,dflow_transfer_fees_subtracted_again_usd:0,dflow_fee_evidence_complete:dflowFeesComplete,fees_must_be_proven_embedded_in_actual_balance_delta:true,pnl_calculation_complete:complete,realized_round_trip_evidence_complete:complete,classification:complete?"ROUND_TRIP_EVIDENCE_COMPLETE_REQUIRES_INDEPENDENT_PNL_REVIEW":"ROUND_TRIP_NOT_PROVEN_REALIZED"};
    });
    const activeReservations=reservations.filter(r=>String(r.status??"").toLowerCase()==="reserved"),cap=capital[0]??null;
    const blockers:string[]=[];
    if(!coverageComplete)blockers.push("EVIDENCE_READ_PAGINATION_INCOMPLETE");
    if(!cycles.length)blockers.push("NO_CYCLE_ACCOUNTING_RECORDS");
    if(audited.some(c=>!c.realized_settlement_evidence_complete))blockers.push("CYCLE_SETTLEMENT_ROUTE_FEE_OR_GAS_EVIDENCE_INCOMPLETE");
    if(audited.some(c=>!c.route_identity_ok))blockers.push("EXACT_CHAIN_TOKEN_ADDRESS_ASSET_OR_PROVIDER_ROUTE_MISMATCH");
    if(audited.some(c=>c.legs.some((l:any)=>!l.dflow_transfer_fee_evidence.ok)))blockers.push("DFLOW_TRANSFER_FEE_EVIDENCE_OR_BALANCE_DELTA_RECONCILIATION_INCOMPLETE");
    if(auditedRT.some(r=>!r.usdg_link_exact_decimal_match))blockers.push("USDG_HANDOFF_EXACT_DECIMAL_MISMATCH");
    if(auditedRT.some(r=>!r.start_end_usdc_boundary_exact_decimal_match))blockers.push("USDC_BOUNDARY_EXACT_DECIMAL_MISMATCH");
    if(!roundTrips.length)blockers.push("NO_ROUND_TRIP_LINK_RECORDS");
    if(auditedRT.some(r=>!r.realized_round_trip_evidence_complete))blockers.push("ROUND_TRIP_EVIDENCE_OR_VALUATION_INCOMPLETE");
    if(activeReservations.length)blockers.push("OPERATING_CAPITAL_RESERVATIONS_STILL_RESERVED");
    if(cap?.new_startup_cycle_allowed!==true)blockers.push("STARTUP_CAPITAL_POLICY_BLOCKS_NEW_CYCLE");
    return reply({ok:true,audit:"round_cycle_realized_pnl_and_settlement_audit",version:21,candidate_revision:"21.2-v20-reporting-merged",read_only:true,evidence_coverage_complete:coverageComplete,table_coverage:coverage,writer_compatibility:{same_chain_settlement:{writer:"chain-settlement-reconciliation-writer v2 / arbitrage.record_chain_settlement_evidence",compatible:true,amount_policy:"writer stores matched when both amounts are within 50 bps; audit now mirrors this exactly"},cross_chain_settlement:{writer:"cross-chain-two-sided-settlement-reconciler v1 / arbitrage.record_cross_chain_settlement_pair_evidence",compatible:true,amount_policy:"source input and destination output checked within 50 bps"},native_gas:{writer:"transaction-settlement-evidence-reader v14",compatible:true,lifecycle:"other_execution_fee pending receipt row followed by historical valuation PATCH to verified; audit accepts only the final verified row and exact writer source/method/reference shape"},relay_platform_fee:{writer:"transaction-settlement-evidence-reader v14",compatible:true,lifecycle:"authenticated Relay actual fee row followed by payer-debit reconciliation PATCH; audit accepts only final verified row"},jupiter_swap_and_platform_fee:{writer:"NO_DEPLOYED_PERSISTENCE_WRITER_IDENTIFIED",compatible:false,blocker:"Existing quote/receipt readers do not persist the required swap_fee and platform_fee rows"},pons_swap_and_platform_fee:{writer:"NO_DEPLOYED_PERSISTENCE_WRITER_IDENTIFIED",compatible:false,blocker:"No deployed Pons provider-fee persistence writer identified; independent semantic attestation is required"},dflow_transfer_fee:{writer:"NO_DEPLOYED_PERSISTENCE_WRITER_IDENTIFIED",compatible:false,blocker:"DFlow category requires the separately approved schema/category extension and independent balance-delta reconciliation"}},schema_model:"Each cycle_accounting row has exactly three cycle_leg_accounting rows (leg_number 1-3). Each round_trip_accounting row explicitly links one USDC-to-USDG Cycle 1 and one USDG-to-USDC Cycle 2, and validates the exact USDG handoff amount.",status:cycles.length>0&&audited.filter(c=>c.realized_settlement_evidence_complete).length===cycles.length&&roundTrips.length>0&&auditedRT.filter(r=>r.realized_round_trip_evidence_complete).length===roundTrips.length&&activeReservations.length===0?"ROUND_TRIP_SETTLEMENT_EVIDENCE_COMPLETE_REQUIRES_INDEPENDENT_PNL_REVIEW":"BLOCKED_INSUFFICIENT_REALIZED_ROUND_TRIP_EVIDENCE",counts:{cycles:cycles.length,legs:legs.length,settlement_records:settlements.length,cross_chain_pairs:pairs.length,cross_chain_pair_records:pairs.length,relay_message_correlation_checks:relayChecks.size,fee_evidence:fees.length,fee_evidence_records:fees.length,relay_fee_evidence_records:fees.filter((f:any)=>String(f.fee_category).toLowerCase()==="relay_fee").length,dflow_transfer_fee_evidence:fees.filter((f:any)=>String(f.fee_category).toLowerCase()==="dflow_transfer_fee").length,dflow_applicability_records:applicabilityRows.length,round_trips:roundTrips.length,active_reservations:activeReservations.length,active_reserved_capital:activeReservations.length,complete_cycles:audited.filter(c=>c.realized_settlement_evidence_complete).length,complete_three_leg_cycles:audited.filter(c=>c.realized_settlement_evidence_complete).length,complete_round_trips:auditedRT.filter(r=>r.realized_round_trip_evidence_complete).length},cycles:audited,round_trips:auditedRT,active_reservations:activeReservations.map(r=>({id:r.id,cycle_key:r.cycle_key,amount_usd:n(r.amount_usd),status:r.status})),startup_capital:cap?{verified_sellable_wallet_usd:n(cap.verified_sellable_wallet_usd),allocated_usd:n(cap.allocated_usd),returned_usd:n(cap.returned_usd),outstanding_startup_capital_usd:n(cap.outstanding_startup_capital_usd),realized_loss_usd:n(cap.realized_loss_usd),available_startup_capital_usd:n(cap.available_startup_capital_usd),new_startup_cycle_allowed:cap.new_startup_cycle_allowed,startup_allocation_bps:cap.startup_allocation_bps,protected_wallet_bps:cap.protected_wallet_bps,require_full_principal_replenishment:cap.require_full_principal_replenishment}:null,blockers,controls:{read_only:true,trading_enabled:false,approvals_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false,pnl_eligible:false,profitability_eligible:false},limitations:["No writes are performed. No evidence-writing workflow is called.","Each same-chain settlement must match exactly one record by cycle_id, leg_id, chain and exact transaction hash; expected amounts match the leg exactly and actual amounts follow the writer's 50-bps matched policy.","Cross-chain legs require one exact two-sided pair and fresh Relay correlation; the pair remains staging evidence, not recovered capital.","Route checks require exact chain, token symbol, token address and provider for every one of the six canonical legs.","Every transaction hash must have exactly one verified native gas fee record; missing or duplicate evidence blocks.","Each same-chain provider fee category must occur exactly once. No live Pons verifier is called: deployed Pons v66 has database-write side effects and is excluded. Pons semantics must be established by independently persisted attestations. Relay and provider fee debits must be proven embedded in boundary balance deltas; they are not deducted twice.","DFlow TransferFee evidence is a distinct category, never relabelled as Jupiter/Pons swap_fee or platform_fee. It blocks completion until exact action, event, SPL transfer and payer balance-delta evidence are reconciled.","This audit does not call pons-v2-fee-verification-pipeline or any fee evidence writer.","USDG and USDC continuity use exact decimal-string comparison, not floating-point equality.","P&L eligibility remains false; a complete evidence audit only requests independent P&L review."],generated_at:new Date().toISOString()});
  }catch(e){return reply({ok:false,audit:"round_cycle_realized_pnl_and_settlement_audit",version:21,read_only:true,error:e instanceof Error?e.message:String(e),funds_moved:false,pnl_eligible:false,profitability_eligible:false,controls:{read_only:true,trading_enabled:false,approvals_enabled:false,signing_enabled:false,broadcasting_enabled:false,swaps_enabled:false,transfers_enabled:false,payouts_enabled:false,funds_moved:false,pnl_eligible:false,profitability_eligible:false}},500);}
});
