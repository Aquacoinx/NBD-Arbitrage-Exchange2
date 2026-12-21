import assert from 'node:assert/strict';
import { dflowTransferFeeEvidence, dflowApplicabilityEvidence, persistedEvidenceDigest, exactDecimalEqual, withinBpsExact } from './audit-core.ts';

const leg = { id: 'leg-dflow', cycle_id: 'cycle-1', from_chain: 'solana', tx_hash: '5K1hmuzpsT7yxevXyAujEawqwS14gk5k2P53q5ntcWsCtnH41cdg3BDr6FBwtBAA4WhwsBWy9atDB2wJZAKs8un' };
const detail = {
  finalized:true, transaction_success:true, transaction_hash:leg.tx_hash, fee_amount_raw:'1000000', fee_decimals:6,
  transfer_fee_action_amount_raw: '1000000', fee_event_amount_raw: '1000000', spl_transfer_amount_raw: '1000000',
  platform_fee_bps: 0, transfer_fee_action_count:1, fee_event_count:1, spl_transfer_match_count:1, transfer_unique_and_unreused:true,
  dflow_program_id:'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH', outer_instruction_program_id:'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH', inner_event_program_id:'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH', fee_event_discriminator:'494f4e7fb8d50ddc',
  fee_recipient_authority:'fee-authority', expected_fee_recipient_authority:'fee-authority', transfer_authority:'transfer-authority', expected_transfer_authority:'transfer-authority', transfer_source_token_account:'source-token-account', expected_transfer_source_token_account:'source-token-account', fee_amount: '1.000000', fee_value_usd: '1.00',
  fee_token_account: '9PnYDCTJ5B4mJJMPvjCZ97L6ZBcti48CYgxv5QU1mV5G',
  fee_event_token_account: '9PnYDCTJ5B4mJJMPvjCZ97L6ZBcti48CYgxv5QU1mV5G',
  spl_transfer_destination: '9PnYDCTJ5B4mJJMPvjCZ97L6ZBcti48CYgxv5QU1mV5G',
  fee_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  fee_event_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  spl_transfer_mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  valuation_source:'independent historical USDC USD valuation',
  valuation_at:'2026-12-18T23:59:00.000Z',
  fee_debit_reconciliation_status: 'VERIFIED_INCLUDED_IN_ROUND_TRIP_BALANCE_DELTA',
  fee_debit_in_round_trip_balance_delta: 'VERIFIED', fee_is_embedded_in_balance_delta: true
};
const applicability = [{cycle_id:'cycle-1',leg_id:'leg-dflow',transaction_hash:leg.tx_hash,applicability:'expected',verification_status:'verified',verified_at:'2026-12-19T00:00:00Z',verification_method:'FINALIZED_COMPLETE_INSTRUCTION_SCAN',evidence_digest:'c'.repeat(64),evidence_reference:JSON.stringify({transaction_hash:leg.tx_hash,finalized:true,transaction_success:true,scan_complete:true,scanned_instruction_count:4,dflow_invocation_count:1,no_dflow_invocation_proven:false,scan_scope:'ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS'})}];
const notApplicable = [{...applicability[0],applicability:'not_applicable',evidence_reference:JSON.stringify({transaction_hash:leg.tx_hash,finalized:true,transaction_success:true,scan_complete:true,scanned_instruction_count:4,dflow_invocation_count:0,no_dflow_invocation_proven:true,scan_scope:'ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS'})}];
const row = {
  cycle_id: 'cycle-1', leg_id: 'leg-dflow', fee_category: 'dflow_transfer_fee', fee_asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  fee_amount: '1.000000', fee_value_usd: '1.00', transaction_hash: leg.tx_hash,
  evidence_source: 'decoded_protocol_event', evidence_reference: JSON.stringify(detail), evidence_digest: 'a'.repeat(64),
  valuation_source: 'independent historical USDC USD valuation', valuation_at: detail.valuation_at, verification_status: 'verified',
  verification_method: 'DFLOW_FINALIZED_RECEIPT_TRANSFER_FEE_EVENT_AND_SPL_TRANSFER_MATCH', verified_at: '2026-12-19T00:00:00Z'
};

// Digests bind the canonical persisted JSON payload, not just a 64-hex token.
applicability[0].evidence_digest = await persistedEvidenceDigest(applicability[0].evidence_reference);
notApplicable[0].evidence_digest = await persistedEvidenceDigest(notApplicable[0].evidence_reference);
row.evidence_digest = await persistedEvidenceDigest(row.evidence_reference);

assert.equal(exactDecimalEqual('1.000000', '1'), true);
assert.equal(withinBpsExact('1.004', '1', 50), true);
assert.equal((await dflowApplicabilityEvidence([],leg)).status,'DFLOW_APPLICABILITY_RECORD_MISSING');
assert.equal((await dflowApplicabilityEvidence(applicability,leg)).applicability,'expected');
assert.equal((await dflowApplicabilityEvidence([
  applicability[0],
  {...applicability[0],transaction_hash:'stale-conflicting-transaction-hash'}
],leg)).status,'DUPLICATE_DFLOW_APPLICABILITY_RECORDS','conflicting hash attestations must not be ignored');
const unknownReference = JSON.stringify({transaction_hash:leg.tx_hash,finalized:false,transaction_success:true,scan_complete:false});
const unknownPending = {...applicability[0],applicability:'unknown',verification_status:'pending',verified_at:null,
  evidence_reference:unknownReference,evidence_digest:await persistedEvidenceDigest(unknownReference)};
