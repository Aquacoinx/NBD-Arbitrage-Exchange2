export type Row = Record<string, any>;
export const ASSETS = {
  USDC: { chain: "solana", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  NBD:  { chain: "solana", address: "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx" },
  NBB:  { chain: "robinhood", address: "0xfc786a3d29753aea901020c628e57354a1361690" },
  USDG: { chain: "robinhood", address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168" },
} as const;
export const ROUTES: Record<string, Array<[string,string,string,string,string]>> = {
  cycle_1_usdc_to_usdg: [
    ["solana","USDC","solana","NBD","jupiter"],
    ["solana","NBD","robinhood","NBB","relay"],
    ["robinhood","NBB","robinhood","USDG","pons"],
  ],
  cycle_2_usdg_to_usdc: [
    ["robinhood","USDG","robinhood","NBB","pons"],
    ["robinhood","NBB","solana","NBD","relay"],
    ["solana","NBD","solana","USDC","jupiter"],
  ],
};
export function decimalCanonical(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  // Normalize decimal strings without Number-based equality; exponent is expanded by a decimal-string routine.
  let [mant, expText] = s.toLowerCase().split("e");
  const exp = Number(expText ?? 0);
  let sign = "";
  if (mant.startsWith("-")) { sign = "-"; mant = mant.slice(1); }
  else if (mant.startsWith("+")) mant = mant.slice(1);
  let [whole, frac=""] = mant.split(".");
  let digits = (whole || "0") + frac;
  let point = (whole || "0").length + exp;
  if (point <= 0) digits = "0".repeat(-point) + digits, point = 0;
  if (point >= digits.length) digits += "0".repeat(point - digits.length);
  let out = point === 0 ? "0." + digits : digits.slice(0, point) + (digits.slice(point) ? "." + digits.slice(point) : "");
  if (out.includes(".")) out = out.replace(/0+$/, "").replace(/\.$/, "");
  out = out.replace(/^0+(?=\d)/, "");
  if (out.startsWith(".")) out = "0" + out;
  if (out === "" || /^0(?:\.0*)?$/.test(out)) return "0";
  return sign + out;
}
export function exactDecimalEqual(a: unknown,b: unknown): boolean {
  const x=decimalCanonical(a), y=decimalCanonical(b); return x !== null && y !== null && x===y;
}
export function hashEqual(chain: string,a: unknown,b: unknown): boolean {
  if (typeof a!=="string" || typeof b!=="string" || !a || !b) return false;
  return chain==="solana" ? a===b : a.toLowerCase()===b.toLowerCase();
}
export function routeIdentity(cycleType: string, legs: Row[]): {ok:boolean; checks: Row[]} {
  const expected=ROUTES[cycleType];
  if (!expected || legs.length!==3) return {ok:false,checks:[]};
  const ordered=[...legs].sort((a,b)=>Number(a.leg_number)-Number(b.leg_number));
  const checks=ordered.map((l,i)=>{
    const [fc,fa,tc,ta,provider]=expected[i];
    const from=ASSETS[fa as keyof typeof ASSETS], to=ASSETS[ta as keyof typeof ASSETS];
    const providerValue=String(l.quote_provider??"").toLowerCase().replace(/[ _-]/g,"");
    const providerSuffixes=["metis","protocol","router","curve","v2","v3","swapquote","crosschain"];
    const providerOk=providerValue===provider||providerSuffixes.some(suffix=>providerValue===provider+suffix);
    return {leg_id:l.id,leg_number:Number(l.leg_number),ok:Number(l.leg_number)===i+1 && String(l.from_chain).toLowerCase()===fc && String(l.from_asset).toUpperCase()===fa && String(l.from_token_address??"").toLowerCase()===from.address.toLowerCase() && String(l.to_chain).toLowerCase()===tc && String(l.to_asset).toUpperCase()===ta && String(l.to_token_address??"").toLowerCase()===to.address.toLowerCase() && providerOk};
  });
  return {ok:checks.length===3 && checks.every(x=>x.ok),checks};
}
function decimalParts(v: unknown): { coefficient: bigint; scale: number } | null {
  const canonical = decimalCanonical(v);
  if (canonical === null || canonical.startsWith("-")) return null;
  const [whole, fraction = ""] = canonical.split(".");
  try { return { coefficient: BigInt((whole || "0") + fraction), scale: fraction.length }; }
  catch { return null; }
}
export function withinBpsExact(actual: unknown, expected: unknown, toleranceBps = 50): boolean {
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > 10000) return false;
  const a = decimalParts(actual), e = decimalParts(expected);
  if (!a || !e || e.coefficient <= 0n || a.coefficient <= 0n) return false;
  const scale = Math.max(a.scale, e.scale);
  const aa = a.coefficient * (10n ** BigInt(scale - a.scale));
  const ee = e.coefficient * (10n ** BigInt(scale - e.scale));
  const diff = aa >= ee ? aa - ee : ee - aa;
  return diff * 10000n <= ee * BigInt(toleranceBps);
}
export function sameChainSettlementMatches(leg: Row, rows: Row[]): {ok:boolean; reason:string; matched:Row|null} {
  const expectedHash=leg.tx_hash ?? leg.source_tx_hash;
  if (!expectedHash) return {ok:false,reason:"EXPECTED_LEG_TX_HASH_MISSING",matched:null};
  const chain=String(leg.from_chain).toLowerCase();
  const matches=rows.filter(s=>String(s.cycle_id)===String(leg.cycle_id) && String(s.leg_id)===String(leg.id) && String(s.chain).toLowerCase()===chain && hashEqual(chain,s.tx_hash,expectedHash));
  if (matches.length!==1) return {ok:false,reason:matches.length===0?"EXACT_SETTLEMENT_NOT_FOUND":"DUPLICATE_EXACT_SETTLEMENT_RECORDS",matched:null};
  const s=matches[0];
  const tolerance=Number(s.amount_tolerance_bps);
  const toleranceOk=Number.isInteger(tolerance)&&tolerance>=0&&tolerance<=50;
  const ok=s.chain_confirmed===true && Number(s.confirmations)>0 && String(s.reconciliation_status).toLowerCase()==="matched" && toleranceOk && exactDecimalEqual(s.expected_input,leg.input_amount) && exactDecimalEqual(s.expected_output,leg.output_amount) && withinBpsExact(s.actual_input,leg.input_amount,50) && withinBpsExact(s.actual_output,leg.output_amount,50);
  return {ok,reason:ok?"EXACT_SETTLEMENT_MATCHED_WITHIN_WRITER_50_BPS_POLICY":"SETTLEMENT_AMOUNT_OR_FINALITY_MISMATCH",matched:ok?s:null};
}
export function uniqueGasEvidence(expectedHashes:string[], fees:Row[], expectedChainByHash:Record<string,string>={}): {ok:boolean;totalUsd:number|null;reasons:string[]} {
  const reasons:string[]=[]; const expected=[...expectedHashes];
  if (!expected.length) reasons.push("NO_EXPECTED_TX_HASHES");
  let total=0;
  for (const h of expected) {
    const expectedChain=expectedChainByHash[h.toLowerCase()]??expectedChainByHash[h]??null;
    const rows=fees.filter(f=>expectedChain && hashEqual(expectedChain,String(f.transaction_hash??""),h) &&
      String(f.fee_category??"").toLowerCase()==="other_execution_fee" &&
      String(f.fee_asset??"").toUpperCase()===(expectedChain==="solana"?"SOL":"ETH") &&
      String(f.evidence_source??"")===(expectedChain==="solana"?"solana_rpc_transaction_meta":"robinhood_receipt_and_logs") &&
      String(f.verification_status).toLowerCase()==="verified" &&
      String(f.verification_method??"")==="FINALIZED_RECEIPT_GAS_RECALCULATION_PLUS_COINBASE_TRANSACTION_MINUTE_CANDLE");
    if (rows.length!==1) { reasons.push(rows.length===0?`GAS_EVIDENCE_MISSING:${h}`:`DUPLICATE_GAS_EVIDENCE:${h}`); continue; }
    const f=rows[0];
    const expectedAsset=expectedChain==="solana"?"SOL":expectedChain==="robinhood"?"ETH":null;
    const ref=String(f.evidence_reference??"");
    const refOk=expectedChain==="solana"?/^(solana|sol):[a-z0-9]+@\d+$/.test(ref):/^(robinhood|robinhood_chain|rh|4663):0x[0-9a-f]{64}@\d+$/.test(ref);
    const valuationOk=String(f.valuation_source??"").includes(expectedAsset==="SOL"?"SOL-USD":"ETH-USD") && String(f.valuation_source??"").includes("Coinbase Exchange");
    if (!expectedAsset || String(f.fee_asset).toUpperCase()!==expectedAsset || !(Number(f.fee_amount)>0) || !(Number(f.fee_value_usd)>0) || !valuationOk || !refOk || !f.verified_at || !f.evidence_digest || !/^[0-9a-f]{64}$/i.test(String(f.evidence_digest))) reasons.push(`INVALID_GAS_EVIDENCE:${h}`);
    else total+=Number(f.fee_value_usd);
  }
  return {ok:reasons.length===0,totalUsd:reasons.length===0?total:null,reasons};
}

export function relayFeeEvidenceMatchesWriter(row: Row, leg: Row): boolean {
  let d: Row;
  try { d = typeof row.evidence_reference === "string" ? JSON.parse(row.evidence_reference) : row.evidence_reference; }
  catch { return false; }
  if (!d || typeof d !== "object") return false;
  const sourceHash = leg.source_tx_hash ?? leg.tx_hash;
  const destinationHash = leg.destination_tx_hash;
  const originCurrency = d.route_actual_origin_input?.currency ?? {};
  const feeCurrency = d.fee_currency ?? {};
  return String(row.cycle_id) === String(leg.cycle_id) && String(row.leg_id) === String(leg.id) &&
    String(row.fee_category).toLowerCase() === "relay_fee" &&
    String(row.verification_status).toLowerCase() === "verified" &&
    String(row.evidence_source) === "relay_requests_v3_authenticated_api" &&
    String(row.verification_method) === "RELAY_REQUESTS_V3_ACTUAL_PLATFORM_FEE_SUCCESS_AND_BOTH_TX_HASHES_MATCH" &&
    hashEqual(String(leg.to_chain).toLowerCase(), row.transaction_hash, destinationHash) &&
    hashEqual(String(leg.from_chain).toLowerCase(), d.source_tx_hash, sourceHash) &&
    hashEqual(String(leg.to_chain).toLowerCase(), d.destination_tx_hash, destinationHash) &&
    d.payer_attribution_complete === true &&
    d.fee_debit_reconciliation_status === "VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA" &&
    d.fee_debit_in_round_trip_balance_delta === "VERIFIED" &&
    !!originCurrency.address && String(feeCurrency.address ?? "").toLowerCase() === String(originCurrency.address).toLowerCase() &&
    Number(feeCurrency.chainId) === Number(originCurrency.chainId) &&
    exactDecimalEqual(row.fee_amount, d.platform_fee_amount) &&
    exactDecimalEqual(row.fee_value_usd, d.platform_fee_usd) &&
    String(row.fee_asset).toUpperCase() === String(feeCurrency.symbol ?? "UNKNOWN").toUpperCase();
}

export function exactFeeCardinality(fees:Row[], leg:Row, required:string[]): {ok:boolean;reason:string} {
  const relevant=fees.filter(f=>String(f.cycle_id)===String(leg.cycle_id)&&String(f.leg_id)===String(leg.id)&&required.includes(String(f.fee_category).toLowerCase()));
  for (const category of required) {
    const rows=relevant.filter(f=>String(f.fee_category).toLowerCase()===category);
    if(rows.length!==1) return {ok:false,reason:rows.length===0?`FEE_MISSING:${category}`:`DUPLICATE_FEE:${category}`};
    const f=rows[0];
    if(String(f.verification_status).toLowerCase()!=="verified" || !f.transaction_hash || !f.evidence_reference || !/^[0-9a-f]{64}$/i.test(String(f.evidence_digest??"")) || !f.valuation_source || !f.verification_method || !f.verified_at || !(Number(f.fee_amount)>=0) || !(Number(f.fee_value_usd)>=0)) return {ok:false,reason:`INVALID_FEE_EVIDENCE:${category}`};
    if(!hashEqual(String(leg.from_chain).toLowerCase(),f.transaction_hash,leg.tx_hash)) return {ok:false,reason:`FEE_TX_HASH_MISMATCH:${category}`};
  }
  if(relevant.length!==required.length) return {ok:false,reason:"UNEXPECTED_OR_DUPLICATE_PROVIDER_FEE_ROWS"};
  return {ok:true,reason:"EXACT_FEE_CARDINALITY_VERIFIED"};
}



/** SHA-256 of canonical persisted evidence_reference JSON (object keys sorted recursively).
 * The digest binds the stored payload, not a caller-provided transaction hash.
 */
function canonicalEvidenceValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalEvidenceValue).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${canonicalEvidenceValue(obj[k])}`).join(",")}}`;
}
export async function persistedEvidenceDigest(reference: unknown): Promise<string> {
  const parsed = typeof reference === "string" ? JSON.parse(reference) : reference;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_PERSISTED_EVIDENCE_REFERENCE");
  const bytes = new TextEncoder().encode(canonicalEvidenceValue(parsed));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}
