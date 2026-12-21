export type FeeCategory = "swap_fee" | "platform_fee" | "relay_fee" | "other_execution_fee" | "dflow_transfer_fee";
export type EvidenceStatus = "pending" | "verified" | "rejected";

export interface PersistedFeeRow {
  cycle_id: string;
  leg_id: string;
  fee_category: FeeCategory;
  fee_asset: string;
  fee_amount: string;
  fee_value_usd: string;
  transaction_hash: string;
  evidence_source: "decoded_protocol_event";
  evidence_reference: string;
  evidence_digest: string;
  valuation_source: string;
  valuation_at: string;
  verification_status: EvidenceStatus;
  verification_method: string;
  verified_at: string | null;
  observed_at: string;
}

export interface DflowTransferFeeEvidence {
  cycle_id: string;
  leg_id: string;
  transaction_hash: string;
  finalized: true;
  transaction_success: true;
  dflow_program_id: string;
  fee_event_discriminator: string;
  fee_category: "dflow_transfer_fee";
  fee_asset: string;
  fee_mint: string;
  fee_amount: string;
  fee_amount_raw: string;
  fee_decimals: number;
  fee_value_usd: string;
  fee_token_account: string;
  fee_event_token_account: string;
  outer_instruction_program_id: string;
  inner_event_program_id: string;
  fee_recipient_authority: string;
  expected_fee_recipient_authority: string;
  transfer_authority: string;
  expected_transfer_authority: string;
  transfer_source_token_account: string;
  expected_transfer_source_token_account: string;
  transfer_fee_action_count: number;
  fee_event_count: number;
  spl_transfer_match_count: number;
  transfer_unique_and_unreused: boolean;
  spl_transfer_destination: string;
  fee_event_mint: string;
  spl_transfer_mint: string;
  transfer_fee_action_amount_raw: string;
  fee_event_amount_raw: string;
  spl_transfer_amount_raw: string;
  platform_fee_bps: number;
  valuation_source: string;
  valuation_at: string;
  evidence_digest: string;
  observed_at: string;
}

const DFLOW_PROGRAM_ID = "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH";
const FEE_EVENT_DISCRIMINATOR = "494f4e7fb8d50ddc";
const RAW = /^\d+$/;
const HASH = /^[1-9A-HJ-NP-Za-km-z]{32,90}$/;
const SOLANA_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DIGEST = /^[0-9a-f]{64}$/i;

function reject(message: string): never { throw new Error(`DFLOW_FEE_REJECTED:${message}`); }

