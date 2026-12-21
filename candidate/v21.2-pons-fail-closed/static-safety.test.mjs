import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
const dflowSql = readFileSync(new URL('./20261219_add_dflow_transfer_fee_category.sql', import.meta.url), 'utf8');
assert.equal(source.includes('/functions/v1/pons-v2-fee-verification-pipeline'), false, 'unsafe Pons v66 endpoint must not be called');
assert.equal(source.includes('ponsChecks'), false, 'no live Pons verification map');
assert.equal(/method\s*:\s*["'](?:POST|PATCH|PUT|DELETE)["']/i.test(source), false, 'audit must not issue mutating HTTP methods');
assert.equal(source.includes('Deno.serve'), true, 'Edge Function entrypoint retained');
assert.equal((source.match(/fetch\(/g) ?? []).length, 2, 'only two outbound fetch sites are present');
assert.equal((source.match(/method:"GET"/g) ?? []).length, 2, 'both outbound fetch sites are explicit GET');
for (const flag of ['trading_enabled:false','signing_enabled:false','broadcasting_enabled:false','swaps_enabled:false','transfers_enabled:false','payouts_enabled:false','pnl_eligible:false','profitability_eligible:false']) assert.equal(source.includes(flag), true, `${flag} stays false`);
assert.equal(source.includes("schema_model:"), true, "v20 schema model is present");
assert.equal(source.includes("schema_model:"), true, "v20 schema model");
assert.equal(source.includes("status:"), true, "v20 status field");
assert.equal(source.includes("ROUND_TRIP_SETTLEMENT_EVIDENCE_COMPLETE_REQUIRES_INDEPENDENT_PNL_REVIEW"), true, "complete status");
assert.equal(source.includes("BLOCKED_INSUFFICIENT_REALIZED_ROUND_TRIP_EVIDENCE"), true, "blocked status");
assert.equal(source.includes("relay_message_correlation_checks:"), true, "Relay correlation count");
assert.equal(source.includes("relay_fee_evidence_records:"), true, "Relay fee count");
assert.equal(source.includes("active_reserved_capital:"), true, "reserved capital count");
assert.equal(source.includes("complete_three_leg_cycles:"), true, "three-leg cycle count");
assert.equal(source.includes("verified_sellable_wallet_usd:"), true, "verified wallet capital");
assert.equal(source.includes("allocated_usd:"), true, "allocated capital");
assert.equal(source.includes("returned_usd:"), true, "returned capital");
assert.equal(source.includes("outstanding_startup_capital_usd:"), true, "outstanding startup capital");
assert.equal(source.includes("realized_loss_usd:"), true, "realized loss");
assert.equal(source.includes("available_startup_capital_usd:"), true, "available startup capital");
assert.equal(source.includes("new_startup_cycle_allowed:"), true, "startup cycle gate");
assert.equal(source.includes("startup_allocation_bps:"), true, "startup allocation");
assert.equal(source.includes("protected_wallet_bps:"), true, "protected wallet share");
assert.equal(source.includes("require_full_principal_replenishment:"), true, "principal replenishment policy");
assert.equal(source.includes("startup_capital:cap?"), true, "startup capital response");
assert.match(dflowSql, /END;\s*\$\$;/, 'DFlow category DO block has a valid PL/pgSQL terminator');
assert.match(dflowSql, /ADD COLUMN IF NOT EXISTS valuation_at timestamptz/, 'valuation timestamp migration is proposed');
assert.match(dflowSql, /ARRAY\['verification_status','verified_at'\]/, 'only verification lifecycle fields are mutable');
assert.equal(/ARRAY\[[^\]]*valuation_at/.test(dflowSql), false, 'valuation_at is excluded from mutable fields');
assert.equal(/to_jsonb\(NEW\)\s*-\s*ARRAY\[[^\]]*verification_method/.test(dflowSql), false, 'verification_method is not excluded from the immutable payload');

assert.match(dflowSql, /\(to_jsonb\(NEW\)\s*-\s*ARRAY\['verification_status','verified_at'\]\)\s+IS DISTINCT FROM\s+\(to_jsonb\(OLD\)\s*-\s*ARRAY\['verification_status','verified_at'\]\)/s, 'DFlow whitelist rejects unlisted row-field mutations');
assert.match(dflowSql, /OLD\.verification_status <> 'pending'\s+OR NEW\.verification_status NOT IN \('verified','rejected'\)/, 'only pending-to-verified or pending-to-rejected transitions are allowed');
assert.match(dflowSql, /NEW\.verification_status = 'verified'\s+AND\s+\(OLD\.verified_at IS NOT NULL OR NEW\.verified_at IS NULL\)/s, 'verified_at can only be set once during successful verification');
assert.match(dflowSql, /NEW\.verification_status = 'verified' AND NEW\.verified_at IS NULL/, 'verified rows require verified_at');
assert.match(dflowSql, /NEW\.verification_status = 'rejected' AND NEW\.verified_at IS NOT NULL/, 'rejected rows cannot set verified_at');

console.log('PASS: 43 static read-only and DFlow migration assertions.');

// V21_2_DFLOW_MIGRATION_STATIC_ASSERTIONS
{
  const migration = readFileSync(new URL('./20261219_add_dflow_transfer_fee_category.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes('V21_2_DFLOW_SCHEMA_CONTRACT_V2'), 'v2 migration marker exists');
  assert.ok(migration.includes('Required schema arbitrage is missing'), 'schema prerequisite check exists');
  assert.ok(migration.includes('Required table arbitrage.% is missing'), 'required table checks exist');
  assert.ok(migration.includes('Required column arbitrage.% is missing'), 'required column checks exist');
  assert.ok(migration.includes('UNIQUE (id, cycle_id)'), 'leg-cycle composite uniqueness exists');
  assert.ok(migration.includes('FOREIGN KEY (leg_id, cycle_id)'), 'leg-cycle composite foreign key exists');
  assert.ok(migration.includes("CHECK (verification_status = 'verified')"), 'applicability is verified-only');
  assert.ok(migration.includes("UNIQUE (cycle_id, leg_id)"), 'one applicability attestation per leg');
  assert.ok(migration.includes('ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS'), 'complete scan scope is required');
  assert.ok(migration.includes("no_dflow_invocation_proven"), 'non-applicability proof is required');
  assert.ok(migration.includes("to_jsonb(NEW) - ARRAY['verification_status','verified_at']"), 'full-row evidence immutability is enforced');
  assert.ok(migration.includes('END;\n$$;'), 'PL/pgSQL blocks use explicit END terminators');
  console.log('PASS: 13 DFlow migration contract assertions.');
}