async function persistedEvidenceDigestMatches(reference: unknown, digest: unknown): Promise<boolean> {
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/i.test(digest)) return false;
  try { return (await persistedEvidenceDigest(reference)) === digest.toLowerCase(); } catch { return false; }
}

/**
 * DFlow applicability is a separate, persisted, per-leg attestation. A missing
 * row, unknown result, incomplete scan, failed tx or unfinalized receipt blocks.
 */
export async function dflowApplicabilityEvidence(rows: Row[], leg: Row): Promise<Row> {
  // Count all attestations for this cycle/leg, including conflicting transaction hashes.
  const matches = rows.filter(r => String(r.cycle_id) === String(leg.cycle_id) &&
    String(r.leg_id) === String(leg.id));
  if (matches.length !== 1) return { ok:false, applicability_proven:false, status:matches.length ? 'DUPLICATE_DFLOW_APPLICABILITY_RECORDS' : 'DFLOW_APPLICABILITY_RECORD_MISSING', row_count:matches.length };
  const r = matches[0];
  const expectedHash = String(leg.tx_hash ?? leg.source_tx_hash ?? '');
  if (!expectedHash || String(r.transaction_hash ?? '') !== expectedHash)
    return { ok:false, applicability_proven:false, status:'DFLOW_APPLICABILITY_TRANSACTION_HASH_MISMATCH', row_count:1 };
  const digestOk = await persistedEvidenceDigestMatches(r.evidence_reference, r.evidence_digest);
  const reference = (() => { try { return typeof r.evidence_reference === 'string' ? JSON.parse(r.evidence_reference) : r.evidence_reference; } catch { return null; } })();
  const applicability = String(r.applicability).toLowerCase();
  // Unknown remains an explicit blocking state while evidence is incomplete or pending.
  if (applicability === 'unknown') {
    const integrityOk = digestOk && !!reference && typeof reference === 'object' &&
      !Array.isArray(reference) && reference.transaction_hash === r.transaction_hash;
    return { ok:false, applicability_proven:false, applicability:'unknown',
      status:integrityOk ? 'DFLOW_APPLICABILITY_UNKNOWN' : 'DFLOW_APPLICABILITY_EVIDENCE_INVALID' };
  }
  const verified = String(r.verification_status).toLowerCase() === 'verified' && !!r.verified_at && !!r.verification_method;
  const receiptOk = reference && reference.finalized === true && reference.transaction_success === true &&
    reference.transaction_hash === r.transaction_hash && reference.scan_complete === true &&
    reference.scan_scope === 'ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS' &&
    Number.isInteger(reference.scanned_instruction_count) && reference.scanned_instruction_count >= 0 &&
    Number.isInteger(reference.dflow_invocation_count) && reference.dflow_invocation_count >= 0;
  if (!digestOk || !verified || !receiptOk) return { ok:false, applicability_proven:false, status:'DFLOW_APPLICABILITY_EVIDENCE_INVALID' };
  if (applicability === 'expected') {
    if (reference.dflow_invocation_count < 1) return { ok:false, applicability_proven:false, status:'EXPECTED_DFLOW_INVOCATION_NOT_PROVEN' };
    return { ok:true, applicability_proven:true, applicability:'expected', status:'DFLOW_EXPECTED' };
  }
  if (applicability === 'not_applicable') {
    if (reference.dflow_invocation_count !== 0 || reference.no_dflow_invocation_proven !== true) return { ok:false, applicability_proven:false, status:'NOT_APPLICABLE_SCAN_CONTRADICTS_RECEIPT' };
    return { ok:true, applicability_proven:true, applicability:'not_applicable', status:'DFLOW_NOT_APPLICABLE_FINALIZED_COMPLETE_SCAN' };
  }
  return { ok:false, applicability_proven:false, applicability:'unknown', status:'DFLOW_APPLICABILITY_UNKNOWN' };
}