function decimalFromRaw(raw: string, decimals: number): string {
  const n = BigInt(raw), base = 10n ** BigInt(decimals);
  const whole = n / base;
  const fraction = (n % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * Convert a fully decoded DFlow TransferFee event into the shared fee-row shape.
 * This is a local mapper only: it does not persist, reconcile payer balances,
 * or authorize P&L. The row deliberately remains pending until a separate
 * independent balance-delta verifier proves the fee is already in the boundary.
 */
export function buildDflowFeeRow(e: DflowTransferFeeEvidence): PersistedFeeRow {
  if (e.finalized !== true || e.transaction_success !== true) reject("FINALIZED_SUCCESSFUL_RECEIPT_REQUIRED");
  if (e.dflow_program_id !== DFLOW_PROGRAM_ID || e.outer_instruction_program_id !== DFLOW_PROGRAM_ID || e.inner_event_program_id !== DFLOW_PROGRAM_ID) reject("DFLOW_PROGRAM_ID_MISMATCH");
  if (e.transfer_fee_action_count !== 1 || e.fee_event_count !== 1 || e.spl_transfer_match_count !== 1 || e.transfer_unique_and_unreused !== true) reject("UNIQUE_ACTION_EVENT_TRANSFER_LINK_REQUIRED");
  if (e.fee_recipient_authority !== e.expected_fee_recipient_authority) reject("FEE_RECIPIENT_AUTHORITY_MISMATCH");
  if (e.transfer_authority !== e.expected_transfer_authority) reject("TRANSFER_AUTHORITY_MISMATCH");
  if (e.transfer_source_token_account !== e.expected_transfer_source_token_account) reject("TRANSFER_SOURCE_ACCOUNT_MISMATCH");
  if (e.fee_event_discriminator.toLowerCase() !== FEE_EVENT_DISCRIMINATOR) reject("FEE_EVENT_DISCRIMINATOR_MISMATCH");
  if (!HASH.test(e.transaction_hash)) reject("INVALID_SOLANA_SIGNATURE");
  if (e.fee_category !== "dflow_transfer_fee") reject("DISTINCT_DFLOW_CATEGORY_REQUIRED");
  if (!SOLANA_KEY.test(e.fee_mint) || !SOLANA_KEY.test(e.fee_asset) || e.fee_asset.toLowerCase() !== e.fee_mint.toLowerCase()) reject("FEE_ASSET_MINT_MISMATCH");
  if (!Number.isInteger(e.fee_decimals) || e.fee_decimals < 0 || e.fee_decimals > 18) reject("INVALID_FEE_DECIMALS");
  if (!RAW.test(e.fee_amount_raw) || BigInt(e.fee_amount_raw) <= 0n) reject("INVALID_RAW_FEE_AMOUNT");
  if (decimalFromRaw(e.fee_amount_raw, e.fee_decimals) !== e.fee_amount) reject("RAW_DISPLAY_AMOUNT_MISMATCH");
  if (!RAW.test(e.transfer_fee_action_amount_raw) || e.transfer_fee_action_amount_raw !== e.fee_amount_raw) reject("OUTER_ACTION_AMOUNT_MISMATCH");
  if (!RAW.test(e.fee_event_amount_raw) || e.fee_event_amount_raw !== e.fee_amount_raw) reject("FEE_EVENT_AMOUNT_MISMATCH");
  if (!RAW.test(e.spl_transfer_amount_raw) || e.spl_transfer_amount_raw !== e.fee_amount_raw) reject("SPL_TRANSFER_AMOUNT_MISMATCH");
  if (!SOLANA_KEY.test(e.fee_token_account) || !SOLANA_KEY.test(e.fee_event_token_account) || !SOLANA_KEY.test(e.spl_transfer_destination) || e.fee_event_token_account !== e.fee_token_account || e.spl_transfer_destination !== e.fee_token_account) reject("FEE_RECIPIENT_ACCOUNT_MISMATCH");
  if (!SOLANA_KEY.test(e.fee_recipient_authority) || !SOLANA_KEY.test(e.expected_fee_recipient_authority) || !SOLANA_KEY.test(e.transfer_authority) || !SOLANA_KEY.test(e.expected_transfer_authority) || !SOLANA_KEY.test(e.transfer_source_token_account) || !SOLANA_KEY.test(e.expected_transfer_source_token_account)) reject("INVALID_DFLOW_AUTHORITY_OR_SOURCE_ACCOUNT");
  if (e.fee_event_mint !== e.fee_mint || e.spl_transfer_mint !== e.fee_mint) reject("FEE_MINT_MISMATCH");
  if (e.platform_fee_bps !== 0) reject("NOT_A_ZERO_PLATFORM_FEE_BPS_TRANSFER_FEE_CASE");
  if (!Number.isFinite(Number(e.fee_value_usd)) || Number(e.fee_value_usd) <= 0) reject("INDEPENDENT_USD_VALUATION_REQUIRED");
  if (!e.valuation_source.trim()) reject("VALUATION_SOURCE_REQUIRED");
  if (!e.valuation_at || !Number.isFinite(Date.parse(e.valuation_at))) reject("VALID_VALUATION_TIMESTAMP_REQUIRED");
  if (!DIGEST.test(e.evidence_digest)) reject("PROVENANCE_DIGEST_REQUIRED");
  if (!e.cycle_id || !e.leg_id || !e.observed_at || !Number.isFinite(Date.parse(e.observed_at))) reject("CYCLE_LEG_AND_OBSERVED_AT_REQUIRED");

  const reference = {
    provider: "dflow",
    classification: "DFLOW_TRANSFER_FEE_NOT_PLATFORM_FEE_BPS",
    transaction_hash: e.transaction_hash,
    finalized: true,
    transaction_success: true,
    fee_amount_raw: e.fee_amount_raw,
    fee_decimals: e.fee_decimals,
    dflow_program_id: e.dflow_program_id,
    outer_instruction_program_id: e.outer_instruction_program_id,
    inner_event_program_id: e.inner_event_program_id,
    fee_event_discriminator: e.fee_event_discriminator,
    fee_recipient_authority: e.fee_recipient_authority,
    expected_fee_recipient_authority: e.expected_fee_recipient_authority,
    transfer_authority: e.transfer_authority,
    expected_transfer_authority: e.expected_transfer_authority,
    transfer_source_token_account: e.transfer_source_token_account,
    expected_transfer_source_token_account: e.expected_transfer_source_token_account,
    fee_category: "dflow_transfer_fee",
    fee_amount: e.fee_amount,
    fee_value_usd: e.fee_value_usd,
    valuation_source: e.valuation_source,
    valuation_at: e.valuation_at,
    fee_mint: e.fee_mint,
    fee_token_account: e.fee_token_account,
    fee_event_token_account: e.fee_event_token_account,
    transfer_fee_action_count: e.transfer_fee_action_count,
    fee_event_count: e.fee_event_count,
    spl_transfer_match_count: e.spl_transfer_match_count,
    transfer_unique_and_unreused: e.transfer_unique_and_unreused,
    spl_transfer_destination: e.spl_transfer_destination,
    fee_event_mint: e.fee_event_mint,
    spl_transfer_mint: e.spl_transfer_mint,
    transfer_fee_action_amount_raw: e.transfer_fee_action_amount_raw,
    fee_event_amount_raw: e.fee_event_amount_raw,
    spl_transfer_amount_raw: e.spl_transfer_amount_raw,
    platform_fee_bps: 0,
    fee_debit_reconciliation_status: "PENDING_INDEPENDENT_BALANCE_DELTA_RECONCILIATION",
    fee_debit_in_round_trip_balance_delta: "PENDING",
    fee_is_embedded_in_balance_delta: false,
  };

  return {
    cycle_id: e.cycle_id,
    leg_id: e.leg_id,
    fee_category: "dflow_transfer_fee",
    fee_asset: e.fee_asset,
    fee_amount: e.fee_amount,
    fee_value_usd: e.fee_value_usd,
    transaction_hash: e.transaction_hash,
    evidence_source: "decoded_protocol_event",
    evidence_reference: JSON.stringify(reference),
    evidence_digest: e.evidence_digest.toLowerCase(),
    valuation_source: e.valuation_source,
    valuation_at: e.valuation_at,
    verification_status: "pending",
    verification_method: "DFLOW_FINALIZED_RECEIPT_TRANSFER_FEE_EVENT_AND_SPL_TRANSFER_MATCH",
    verified_at: null,
    observed_at: e.observed_at,
  };
}

export const dflowContractConstants = { DFLOW_PROGRAM_ID, FEE_EVENT_DISCRIMINATOR } as const;


export interface DflowApplicabilityEvidence {
  cycle_id: string;
  leg_id: string;
  transaction_hash: string;
  finalized: true;
  transaction_success: true;
  scan_complete: true;
  scanned_instruction_count: number;
  dflow_invocation_count: number;
  no_dflow_invocation_proven: boolean;
  applicability: 'expected' | 'not_applicable';
  evidence_source: 'solana_rpc_transaction_meta';
  evidence_reference: string;
  evidence_digest: string;
  verification_method: string;
  observed_at: string;
}

/** Build a read-model payload for a separately persisted applicability attestation. */
export function buildDflowApplicabilityRow(e: DflowApplicabilityEvidence) {
  if (!e.cycle_id || !e.leg_id || !HASH.test(e.transaction_hash)) reject('APPLICABILITY_CYCLE_LEG_AND_SIGNATURE_REQUIRED');
  if (e.finalized !== true || e.transaction_success !== true || e.scan_complete !== true) reject('COMPLETE_FINALIZED_SUCCESSFUL_SCAN_REQUIRED');
  if (!Number.isInteger(e.scanned_instruction_count) || e.scanned_instruction_count < 0 || !Number.isInteger(e.dflow_invocation_count) || e.dflow_invocation_count < 0) reject('INVALID_INSTRUCTION_SCAN_COUNTS');
  if (e.applicability === 'not_applicable' && (e.dflow_invocation_count !== 0 || e.no_dflow_invocation_proven !== true)) reject('NOT_APPLICABLE_REQUIRES_ZERO_INVOCATIONS');
  if (e.applicability === 'expected' && e.dflow_invocation_count < 1) reject('EXPECTED_REQUIRES_DFLOW_INVOCATION');
  if (!DIGEST.test(e.evidence_digest) || !e.verification_method.trim() || !Number.isFinite(Date.parse(e.observed_at))) reject('APPLICABILITY_PROVENANCE_REQUIRED');
  const reference = {
    transaction_hash:e.transaction_hash, finalized:true, transaction_success:true, scan_complete:true,
    scanned_instruction_count:e.scanned_instruction_count, dflow_invocation_count:e.dflow_invocation_count,
    no_dflow_invocation_proven:e.no_dflow_invocation_proven,
    scan_scope:'ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS',
  };
  return {
    cycle_id:e.cycle_id, leg_id:e.leg_id, transaction_hash:e.transaction_hash,
    applicability:e.applicability, evidence_source:e.evidence_source,
    evidence_reference:JSON.stringify(reference), evidence_digest:e.evidence_digest.toLowerCase(),
    verification_status:'verified', verification_method:e.verification_method,
    verified_at:e.observed_at, observed_at:e.observed_at,
  };
}