assert.equal((await dflowApplicabilityEvidence([unknownPending],leg)).status,'DFLOW_APPLICABILITY_UNKNOWN','incomplete pending applicability remains explicitly unknown');
assert.equal((await dflowApplicabilityEvidence(notApplicable,leg)).applicability,'not_applicable');
assert.equal((await dflowApplicabilityEvidence([{...applicability[0],applicability:'unknown'}],leg)).ok,false);
assert.equal((await dflowApplicabilityEvidence([{...applicability[0],evidence_reference:JSON.stringify({...JSON.parse(applicability[0].evidence_reference),scan_complete:false})}],leg)).ok,false);
assert.equal((await dflowTransferFeeEvidence([],leg,applicability)).status,'DFLOW_TRANSFER_FEE_EVIDENCE_MISSING');
assert.equal((await dflowTransferFeeEvidence([],leg,notApplicable)).ok,true,'complete finalized scan proves non-applicability');
assert.equal((await dflowTransferFeeEvidence([row],leg,applicability)).ok,true,'exact DFlow evidence plus payer debit reconciliation passes');
assert.equal((await dflowTransferFeeEvidence([{...row,verification_status:'pending',verified_at:null}],leg,applicability)).status,'DFLOW_PAYER_BALANCE_DELTA_NOT_RECONCILED');
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,spl_transfer_amount_raw:'999999'})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE');
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,fee_amount_raw:'999999'})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','raw amount must convert exactly using persisted decimals');
assert.equal((await dflowTransferFeeEvidence([row,row],leg,applicability)).status,'DUPLICATE_DFLOW_FEE_ROWS');
assert.equal((await dflowTransferFeeEvidence([{...row,fee_category:'platform_fee'}],leg,applicability)).status,'DFLOW_TRANSFER_FEE_EVIDENCE_MISSING','DFlow is not silently mapped to platform_fee');
// Explicit acceptance coverage for finalized receipt, successful execution, mint and account linkage.
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,finalized:false})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','unfinalized receipt must reject');
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,transaction_success:false})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','failed transaction must reject');
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,spl_transfer_mint:'So11111111111111111111111111111111111111112'})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','wrong SPL transfer mint must reject');
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,fee_event_token_account:'11111111111111111111111111111111'})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','wrong event recipient account must reject');
assert.equal((await dflowTransferFeeEvidence([{...row,evidence_reference:JSON.stringify({...detail,spl_transfer_destination:'11111111111111111111111111111111'})}],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','wrong transfer destination must reject');
assert.equal((await dflowApplicabilityEvidence([{...applicability[0],evidence_digest:'not-a-sha256'}],leg)).ok,false,'malformed applicability digest must reject');
// Tampering with either the payload or digest must invalidate the persisted attestation.
const tamperedApp = {...applicability[0], evidence_reference:JSON.stringify({...JSON.parse(applicability[0].evidence_reference),scanned_instruction_count:99})};
assert.equal(((await dflowApplicabilityEvidence([tamperedApp],leg))).ok,false,'applicability payload tampering must reject when digest is unchanged');
assert.equal(((await dflowApplicabilityEvidence([{...applicability[0],evidence_digest:'d'.repeat(64)}],leg))).ok,false,'applicability digest substitution must reject');
const tamperedFee = {...row,evidence_reference:JSON.stringify({...detail,fee_value_usd:'999.00'})};
assert.equal(((await dflowTransferFeeEvidence([tamperedFee],leg,applicability))).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','fee payload tampering must reject when digest is unchanged');
const invalidValuationReference = JSON.stringify({...detail,valuation_at:'invalid'});
const invalidValuationRow = {...row,evidence_reference:invalidValuationReference,
  evidence_digest:await persistedEvidenceDigest(invalidValuationReference)};
assert.equal((await dflowTransferFeeEvidence([invalidValuationRow],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','invalid valuation timestamp must reject even with a matching digest');
const changedValuationReference = JSON.stringify({...detail,valuation_at:'2026-12-19T00:00:00.000Z'});
const changedValuationRow = {...row,evidence_reference:changedValuationReference};
assert.equal((await dflowTransferFeeEvidence([changedValuationRow],leg,applicability)).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','changing valuation_at without recomputing the persisted evidence digest must reject');
assert.equal(((await dflowTransferFeeEvidence([{...row,evidence_digest:'e'.repeat(64)}],leg,applicability))).status,'INVALID_DFLOW_TRANSFER_FEE_EVIDENCE','fee digest substitution must reject');
console.log('PASS: 27 v21 DFlow applicability, payload-digest binding and accounting assertions.');
