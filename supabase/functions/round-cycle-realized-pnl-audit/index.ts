import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { adminAuthFailure, forwardedAdminHeaders } from "../_shared/admin-auth.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const H = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "GET,OPTIONS"
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: H });

async function rows(path: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}`, "accept-profile": "arbitrage" },
    signal: AbortSignal.timeout(15000)
  });
  const body = await r.text();
  if (!r.ok) throw new Error(`DB_READ_${r.status}:${body.slice(0, 220)}`);
  return body ? JSON.parse(body) : [];
}
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const withinBps = (actual: unknown, expected: unknown, toleranceBps = 50) => {
  const a = num(actual), e = num(expected);
  return a !== null && e !== null && e > 0 && Math.abs(a-e)*10000 <= e*toleranceBps;
};
const sameChainHash = (chain: string, a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string" &&
  (chain === "solana" ? a === b : a.toLowerCase() === b.toLowerCase());

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  if (req.method !== "GET") return reply({ ok: false, error: "GET_ONLY", read_only: true }, 405);
  const authFailure=await adminAuthFailure(req);if(authFailure)return authFailure;
  if (!SUPABASE_URL || !SERVICE_KEY)
    return reply({ ok: false, error: "SERVER_CONFIGURATION_UNAVAILABLE", read_only: true }, 503);

  try {
    const [cycles, legs, settlements, crossChainPairs, reservations, capitalRows, roundTrips, feeEvidence] = await Promise.all([
      rows("cycle_accounting?select=id,cycle_number,cycle_key,cycle_type,status,start_chain,start_asset,start_amount,start_value_usd,end_chain,end_asset,end_amount,end_value_usd,total_cost_usd,trading_pnl_usd,trading_pnl_bps,reserve_support_usd,adjusted_result_usd,pnl_valuation_source,settled_at,created_at&order=created_at.desc&limit=100"),
      rows("cycle_leg_accounting?select=id,cycle_id,leg_number,from_chain,from_asset,input_amount,to_chain,to_asset,output_amount,input_value_usd,output_value_usd,swap_fee_usd,platform_fee_usd,gas_fee_usd,quote_provider,tx_hash,source_tx_hash,destination_tx_hash,status,observed_at&order=created_at.desc&limit=600"),
      rows("settlement_reconciliation?select=id,cycle_id,leg_id,chain,tx_hash,confirmations,chain_confirmed,expected_input,actual_input,expected_output,actual_output,actual_network_fee_usd,reconciliation_status,observed_at&order=observed_at.desc&limit=600"),
      rows("cross_chain_settlement_pairs?select=id,cycle_id,leg_id,source_chain,destination_chain,source_tx_hash,destination_tx_hash,source_confirmed,destination_confirmed,source_actual_input,destination_actual_output,source_evidence,destination_evidence,pair_status,linkage_proven,counted_as_recovered_capital,observed_at&order=observed_at.desc&limit=600"),
      rows("platform_operating_capital_reservations?select=id,cycle_key,amount_usd,status,settlement_tx_hash,settled_at,created_at&order=created_at.desc&limit=100"),
      rows("startup_capital_status?select=verified_sellable_wallet_usd,allocated_usd,returned_usd,outstanding_startup_capital_usd,realized_loss_usd,available_startup_capital_usd,new_startup_cycle_allowed,startup_allocation_bps,protected_wallet_bps,require_full_principal_replenishment"),
      rows("round_trip_accounting?select=id,round_trip_key,cycle_1_id,cycle_2_id,status,usdg_link_amount,start_usdc_amount,end_usdc_amount,total_cost_usd,net_pnl_usd,pnl_valuation_source,settled_at,created_at,updated_at&order=created_at.desc&limit=100"),
      rows("cycle_leg_fee_evidence?select=id,cycle_id,leg_id,fee_category,fee_asset,fee_amount,fee_value_usd,transaction_hash,evidence_source,evidence_reference,evidence_digest,valuation_source,verification_status,verification_method,verified_at,observed_at&order=observed_at.desc&limit=1200")
    ]);

    const legsByCycle = new Map<string, any[]>();
    for (const leg of legs) {
      const key = String(leg.cycle_id);
      if (!legsByCycle.has(key)) legsByCycle.set(key, []);
      legsByCycle.get(key)!.push(leg);
    }
    const feesByLeg = new Map<string, any[]>();
    for (const fee of feeEvidence) {
      const key = String(fee.leg_id);
      if (!feesByLeg.has(key)) feesByLeg.set(key, []);
      feesByLeg.get(key)!.push(fee);
    }

    const settlementsByLeg = new Map<string, any[]>();
    for (const s of settlements) {
      const key = String(s.leg_id);
      if (!settlementsByLeg.has(key)) settlementsByLeg.set(key, []);
      settlementsByLeg.get(key)!.push(s);
    }

    const pairsByLeg = new Map<string, any[]>();
    for (const pair of crossChainPairs) {
      const key = String(pair.leg_id);
      if (!pairsByLeg.has(key)) pairsByLeg.set(key, []);
      pairsByLeg.get(key)!.push(pair);
    }

    // Cross-chain legs are accepted only when their two-sided pair evidence
    // and a fresh live Relay message-correlation check both pass.
    const crossChainLegsNeedingCorrelation = legs.filter((l: any) =>
      String(l.from_chain ?? "").toLowerCase() !== String(l.to_chain ?? "").toLowerCase() &&
      !String(l.quote_provider ?? "").toLowerCase().includes("internal_central_wallet") &&
      (pairsByLeg.get(String(l.id)) ?? []).length === 1 &&
      !!(l.source_tx_hash || l.tx_hash) && !!l.destination_tx_hash
    );
    const relayCorrelationByLeg = new Map<string, any>();
    for (let offset = 0; offset < crossChainLegsNeedingCorrelation.length; offset += 5) {
      const batch = crossChainLegsNeedingCorrelation.slice(offset, offset + 5);
      const results = await Promise.all(batch.map(async (l: any) => {
        try {
          const url = new URL(SUPABASE_URL + "/functions/v1/relay-message-correlation-verifier");
          url.searchParams.set("leg_id", String(l.id));
          const response = await fetch(url, {
            method: "GET",
            headers: forwardedAdminHeaders(req),
            signal: AbortSignal.timeout(30000)
          });
          const body = await response.text();
          let result: any = null;
          try { result = JSON.parse(body); } catch {}
          return [String(l.id), { http_ok: response.ok, http_status: response.status, ...(result ?? { error: "INVALID_RELAY_CORRELATION_RESPONSE" }) }] as const;
        } catch (error) {
          return [String(l.id), { http_ok: false, correlation_proven: false, error: error instanceof Error ? error.message : String(error) }] as const;
        }
      }));
      for (const [legId, result] of results) relayCorrelationByLeg.set(legId, result);
    }

    // Re-run the Pons fee verifier at audit time; persisted booleans are not trusted alone.
    const ponsFeeVerificationByEvidenceId = new Map<string, any>();
    const ponsPlatformFeeRows = feeEvidence.filter((f:any) =>
      String(f.fee_category ?? "").toLowerCase() === "platform_fee" &&
      String(f.verification_method ?? "").toUpperCase().startsWith("PONS_FINALIZED_TRANSACTION_")
    );
    for (let offset = 0; offset < ponsPlatformFeeRows.length; offset += 3) {
      const batch = ponsPlatformFeeRows.slice(offset, offset + 3);
      const results = await Promise.all(batch.map(async (f:any) => {
        let detail:any = null;
        try { detail = JSON.parse(String(f.evidence_reference ?? "{}")); } catch {}
        const txHash = String(f.transaction_hash ?? detail?.transaction_hash ?? "");
        const tokenAddress = String(detail?.token_address ?? "0xfc786a3d29753aea901020c628e57354a1361690");
        const curveAddress = String(detail?.curve_address ?? "");
        if (!/^0x[0-9a-f]{64}$/i.test(txHash) ||
            (!/^0x[0-9a-f]{40}$/i.test(tokenAddress) && !/^0x[0-9a-f]{40}$/i.test(curveAddress))) {
          return [String(f.id), {checked:false,http_ok:false,ok:false,error:"MISSING_VALID_TRADE_HASH_OR_TOKEN_CURVE_ADDRESS"}] as const;
        }
        try {
          const url = new URL(SUPABASE_URL + "/functions/v1/pons-v2-fee-verification-pipeline");
          url.searchParams.set("trade_tx_hash", txHash);
          if (/^0x[0-9a-f]{40}$/i.test(curveAddress)) url.searchParams.set("curve_address", curveAddress);
          else url.searchParams.set("token_address", tokenAddress);
          for (const key of ["event_name","fee_field","trade_amount_field","fee_recipient_field","fee_asset_address"]) {
            const value = detail?.[key];
            if (typeof value === "string" && value.length) url.searchParams.set(key, value);
          }
          const response = await fetch(url, {method:"GET",headers:{authorization:"Bearer "+SERVICE_KEY,apikey:SERVICE_KEY},signal:AbortSignal.timeout(90000)});
          const body = await response.text();
          let result:any = null;
          try { result = JSON.parse(body); } catch {}
          return [String(f.id), {checked:true,http_ok:response.ok,http_status:response.status,requested_transaction_hash:txHash,...(result??{ok:false,error:"INVALID_PONS_FEE_VERIFIER_RESPONSE"})}] as const;
        } catch (error) {
          return [String(f.id), {checked:true,http_ok:false,ok:false,error:error instanceof Error?error.message:String(error)}] as const;
        }
      }));
      for (const [evidenceId,result] of results) ponsFeeVerificationByEvidenceId.set(evidenceId,result);
    }

    const audited = cycles.map((c: any) => {
      const cycleLegs = (legsByCycle.get(String(c.id)) ?? []).sort((a, b) => Number(a.leg_number) - Number(b.leg_number));
      const legResults = cycleLegs.map((l: any) => {
        const evidence = settlementsByLeg.get(String(l.id)) ?? [];
        const feeRows = feesByLeg.get(String(l.id)) ?? [];
        const verifiedFees = feeRows.filter((f: any) =>
          String(f.verification_status).toLowerCase() === "verified" &&
          !!f.transaction_hash && !!f.evidence_reference &&
          /^[0-9a-f]{64}$/i.test(String(f.evidence_digest ?? "")) &&
          !!f.valuation_source && !!f.verification_method && !!f.verified_at &&
          num(f.fee_amount) !== null && num(f.fee_amount)! >= 0 &&
          num(f.fee_value_usd) !== null && num(f.fee_value_usd)! >= 0
        );
        const verifiedFeeTotals = verifiedFees.reduce((acc: any, f: any) => {
          const k = String(f.fee_category);
          acc[k] = (acc[k] ?? 0) + Number(f.fee_value_usd);
          acc.total_usd += Number(f.fee_value_usd);
          return acc;
        }, { swap_fee: 0, platform_fee: 0, relay_fee: 0, other_execution_fee: 0, total_usd: 0 });
        const expectedTransactionHashes = [...new Set([l.tx_hash,l.source_tx_hash,l.destination_tx_hash].filter(Boolean).map((h:any)=>String(h).toLowerCase()))];
        const isCrossChainLeg = String(l.from_chain??"").toLowerCase() !== String(l.to_chain??"").toLowerCase();
        const routeProvider = String(l.quote_provider ?? "").toLowerCase();
        const isInternalCentralWalletLeg = isCrossChainLeg && routeProvider.includes("internal_central_wallet");
        const expectedSameChainProvider =
          String(l.from_asset).toUpperCase()==="USDC" || String(l.to_asset).toUpperCase()==="USDC" ? "jupiter" :
          String(l.from_asset).toUpperCase()==="USDG" || String(l.to_asset).toUpperCase()==="USDG" ? "pons" : "unknown";
        const providerNameMatchesRoute = isCrossChainLeg
          ? (isInternalCentralWalletLeg || routeProvider.includes("relay"))
          : (expectedSameChainProvider==="jupiter" ? routeProvider.includes("jupiter") :
             expectedSameChainProvider==="pons" ? routeProvider.includes("pons") : false);
        const providerFeeRows = verifiedFees.filter((f:any)=>["swap_fee","platform_fee"].includes(String(f.fee_category).toLowerCase()));
        const providerFeeDetails = providerFeeRows.map((f:any)=>{try{return {row:f,detail:JSON.parse(String(f.evidence_reference??"{}"))};}catch{return {row:f,detail:null};}});
        const expectedProviderFeeSourceAllowed = (f:any) => expectedSameChainProvider==="jupiter"
          ? ["solana_rpc_transaction_meta","decoded_protocol_event","independent_transfer_delta"].includes(String(f.evidence_source))
          : expectedSameChainProvider==="pons"
            ? ["robinhood_receipt_and_logs","decoded_protocol_event","independent_transfer_delta"].includes(String(f.evidence_source))
            : false;
        const providerFeeRowsValid = providerFeeDetails.every(({row,detail}:any)=>{
          const method=String(row.verification_method??"").toUpperCase(), category=String(row.fee_category??"").toLowerCase();
          const prefix=expectedSameChainProvider==="jupiter"?"JUPITER_FINALIZED_TRANSACTION_":"PONS_FINALIZED_TRANSACTION_";
          const baseValid=!!detail && expectedProviderFeeSourceAllowed(row) && method.startsWith(prefix) && method.includes(category.toUpperCase()) &&
            String(detail.provider??"").toLowerCase()===expectedSameChainProvider && String(detail.fee_category??"").toLowerCase()===category &&
            sameChainHash(String(l.from_chain).toLowerCase(),detail.transaction_hash,row.transaction_hash) &&
            String(detail.fee_asset??"").toUpperCase()===String(row.fee_asset??"").toUpperCase() &&
            num(detail.fee_amount)!==null && Number(detail.fee_amount)===Number(row.fee_amount) &&
            num(detail.fee_value_usd)!==null && Number(detail.fee_value_usd)===Number(row.fee_value_usd) &&
            detail.fee_amount_verified===true && detail.fee_asset_verified===true && detail.payer_attribution_complete===true &&
            detail.fee_debit_reconciliation_status==="VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA" &&
            detail.fee_debit_in_round_trip_balance_delta==="VERIFIED" && detail.fee_included_in_actual_output_delta===true &&
            (Number(row.fee_amount)>0 || detail.zero_fee_attested===true);
          if(!baseValid) return false;
          if(expectedSameChainProvider!=="pons" || category!=="platform_fee") return true;
          const live = ponsFeeVerificationByEvidenceId.get(String(row.id));
           const liveTransfer = live?.fee_transfer_reconciliation;
           const liveSummary = live?.verification_summary;
           return method.startsWith("PONS_FINALIZED_TRANSACTION_PLATFORM_FEE") &&
             live?.checked===true && live?.http_ok===true && live?.ok===true &&
             String(live?.trade_tx_hash ?? "").toLowerCase()===String(row.transaction_hash ?? "").toLowerCase() &&
             liveSummary?.recipient_assignment_history_verified===true &&
             liveSummary?.eligible_for_pnl_audit===true &&
             liveTransfer?.recipient_assignment_history_verified===true &&
             liveTransfer?.fee_transfer_linkage_verified===true &&
             liveTransfer?.transfer_classification==="PLATFORM_FEE_NOT_POOL_SETTLEMENT" &&
            detail.recipient_assignment_history_verified===true &&
            detail.exact_transaction_prestate_verified===true &&
            detail.same_block_history_complete===true &&
            detail.historical_assignment_history_complete===true &&
            !!detail.historical_assignment_history_digest && /^[0-9a-f]{64}$/i.test(String(detail.historical_assignment_history_digest)) &&
            detail.fee_transfer_linkage_verified===true &&
            detail.transfer_classification==="PLATFORM_FEE_NOT_POOL_SETTLEMENT" &&
            !!detail.fee_recipient && /^0x[0-9a-f]{40}$/i.test(String(detail.fee_recipient)) &&
            !!detail.recipient_assignment_tx_hash && /^0x[0-9a-f]{64}$/i.test(String(detail.recipient_assignment_tx_hash)) &&
            detail.recipient_assignment_block_number!==undefined &&
            !!detail.recipient_assignment_evidence_digest && /^[0-9a-f]{64}$/i.test(String(detail.recipient_assignment_evidence_digest));
        });
        const providerSwapFeeRows=providerFeeRows.filter((f:any)=>String(f.fee_category).toLowerCase()==="swap_fee");
        const providerPlatformFeeRows=providerFeeRows.filter((f:any)=>String(f.fee_category).toLowerCase()==="platform_fee");
        const providerFeeEvidenceComplete=isCrossChainLeg||(providerNameMatchesRoute&&providerSwapFeeRows.length===1&&providerPlatformFeeRows.length===1&&providerFeeRows.length===2&&providerFeeRowsValid);
        const providerSwapAndPlatformFeeUsd=providerFeeEvidenceComplete&&!isCrossChainLeg?providerFeeRows.reduce((sum:number,f:any)=>sum+Number(f.fee_value_usd),0):(isCrossChainLeg?0:null);
        const verifiedRelayFees = verifiedFees.filter((f:any)=>
          String(f.fee_category).toLowerCase()==="relay_fee" &&
          String(f.evidence_source)==="relay_requests_v3_authenticated_api" &&
          String(f.verification_method)==="RELAY_REQUESTS_V3_ACTUAL_PLATFORM_FEE_SUCCESS_AND_BOTH_TX_HASHES_MATCH"
        );
        const relayFeeDetails = verifiedRelayFees.map((f:any)=>{try{return JSON.parse(String(f.evidence_reference??"{}"));}catch{return null;}});
        const relayFeeCurrencyMatchesRouteInput = !isCrossChainLeg || (relayFeeDetails.length===1 && !!relayFeeDetails[0]?.fee_currency?.address &&
          String(relayFeeDetails[0].fee_currency.address).toLowerCase()===String(relayFeeDetails[0].route_actual_origin_input?.currency?.address??"").toLowerCase() &&
          Number(relayFeeDetails[0].fee_currency.chainId)===Number(relayFeeDetails[0].route_actual_origin_input?.currency?.chainId));
        const relayFeePayerAttributionComplete = !isCrossChainLeg || (relayFeeDetails.length===1 && relayFeeDetails[0]?.payer_attribution_complete===true);
        const relayFeeDebitReconciled = !isCrossChainLeg || (relayFeeDetails.length===1 && relayFeeDetails[0]?.fee_debit_reconciliation_status==="VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA" && relayFeeDetails[0]?.fee_debit_in_round_trip_balance_delta==="VERIFIED");
        const relayFeeEvidenceComplete = !isCrossChainLeg || (verifiedRelayFees.length===1 && relayFeeCurrencyMatchesRouteInput && relayFeePayerAttributionComplete && relayFeeDebitReconciled);
        const relayPlatformFeeUsd = relayFeeEvidenceComplete && isCrossChainLeg ? verifiedRelayFees.reduce((a:number,f:any)=>a+Number(f.fee_value_usd),0) : (isCrossChainLeg ? null : 0);
        const relayUserPaidFeeUsd = relayFeeEvidenceComplete && isCrossChainLeg ? Number(relayFeeDetails[0]?.user_pays_usd??0) : (isCrossChainLeg ? null : 0);
        const verifiedNativeGasFees = verifiedFees.filter((f:any)=>
          ["SOL","ETH"].includes(String(f.fee_asset??"").toUpperCase()) &&
          String(f.verification_method??"").includes("FINALIZED_RECEIPT_GAS_RECALCULATION_PLUS_COINBASE_TRANSACTION_MINUTE_CANDLE") &&
          Number(f.fee_value_usd)>0
        );
        const gasFeeHashes = new Set(verifiedNativeGasFees.map((f:any)=>String(f.transaction_hash).toLowerCase()));
        const nativeGasFeesComplete = expectedTransactionHashes.length>0 && expectedTransactionHashes.every((h:string)=>gasFeeHashes.has(h));
        const nativeGasCostUsd = nativeGasFeesComplete ? verifiedNativeGasFees.filter((f:any)=>expectedTransactionHashes.includes(String(f.transaction_hash).toLowerCase())).reduce((a:number,f:any)=>a+Number(f.fee_value_usd),0) : null;
        const matchedSettlements = evidence.filter((s: any) =>
          s.chain_confirmed === true && Number(s.confirmations ?? 0) > 0 &&
          !!s.tx_hash && String(s.reconciliation_status ?? "").toLowerCase() === "matched" &&
          num(s.actual_input) !== null && num(s.actual_output) !== null
        );
        const verifiedNetworkFees = matchedSettlements
          .map((s: any) => num(s.actual_network_fee_usd))
          .filter((v: number | null) => v !== null);
        const networkFeesComplete = matchedSettlements.length > 0 && verifiedNetworkFees.length === matchedSettlements.length;
        const matchedSettlementRecord = evidence.some((s: any) =>
          s.chain_confirmed === true &&
          Number(s.confirmations ?? 0) > 0 &&
          !!s.tx_hash &&
          String(s.reconciliation_status ?? "").toLowerCase() === "matched" &&
          num(s.actual_input) !== null && num(s.actual_output) !== null
        );
        const pairRows = pairsByLeg.get(String(l.id)) ?? [];
        const pair = pairRows.length === 1 ? pairRows[0] : null;
        const sourceEvidence = pair?.source_evidence ?? {};
        const destinationEvidence = pair?.destination_evidence ?? {};
        const pairTwoSidedEvidenceComplete = !isCrossChainLeg || (
          pairRows.length === 1 &&
          String(pair.cycle_id) === String(l.cycle_id) &&
          String(pair.source_chain).toLowerCase() === String(l.from_chain).toLowerCase() &&
          String(pair.destination_chain).toLowerCase() === String(l.to_chain).toLowerCase() &&
          sameChainHash(String(l.from_chain).toLowerCase(), pair.source_tx_hash, l.source_tx_hash ?? l.tx_hash) &&
          sameChainHash(String(l.to_chain).toLowerCase(), pair.destination_tx_hash, l.destination_tx_hash) &&
          pair.source_confirmed === true && pair.destination_confirmed === true &&
          String(pair.pair_status).toLowerCase() === "awaiting_linkage" &&
          pair.linkage_proven === false && pair.counted_as_recovered_capital === false &&
          sourceEvidence.success === true && sourceEvidence.confirmed === true &&
          destinationEvidence.success === true && destinationEvidence.confirmed === true &&
          withinBps(pair.source_actual_input, l.input_amount, 50) &&
          withinBps(pair.destination_actual_output, l.output_amount, 50)
        );
        const relayCorrelation = relayCorrelationByLeg.get(String(l.id)) ?? null;
        const relayMessageCorrelationProven = !isCrossChainLeg || (
          !isInternalCentralWalletLeg &&
          relayCorrelation?.http_ok === true &&
          relayCorrelation?.ok === true &&
          relayCorrelation?.correlation_proven === true &&
          relayCorrelation?.settlement_accepted === false &&
          relayCorrelation?.counted_as_recovered_capital === false
        );
        // Internal central-wallet quotes are not Relay bridges. Until a dedicated
        // internal-conversion settlement evidence contract exists, they remain unmatched.
        const internalConversionEvidenceProven = false;
        const matched = isCrossChainLeg
          ? (isInternalCentralWalletLeg
              ? pairTwoSidedEvidenceComplete && internalConversionEvidenceProven
              : pairTwoSidedEvidenceComplete && relayMessageCorrelationProven)
          : matchedSettlementRecord;
        return {
          leg_number: l.leg_number,
          route: `${l.from_chain}:${l.from_asset} -> ${l.to_chain}:${l.to_asset}`,
          leg_status: l.status,
          transaction_hash_recorded: !!(l.tx_hash || l.source_tx_hash || l.destination_tx_hash),
          settlement_evidence_records: evidence.length,
          cross_chain_pair_evidence_records: pairRows.length,
          cross_chain_pair_evidence_complete: pairTwoSidedEvidenceComplete,
          cross_chain_pair_status: pair?.pair_status ?? null,
          relay_message_correlation_proven: relayMessageCorrelationProven,
          relay_message_correlation_status: isInternalCentralWalletLeg ? "NOT_APPLICABLE_INTERNAL_CENTRAL_WALLET" : (relayCorrelation?.status ?? (isCrossChainLeg ? "NOT_CHECKED" : "NOT_APPLICABLE")),
          internal_conversion_evidence_required: isInternalCentralWalletLeg,
          internal_conversion_evidence_proven: internalConversionEvidenceProven,
          relay_message_correlation_failed_checks: relayCorrelation?.failed_checks ?? [],
          settlement_source: isInternalCentralWalletLeg ? "internal_central_wallet_settlement_evidence_not_implemented" : (isCrossChainLeg ? "two_sided_cross_chain_pair_plus_live_relay_message_correlation" : "settlement_reconciliation"),
          independently_confirmed_and_matched: matched,
          fee_evidence_records: feeRows.length,
          verified_fee_evidence_records: verifiedFees.length,
          verified_fee_breakdown_usd: verifiedFeeTotals,
          expected_same_chain_provider: isInternalCentralWalletLeg ? "internal_central_wallet" : (isCrossChainLeg ? "Relay" : expectedSameChainProvider),
          recorded_quote_provider: l.quote_provider ?? null,
          provider_name_matches_route: providerNameMatchesRoute,
          verified_provider_swap_fee_records: providerSwapFeeRows.length,
          verified_provider_platform_fee_records: providerPlatformFeeRows.length,
          provider_fee_evidence_complete: providerFeeEvidenceComplete,
           pons_platform_fee_live_verification: providerPlatformFeeRows.map((f:any)=>({
             evidence_id:f.id,
             live_check:ponsFeeVerificationByEvidenceId.get(String(f.id)) ?? {checked:false,error:"NO_LIVE_VERIFIER_RESULT"}
           })),
          provider_swap_and_platform_fee_usd_reported_separately: providerSwapAndPlatformFeeUsd,
          provider_fee_debit_included_in_round_trip_balance_delta: providerFeeEvidenceComplete && !isCrossChainLeg,
          provider_fee_subtracted_again_usd: 0,
          expected_transaction_hashes: expectedTransactionHashes.length,
          verified_native_gas_fee_records: verifiedNativeGasFees.length,
          native_gas_fee_evidence_complete: nativeGasFeesComplete,
          verified_native_gas_cost_usd: nativeGasCostUsd,
          cross_chain_leg: isCrossChainLeg,
          verified_relay_platform_fee_records: verifiedRelayFees.length,
          relay_platform_fee_evidence_complete: relayFeeEvidenceComplete,
          verified_relay_platform_fee_usd: relayPlatformFeeUsd,
          relay_user_paid_platform_fee_usd: relayUserPaidFeeUsd,
          relay_fee_currency_matches_origin_input_asset: relayFeeCurrencyMatchesRouteInput,
          relay_fee_payer_attribution_complete: relayFeePayerAttributionComplete,
          relay_fee_debit_reconciled_to_round_trip_balance_delta: relayFeeDebitReconciled,
          relay_fee_subtracted_again_usd: 0,
          unverified_fee_records_excluded: feeRows.length - verifiedFees.length,
          matched_settlement_network_fee_usd: networkFeesComplete ? verifiedNetworkFees.reduce((a: number, b: number) => a + b, 0) : null,
          network_fee_evidence_complete: nativeGasFeesComplete,
          network_fee_usd_from_verified_native_receipts: nativeGasCostUsd,
          settlement_reported_network_fee_usd_for_comparison_only: networkFeesComplete ? verifiedNetworkFees.reduce((a:number,b:number)=>a+b,0) : null,
          settlement_network_fee_subtracted_again_usd: 0,
          actual_network_fee_usd: evidence.map((s: any) => num(s.actual_network_fee_usd)).find((v: number | null) => v !== null) ?? null,
          recorded_swap_fee_usd: num(l.swap_fee_usd),
          recorded_platform_fee_usd: num(l.platform_fee_usd),
          recorded_gas_fee_usd: num(l.gas_fee_usd)
        };
      });
      const correctThreeLegShape = cycleLegs.length === 3 && cycleLegs.every((l: any, i: number) => Number(l.leg_number) === i + 1);
      const routeAssets = cycleLegs.map((l:any)=>[
        String(l.from_asset??"").toUpperCase(),
        String(l.to_asset??"").toUpperCase()
      ]);
      const expectedRouteAssets = c.cycle_type === "cycle_1_usdc_to_usdg"
        ? [["USDC","NBD"],["NBD","NBB"],["NBB","USDG"]]
        : c.cycle_type === "cycle_2_usdg_to_usdc"
          ? [["USDG","NBB"],["NBB","NBD"],["NBD","USDC"]]
          : [];
      const routeAssetShapeCorrect = correctThreeLegShape && expectedRouteAssets.length === 3 &&
        routeAssets.every((r:any,i:number)=>r[0]===expectedRouteAssets[i][0] && r[1]===expectedRouteAssets[i][1]);
      const chainShapeCorrect = correctThreeLegShape && cycleLegs.every((l:any,i:number)=>{
        const cross = String(l.from_chain??"").toLowerCase() !== String(l.to_chain??"").toLowerCase();
        return cross === (i===1);
      });
      const allLegsMatched = correctThreeLegShape && routeAssetShapeCorrect && chainShapeCorrect &&
        legResults.every((l: any) => l.independently_confirmed_and_matched);
      const allLegsGasFeesComplete = correctThreeLegShape && legResults.every((l:any)=>l.native_gas_fee_evidence_complete);
      const allLegsNetworkFeeCoverageComplete = allLegsGasFeesComplete;
      const allLegsProviderFeesComplete = correctThreeLegShape && legResults.every((l:any)=>l.provider_fee_evidence_complete);
      const cycleProviderSwapAndPlatformFeeUsd = allLegsProviderFeesComplete ? legResults.reduce((sum:number,l:any)=>sum+Number(l.provider_swap_and_platform_fee_usd_reported_separately??0),0) : null;
      const allCrossChainRelayFeesComplete = correctThreeLegShape && legResults.every((l:any)=>l.relay_platform_fee_evidence_complete);
      const cycleRelayPlatformFeeUsd = allCrossChainRelayFeesComplete ? legResults.reduce((sum:number,l:any)=>sum+Number(l.verified_relay_platform_fee_usd??0),0) : null;
      const settledStatus = String(c.status ?? "").toLowerCase() === "settled" && !!c.settled_at;
      const complete = correctThreeLegShape && routeAssetShapeCorrect && chainShapeCorrect && allLegsMatched && allLegsGasFeesComplete && allLegsNetworkFeeCoverageComplete && allLegsProviderFeesComplete && allCrossChainRelayFeesComplete && settledStatus;
      return {
        cycle_id: c.id,
        cycle_number: c.cycle_number,
        cycle_key: c.cycle_key,
        cycle_type: c.cycle_type,
        status: c.status,
        settled_at: c.settled_at,
        schema_correct_three_leg_shape: correctThreeLegShape,
        required_asset_route_shape_correct: routeAssetShapeCorrect,
        required_chain_transition_shape_correct: chainShapeCorrect,
        all_three_legs_chain_confirmed_and_matched: allLegsMatched,
        all_three_legs_native_gas_costs_independently_valued: allLegsGasFeesComplete,
         all_three_legs_network_fee_coverage_complete_without_duplicate_gas_deduction: allLegsNetworkFeeCoverageComplete,
         all_three_legs_jupiter_or_pons_swap_and_platform_fee_evidence_complete: allLegsProviderFeesComplete,
         cycle_provider_swap_and_platform_fee_usd_reported_separately: cycleProviderSwapAndPlatformFeeUsd,
        all_cross_chain_relay_platform_fees_independently_verified: allCrossChainRelayFeesComplete,
        cycle_relay_platform_fee_usd: cycleRelayPlatformFeeUsd,
        realized_settlement_evidence_complete: complete,
        start: { chain: c.start_chain, asset: c.start_asset, amount: num(c.start_amount), value_usd: num(c.start_value_usd) },
        end: { chain: c.end_chain, asset: c.end_asset, amount: num(c.end_amount), value_usd: num(c.end_value_usd) },
        stored_accounting_only: {
          trading_pnl_usd: num(c.trading_pnl_usd),
          total_cost_usd: num(c.total_cost_usd),
          reserve_support_usd: num(c.reserve_support_usd),
          adjusted_result_usd: num(c.adjusted_result_usd),
          trading_pnl_bps: num(c.trading_pnl_bps),
          valuation_source: c.pnl_valuation_source
        },
        legs: legResults,
        classification: complete ? "THREE_LEG_CYCLE_SETTLEMENT_EVIDENCE_COMPLETE_REQUIRES_PNL_REVIEW" : "NOT_PROVEN_REALIZED"
      };
    });

    const auditedById = new Map(audited.map((c: any) => [String(c.cycle_id), c]));
    const auditedRoundTrips = roundTrips.map((rt: any) => {
      const c1: any = auditedById.get(String(rt.cycle_1_id));
      const c2: any = auditedById.get(String(rt.cycle_2_id));
      const linkAmountsMatch = !!c1 && !!c2 &&
        c1.cycle_type === "cycle_1_usdc_to_usdg" &&
        c2.cycle_type === "cycle_2_usdg_to_usdc" &&
        c1.end?.asset === "USDG" && c2.start?.asset === "USDG" &&
        c1.end?.amount !== null && c2.start?.amount !== null &&
        Number(c1.end.amount) === Number(c2.start.amount) &&
        Number(rt.usdg_link_amount) === Number(c1.end.amount);
      const bothCyclesComplete = !!c1?.realized_settlement_evidence_complete && !!c2?.realized_settlement_evidence_complete;
      const sixLegGasComplete = !!c1?.all_three_legs_native_gas_costs_independently_valued && !!c2?.all_three_legs_native_gas_costs_independently_valued;
      const sixLegGasCostUsd = sixLegGasComplete ? [...(c1?.legs??[]),...(c2?.legs??[])].reduce((sum:number,l:any)=>sum+Number(l.verified_native_gas_cost_usd??0),0) : null;
      const sixLegRelayFeesComplete = !!c1?.all_cross_chain_relay_platform_fees_independently_verified && !!c2?.all_cross_chain_relay_platform_fees_independently_verified;
      const sixLegProviderFeesComplete = !!c1?.all_three_legs_jupiter_or_pons_swap_and_platform_fee_evidence_complete && !!c2?.all_three_legs_jupiter_or_pons_swap_and_platform_fee_evidence_complete;
      const sixLegProviderSwapAndPlatformFeeUsd = sixLegProviderFeesComplete ? Number(c1?.cycle_provider_swap_and_platform_fee_usd_reported_separately??0)+Number(c2?.cycle_provider_swap_and_platform_fee_usd_reported_separately??0) : null;
      const sixLegNetworkFeeCoverageComplete = !!c1?.all_three_legs_network_fee_coverage_complete_without_duplicate_gas_deduction && !!c2?.all_three_legs_network_fee_coverage_complete_without_duplicate_gas_deduction;
      const sixLegRelayPlatformFeeUsd = sixLegRelayFeesComplete ? Number(c1?.cycle_relay_platform_fee_usd??0)+Number(c2?.cycle_relay_platform_fee_usd??0) : null;
       const startUsdc = num(rt.start_usdc_amount), endUsdc = num(rt.end_usdc_amount);
       const startUsdcValueUsd = num(c1?.start?.value_usd);
       const endUsdcValueUsd = num(c2?.end?.value_usd);
       const stablecoinValuationComplete = startUsdcValueUsd !== null && endUsdcValueUsd !== null &&
         startUsdcValueUsd > 0 && endUsdcValueUsd > 0 &&
         c1?.start?.asset === "USDC" && c2?.end?.asset === "USDC";
       const roundTripBoundaryAmountsMatch = startUsdc !== null && endUsdc !== null &&
         num(c1?.start?.amount) !== null && num(c2?.end?.amount) !== null &&
         Number(startUsdc) === Number(c1.start.amount) &&
         Number(endUsdc) === Number(c2.end.amount);
       const pnlInputsComplete = stablecoinValuationComplete && roundTripBoundaryAmountsMatch &&
          sixLegGasCostUsd !== null && sixLegNetworkFeeCoverageComplete && sixLegProviderFeesComplete && sixLegRelayFeesComplete && linkAmountsMatch;
       const calculatedNetPnlUsd = pnlInputsComplete
         ? Number((endUsdcValueUsd! - startUsdcValueUsd! - sixLegGasCostUsd!).toFixed(10))
         : null;
      const sixLegRouteShapeComplete = !!c1?.required_asset_route_shape_correct && !!c1?.required_chain_transition_shape_correct &&
         !!c2?.required_asset_route_shape_correct && !!c2?.required_chain_transition_shape_correct;
       const settled = String(rt.status ?? "").toLowerCase() === "settled" && !!rt.settled_at &&
         bothCyclesComplete && sixLegRouteShapeComplete && linkAmountsMatch && sixLegGasComplete &&
          sixLegNetworkFeeCoverageComplete && sixLegProviderFeesComplete && sixLegRelayFeesComplete && pnlInputsComplete;
      return {
        round_trip_id: rt.id,
        round_trip_key: rt.round_trip_key,
        status: rt.status,
        cycle_1_id: rt.cycle_1_id,
        cycle_2_id: rt.cycle_2_id,
        cycle_1_complete: !!c1?.realized_settlement_evidence_complete,
        cycle_2_complete: !!c2?.realized_settlement_evidence_complete,
        all_six_leg_native_gas_costs_independently_valued: sixLegGasComplete,
         all_six_leg_network_fee_coverage_complete: sixLegNetworkFeeCoverageComplete,
         all_four_jupiter_pons_swap_legs_have_verified_swap_and_platform_fee_evidence: sixLegProviderFeesComplete,
         six_leg_jupiter_pons_swap_and_platform_fee_usd_reported_separately: sixLegProviderSwapAndPlatformFeeUsd,
         provider_swap_and_platform_fees_subtracted_again_usd: 0,
         all_six_legs_follow_required_three_leg_routes: sixLegRouteShapeComplete,
         start_usdc_valued_usd: startUsdcValueUsd,
         end_usdc_valued_usd: endUsdcValueUsd,
         stablecoin_usd_valuation_complete: stablecoinValuationComplete,
        six_leg_native_gas_cost_usd: sixLegGasCostUsd,
        all_six_legs_relay_platform_fees_independently_verified: sixLegRelayFeesComplete,
        six_leg_relay_platform_fee_usd_reported_separately: sixLegRelayPlatformFeeUsd,
        relay_platform_fee_subtracted_again_usd: 0,
        relay_platform_fee_pnl_treatment: "Not subtracted again only after independent payer balance-delta evidence proves it is already included in the round-trip boundary balances; otherwise the round trip remains blocked. Native gas is separately subtracted from receipt evidence.",
        calculated_net_pnl_usd_after_native_gas: calculatedNetPnlUsd,
         calculated_net_pnl_usd_after_native_gas_and_embedded_swap_platform_relay_fees: calculatedNetPnlUsd,
         fee_treatment: "Jupiter/Pons swap and platform charges plus Relay charges must be proven included in actual round-trip balance deltas and are reported separately, not deducted twice. Native gas is independently valued from each finalized transaction receipt and deducted once.",
        calculated_net_pnl_usd_after_native_gas_and_route_embedded_relay_fee: calculatedNetPnlUsd,
        pnl_calculation_complete: pnlInputsComplete,
        usdg_link_amount: num(rt.usdg_link_amount),
        usdg_link_matches_both_cycle_records: linkAmountsMatch,
        start_usdc_amount: num(rt.start_usdc_amount),
        end_usdc_amount: num(rt.end_usdc_amount),
        total_cost_usd: num(rt.total_cost_usd),
        stored_net_pnl_usd: num(rt.net_pnl_usd),
        pnl_valuation_source: rt.pnl_valuation_source,
        realized_round_trip_evidence_complete: settled,
        classification: settled ? "TWO_THREE_LEG_CYCLES_LINKED_AND_SETTLED_REQUIRES_INDEPENDENT_PNL_REVIEW" : "ROUND_TRIP_NOT_PROVEN_REALIZED"
      };
    });
    const activeReservations = reservations.filter((r: any) => String(r.status ?? "").toLowerCase() === "reserved");
    const cap = Array.isArray(capitalRows) ? capitalRows[0] ?? null : null;
    const completeCount = audited.filter((c: any) => c.realized_settlement_evidence_complete).length;
    const completeRoundTrips = auditedRoundTrips.filter((rt: any) => rt.realized_round_trip_evidence_complete).length;
    const blockers: string[] = [];
    if (!cycles.length) blockers.push("NO_CYCLE_ACCOUNTING_RECORDS");
    if (audited.some((c: any) => !c.realized_settlement_evidence_complete)) blockers.push("CYCLE_MISSING_THREE_MATCHED_CHAIN_CONFIRMED_LEGS_OR_SETTLED_STATUS");
    if (audited.some((c:any)=>!c.required_asset_route_shape_correct || !c.required_chain_transition_shape_correct)) blockers.push("CYCLE_DOES_NOT_MATCH_REQUIRED_USDC_NBD_NBB_USDG_THREE_LEG_ROUTE");
    if (audited.some((c: any) => (c.legs ?? []).some((l: any) => l.cross_chain_leg && (!l.cross_chain_pair_evidence_complete || !l.relay_message_correlation_proven)))) blockers.push("CROSS_CHAIN_PAIR_OR_LIVE_RELAY_MESSAGE_CORRELATION_NOT_PROVEN");
    if (audited.some((c: any) => (c.legs ?? []).some((l: any) => l.internal_conversion_evidence_required && !l.internal_conversion_evidence_proven))) blockers.push("INTERNAL_CENTRAL_WALLET_CONVERSION_SETTLEMENT_EVIDENCE_NOT_IMPLEMENTED_OR_VERIFIED");
    if (audited.some((c: any) => !c.all_cross_chain_relay_platform_fees_independently_verified)) blockers.push("CROSS_CHAIN_RELAY_ACTUAL_PLATFORM_FEE_OR_PAYER_ATTRIBUTION_OR_DEBIT_RECONCILIATION_MISSING");
    if (audited.some((c:any)=>!c.all_three_legs_network_fee_coverage_complete_without_duplicate_gas_deduction)) blockers.push("ONE_OR_MORE_LEG_NETWORK_GAS_FEES_NOT_INDEPENDENTLY_VALUED");
    if (audited.some((c:any)=>!c.all_three_legs_jupiter_or_pons_swap_and_platform_fee_evidence_complete)) blockers.push("JUPITER_OR_PONS_SWAP_AND_PLATFORM_FEE_EVIDENCE_OR_ZERO_FEE_ATTESTATION_MISSING");
    if (cycles.length > 0 && roundTrips.length === 0) blockers.push("NO_ROUND_TRIP_LINK_RECORDS");
    if (auditedRoundTrips.some((rt: any) => !rt.realized_round_trip_evidence_complete)) blockers.push("ROUND_TRIP_PAIR_OR_SETTLEMENT_NOT_PROVEN");
    if (auditedRoundTrips.some((rt:any)=>!rt.stablecoin_usd_valuation_complete)) blockers.push("START_OR_END_USDC_USD_VALUATION_MISSING");
    if (auditedRoundTrips.some((rt:any)=>!rt.round_trip_start_end_amounts_match_cycle_boundaries)) blockers.push("ROUND_TRIP_USDC_BOUNDARY_AMOUNT_MISMATCH");
    if (activeReservations.length) blockers.push("OPERATING_CAPITAL_RESERVATIONS_STILL_RESERVED");
    if (cap?.new_startup_cycle_allowed !== true) blockers.push("STARTUP_CAPITAL_POLICY_BLOCKS_NEW_CYCLE");

    return reply({
      ok: true,
      audit: "round_cycle_realized_pnl_and_settlement_audit",
      version: 20,
      read_only: true,
      schema_model: "Each cycle_accounting row has exactly three cycle_leg_accounting rows (leg_number 1-3). Each round_trip_accounting row explicitly links one USDC-to-USDG Cycle 1 and one USDG-to-USDC Cycle 2, and validates the USDG handoff amount.",
      status: cycles.length > 0 && completeCount === cycles.length && roundTrips.length > 0 && completeRoundTrips === roundTrips.length && activeReservations.length === 0
        ? "ROUND_TRIP_SETTLEMENT_EVIDENCE_COMPLETE_REQUIRES_INDEPENDENT_PNL_REVIEW"
        : "BLOCKED_INSUFFICIENT_REALIZED_ROUND_TRIP_EVIDENCE",
      counts: { cycles: cycles.length, legs: legs.length, settlement_records: settlements.length, cross_chain_pair_records: crossChainPairs.length, relay_message_correlation_checks: relayCorrelationByLeg.size, internal_conversion_legs_requiring_evidence: audited.reduce((sum: number, cycle: any) => sum + (cycle.legs ?? []).filter((leg: any) => leg.internal_conversion_evidence_required).length, 0), fee_evidence_records: feeEvidence.length, relay_fee_evidence_records: feeEvidence.filter((f:any)=>String(f.fee_category).toLowerCase()==="relay_fee").length, round_trips: roundTrips.length, active_reserved_capital: activeReservations.length, complete_three_leg_cycles: completeCount, complete_round_trips: completeRoundTrips },
      // Preserve the full live Pons verifier response for independent review.
      // Diagnostic evidence only: P&L remains blocked unless every predicate passes.
      pons_fee_verification_evidence: Array.from(ponsFeeVerificationByEvidenceId.entries()).map(([evidence_id, result]: [string, any]) => ({
        evidence_id,
        requested_transaction_hash: result?.requested_transaction_hash ?? null,
        http_status: result?.http_status ?? null,
        checked: result?.checked === true,
        http_ok: result?.http_ok === true,
        pipeline_result: result
      })),
      cycles: audited,
      round_trips: auditedRoundTrips,
      active_reservations: activeReservations.map((r: any) => ({ id: r.id, cycle_key: r.cycle_key, amount_usd: num(r.amount_usd), status: r.status })),
      startup_capital: cap ? {
        verified_sellable_wallet_usd: num(cap.verified_sellable_wallet_usd),
        allocated_usd: num(cap.allocated_usd),
        returned_usd: num(cap.returned_usd),
        outstanding_startup_capital_usd: num(cap.outstanding_startup_capital_usd),
        realized_loss_usd: num(cap.realized_loss_usd),
        available_startup_capital_usd: num(cap.available_startup_capital_usd),
        new_startup_cycle_allowed: cap.new_startup_cycle_allowed,
        startup_allocation_bps: cap.startup_allocation_bps,
        protected_wallet_bps: cap.protected_wallet_bps,
        require_full_principal_replenishment: cap.require_full_principal_replenishment
      } : null,
      blockers,
      controls: { read_only: true, trading_enabled: false, approvals_enabled: false, signing_enabled: false, broadcasting_enabled: false, transfers_enabled: false, payouts_enabled: false, funds_moved: false },
      limitations: [
        "Reads existing rows only and does not create settlement evidence.",
        "Same-chain legs require settlement_reconciliation matched records. Cross-chain legs require exactly one cross_chain_settlement_pairs record with both chain confirmations, both exact leg hashes, actual input/output within 50 bps, pair_status=awaiting_linkage, and linkage_proven=false, plus a fresh successful Relay live-status and signature-verified webhook correlation from relay-message-correlation-verifier. The staging pair is never itself treated as bridge linkage proof.",
        "Calculated round-trip net PnL uses independently valued end USDC minus start USDC minus receipt-reverified native gas costs. Relay platform fees are reported separately; final P&L is blocked until an independent payer balance-delta record proves whether the fee is already included in the round-trip start/end balance delta. Matching the fee currency to the route input asset alone is not proof. Relay execution and swap effects remain reflected in actual token outputs and are not deducted again.",
        "A round-trip record must link exactly one Cycle 1 and one Cycle 2, with exact USDG amount continuity and the required six-leg asset/chain route. P&L uses independently recorded start/end USDC USD valuations, not an assumed fixed $1 peg.",
        "Only fee evidence rows marked verified with transaction hash, evidence reference, 64-character digest, valuation source, verification method and verified timestamp are included in verified fee totals.",
        "Network fees are counted only from chain-confirmed matched settlement records with actual network fee USD values; missing network-fee evidence blocks a complete cost audit.",
        "Round-trip net PnL is recomputed only when all six legs have matched settlement evidence and every recorded transaction hash has a verified historical native-gas valuation; missing or unverified fees block completion.",
        "A completed round trip is not proof of profitability unless independent PnL review confirms it.",
        "No result authorizes execution."
      ],
      generated_at: new Date().toISOString()
    });
  } catch (e) {
    return reply({ ok: false, audit: "round_cycle_realized_pnl_and_settlement_audit", version: 20, read_only: true, error: e instanceof Error ? e.message : String(e), funds_moved: false }, 500);
  }
});