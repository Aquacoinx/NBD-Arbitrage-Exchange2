import assert from 'node:assert/strict';
import { buildDflowFeeRow, buildDflowApplicabilityRow, dflowContractConstants } from './fee-contract.ts';
const base = {
  cycle_id:'cycle-1', leg_id:'leg-1', transaction_hash:'5K1hmuzpsT7yxevXyAujEawqwS14gk5k2P53q5ntcWsCtnH41cdg3BDr6FBwtBAA4WhwsBWy9atDB2wJZAKs8un',
  finalized:true, transaction_success:true, dflow_program_id:dflowContractConstants.DFLOW_PROGRAM_ID,
  fee_event_discriminator:dflowContractConstants.FEE_EVENT_DISCRIMINATOR, fee_category:'dflow_transfer_fee',
  fee_asset:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', fee_mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  fee_amount:'1', fee_amount_raw:'1000000', fee_decimals:6, fee_value_usd:'1.00',
  fee_token_account:'9PnYDCTJ5B4mJJMPvjCZ97L6ZBcti48CYgxv5QU1mV5G', fee_event_token_account:'9PnYDCTJ5B4mJJMPvjCZ97L6ZBcti48CYgxv5QU1mV5G',
  outer_instruction_program_id:'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH', inner_event_program_id:'DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH',
  fee_recipient_authority:'11111111111111111111111111111111', expected_fee_recipient_authority:'11111111111111111111111111111111', transfer_authority:'6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY', expected_transfer_authority:'6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY',
  transfer_source_token_account:'GWDSsULGJ6BNJQPVJyoMcAeQbXJSVKPVDZ3TJsNn5G8A', expected_transfer_source_token_account:'GWDSsULGJ6BNJQPVJyoMcAeQbXJSVKPVDZ3TJsNn5G8A', transfer_fee_action_count:1, fee_event_count:1, spl_transfer_match_count:1, transfer_unique_and_unreused:true,
  spl_transfer_destination:'9PnYDCTJ5B4mJJMPvjCZ97L6ZBcti48CYgxv5QU1mV5G', fee_event_mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  spl_transfer_mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', transfer_fee_action_amount_raw:'1000000', fee_event_amount_raw:'1000000',
  spl_transfer_amount_raw:'1000000', platform_fee_bps:0, valuation_source:'independent USDC/USD historical valuation',
  evidence_digest:'a'.repeat(64), valuation_at:'2026-12-18T23:59:00.000Z', observed_at:'2026-12-19T00:00:00.000Z'
};
const row=buildDflowFeeRow(base);
const app=buildDflowApplicabilityRow({cycle_id:'cycle-1',leg_id:'leg-1',transaction_hash:base.transaction_hash,finalized:true,transaction_success:true,scan_complete:true,scanned_instruction_count:4,dflow_invocation_count:0,no_dflow_invocation_proven:true,applicability:'not_applicable',evidence_source:'solana_rpc_transaction_meta',evidence_reference:'{}',evidence_digest:'b'.repeat(64),verification_method:'FINALIZED_COMPLETE_INSTRUCTION_SCAN',observed_at:'2026-12-19T00:00:00.000Z'});
assert.equal(app.applicability,'not_applicable');
assert.equal(JSON.parse(app.evidence_reference).scan_complete,true);
assert.throws(()=>buildDflowApplicabilityRow({cycle_id:'cycle-1',leg_id:'leg-1',transaction_hash:base.transaction_hash,finalized:true,transaction_success:true,scan_complete:true,scanned_instruction_count:4,dflow_invocation_count:1,no_dflow_invocation_proven:true,applicability:'not_applicable',evidence_source:'solana_rpc_transaction_meta',evidence_reference:'{}',evidence_digest:'b'.repeat(64),verification_method:'FINALIZED_COMPLETE_INSTRUCTION_SCAN',observed_at:'2026-12-19T00:00:00.000Z'}),/DFLOW_FEE_REJECTED/);
assert.equal(row.fee_category,'dflow_transfer_fee');
assert.equal(row.valuation_at,base.valuation_at);
assert.equal(JSON.parse(row.evidence_reference).valuation_at,base.valuation_at);
assert.throws(()=>buildDflowFeeRow({...base,valuation_at:'invalid'}),/VALID_VALUATION_TIMESTAMP_REQUIRED/);
assert.equal(row.verification_status,'pending');
assert.equal(row.verified_at,null);
assert.equal(row.evidence_source,'decoded_protocol_event');
const detail=JSON.parse(row.evidence_reference);
assert.equal(detail.classification,'DFLOW_TRANSFER_FEE_NOT_PLATFORM_FEE_BPS');
assert.equal(detail.finalized,true);
assert.equal(detail.transaction_success,true);
assert.equal(detail.fee_amount_raw,'1000000');
assert.equal(detail.fee_decimals,6);
assert.equal(detail.platform_fee_bps,0);
assert.equal(detail.fee_debit_reconciliation_status,'PENDING_INDEPENDENT_BALANCE_DELTA_RECONCILIATION');
for (const [field,value] of [
  ['platform_fee_bps',25],['transfer_fee_action_count',2],['fee_recipient_authority','wrong'],['transfer_authority','wrong'],['transfer_source_token_account','wrong'],['transfer_unique_and_unreused',false],['transfer_fee_action_amount_raw','999999'],['fee_event_amount_raw','999999'],['spl_transfer_amount_raw','999999'],
  ['fee_event_token_account','wrong'],['spl_transfer_mint','wrong'],['fee_event_discriminator','0000000000000000'],['finalized',false],['transaction_success',false]
]) assert.throws(()=>buildDflowFeeRow({...base,[field]:value}),/DFLOW_FEE_REJECTED/);
console.log('PASS: 21 DFlow shared fee-contract assertions.');