/**
 * DFlow TransferFee is distinct from provider fees. A present row passes only
 * when its finalized receipt, action, FeeEvent and SPL transfer agree and its
 * payer debit is independently reconciled into the boundary delta.
 */
function dflowDecimalFromRaw(raw: unknown, decimals: unknown): string | null {
  const value = String(raw ?? '');
  const places = Number(decimals);
  if (!/^\d+$/.test(value) || !Number.isInteger(places) || places < 0 || places > 18) return null;
  const n = BigInt(value), base = 10n ** BigInt(places);
  const whole = n / base;
  const fraction = (n % base).toString().padStart(places, '0').replace(/0+$/, '');
  return fraction ? whole.toString() + '.' + fraction : whole.toString();
}

export async function dflowTransferFeeEvidence(fees: Row[], leg: Row, applicabilityRows: Row[]): Promise<Row> {
  const applicability = await dflowApplicabilityEvidence(applicabilityRows, leg);
  if (!applicability.ok) return { present:false, ok:false, ...applicability, fee_value_usd:null };
  const rows = fees.filter(f => String(f.cycle_id) === String(leg.cycle_id) && String(f.leg_id) === String(leg.id) && String(f.fee_category).toLowerCase() === 'dflow_transfer_fee');
  if (applicability.applicability === 'not_applicable') {
    return rows.length === 0 ? { present:false, ok:true, ...applicability, fee_value_usd:0 } : { present:true, ok:false, status:'UNEXPECTED_DFLOW_FEE_ROW_FOR_NOT_APPLICABLE_LEG', row_count:rows.length };
  }
  if (rows.length !== 1) return { present:rows.length>0, ok:false, status:rows.length ? 'DUPLICATE_DFLOW_FEE_ROWS' : 'DFLOW_TRANSFER_FEE_EVIDENCE_MISSING', row_count:rows.length };
  const f = rows[0];
  let d: Row;
  try { d = typeof f.evidence_reference === 'string' ? JSON.parse(f.evidence_reference) : f.evidence_reference; }
  catch { return { present:true, ok:false, status:'INVALID_DFLOW_EVIDENCE_REFERENCE' }; }
  if (!d || typeof d !== 'object') return { present:true, ok:false, status:'INVALID_DFLOW_EVIDENCE_REFERENCE' };
  const amountTriple = /^\d+$/.test(String(d.transfer_fee_action_amount_raw ?? '')) && d.transfer_fee_action_amount_raw === d.fee_event_amount_raw && d.fee_event_amount_raw === d.spl_transfer_amount_raw;
  const hash = leg.tx_hash ?? leg.source_tx_hash;
  const rowShape = d.finalized === true && d.transaction_success === true && d.transaction_hash === f.transaction_hash &&
    dflowDecimalFromRaw(d.fee_amount_raw,d.fee_decimals) !== null && exactDecimalEqual(dflowDecimalFromRaw(d.fee_amount_raw,d.fee_decimals),d.fee_amount) &&
    String(f.evidence_source) === 'decoded_protocol_event' && String(f.verification_method) === 'DFLOW_FINALIZED_RECEIPT_TRANSFER_FEE_EVENT_AND_SPL_TRANSFER_MATCH' &&
    hashEqual(String(leg.from_chain ?? '').toLowerCase(), f.transaction_hash, hash) && await persistedEvidenceDigestMatches(f.evidence_reference, f.evidence_digest) && !!f.valuation_source &&
    typeof d.valuation_source === 'string' && d.valuation_source === f.valuation_source &&
    typeof d.valuation_at === 'string' && Number.isFinite(Date.parse(d.valuation_at)) &&
    Number.isFinite(Date.parse(String(f.valuation_at ?? ''))) &&
    Date.parse(String(f.valuation_at)) === Date.parse(d.valuation_at) &&
    String(f.fee_asset ?? '').toLowerCase() === String(d.fee_mint ?? '').toLowerCase() &&
    exactDecimalEqual(f.fee_amount, d.fee_amount) && exactDecimalEqual(f.fee_value_usd, d.fee_value_usd) && amountTriple &&
    d.fee_amount_raw === d.transfer_fee_action_amount_raw && Number.isInteger(d.fee_decimals) && d.fee_decimals >= 0 && d.fee_decimals <= 18 &&
    d.platform_fee_bps === 0 && d.dflow_program_id === 'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH' &&
    d.outer_instruction_program_id === d.dflow_program_id && d.inner_event_program_id === d.dflow_program_id && d.fee_event_discriminator === '494f4e7fb8d50ddc' &&
    d.fee_recipient_authority === d.expected_fee_recipient_authority && d.transfer_authority === d.expected_transfer_authority &&
    d.transfer_source_token_account === d.expected_transfer_source_token_account && d.transfer_fee_action_count === 1 && d.fee_event_count === 1 &&
    d.spl_transfer_match_count === 1 && d.transfer_unique_and_unreused === true && typeof d.fee_token_account === 'string' && d.fee_token_account.length >= 32 &&
    d.fee_event_token_account === d.fee_token_account && d.spl_transfer_destination === d.fee_token_account && typeof d.fee_mint === 'string' &&
    d.fee_event_mint === d.fee_mint && d.spl_transfer_mint === d.fee_mint;
  const debitIncluded = d.fee_debit_reconciliation_status === 'VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA' && d.fee_debit_in_round_trip_balance_delta === 'VERIFIED' && d.fee_is_embedded_in_balance_delta === true;
  const verified = String(f.verification_status).toLowerCase() === 'verified' && !!f.verified_at && debitIncluded;
  return { present:true, ok:rowShape && verified, applicability_proven:true,
    status:!rowShape?'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE':!verified?'DFLOW_PAYER_BALANCE_DELTA_NOT_RECONCILED':'VERIFIED_DFLOW_TRANSFER_FEE_INCLUDED_IN_BOUNDARY_DELTA',
    fee_value_usd:Number.isFinite(Number(f.fee_value_usd))?Number(f.fee_value_usd):null, subtracted_again_usd:0 };
}
