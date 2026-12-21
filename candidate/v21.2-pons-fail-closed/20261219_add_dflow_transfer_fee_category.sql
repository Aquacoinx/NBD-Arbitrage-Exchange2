-- PROPOSED ONLY. Never execute without separate user approval.
-- DFlow applicability is immutable per leg and transaction. No production writer is created.
BEGIN;

DO $$
DECLARE v_count integer; v_constraint_name text;
BEGIN
  SELECT count(*), min(conname) INTO v_count, v_constraint_name
  FROM pg_constraint
  WHERE conrelid = 'arbitrage.cycle_leg_fee_evidence'::regclass
    AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%fee_category%';
  IF v_count <> 1 THEN RAISE EXCEPTION 'Expected exactly one fee_category CHECK constraint; found %', v_count; END IF;
  EXECUTE format('ALTER TABLE arbitrage.cycle_leg_fee_evidence DROP CONSTRAINT %I', v_constraint_name);
  ALTER TABLE arbitrage.cycle_leg_fee_evidence ADD CONSTRAINT cycle_leg_fee_evidence_fee_category_check
    CHECK (fee_category IN ('swap_fee','platform_fee','relay_fee','other_execution_fee','dflow_transfer_fee'));
END $$;

-- Proposed additive valuation timestamp; this migration is not applied.
ALTER TABLE arbitrage.cycle_leg_fee_evidence
  ADD COLUMN IF NOT EXISTS valuation_at timestamptz;

CREATE TABLE IF NOT EXISTS arbitrage.cycle_leg_fee_applicability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_id uuid NOT NULL REFERENCES arbitrage.cycle_accounting(id),
  leg_id uuid NOT NULL REFERENCES arbitrage.cycle_leg_accounting(id),
  transaction_hash text NOT NULL,
  applicability text NOT NULL CHECK (applicability IN ('expected','not_applicable','unknown')),
  evidence_source text NOT NULL CHECK (evidence_source = 'solana_rpc_transaction_meta'),
  evidence_reference jsonb NOT NULL,
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-fA-F]{64}$'),
  verification_status text NOT NULL CHECK (verification_status IN ('pending','verified','rejected')),
  verification_method text NOT NULL CHECK (length(trim(verification_method)) > 0),
  verified_at timestamptz,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cycle_leg_fee_applicability_verified_requirements CHECK
    (verification_status <> 'verified' OR verified_at IS NOT NULL),
  CONSTRAINT cycle_leg_fee_applicability_unique_tx UNIQUE (cycle_id, leg_id, transaction_hash),
  CONSTRAINT cycle_leg_fee_applicability_receipt_contract CHECK (
    jsonb_typeof(evidence_reference) = 'object'
    AND evidence_reference->>'transaction_hash' = transaction_hash
    AND (
      applicability = 'unknown'
      OR (
        evidence_reference->>'finalized' = 'true'
        AND evidence_reference->>'transaction_success' = 'true'
        AND evidence_reference->>'scan_complete' = 'true'
        AND (evidence_reference->>'scanned_instruction_count') ~ '^[0-9]+$'
        AND (evidence_reference->>'dflow_invocation_count') ~ '^[0-9]+$'
        AND evidence_reference->>'scan_scope' = 'ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS'
        AND (applicability <> 'not_applicable' OR
          ((evidence_reference->>'dflow_invocation_count') = '0' AND evidence_reference->>'no_dflow_invocation_proven' = 'true'))
        AND (applicability <> 'expected' OR (evidence_reference->>'dflow_invocation_count')::numeric > 0)
      )
    )
  )
);

CREATE OR REPLACE FUNCTION arbitrage.reject_cycle_leg_fee_applicability_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'cycle_leg_fee_applicability is append-only; updates and deletes are prohibited'; END;
$$;
DROP TRIGGER IF EXISTS cycle_leg_fee_applicability_immutable ON arbitrage.cycle_leg_fee_applicability;
CREATE TRIGGER cycle_leg_fee_applicability_immutable
BEFORE UPDATE OR DELETE ON arbitrage.cycle_leg_fee_applicability
FOR EACH ROW EXECUTE FUNCTION arbitrage.reject_cycle_leg_fee_applicability_mutation();

ALTER TABLE arbitrage.cycle_leg_fee_applicability ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cycle_leg_fee_applicability_service_read ON arbitrage.cycle_leg_fee_applicability;
CREATE POLICY cycle_leg_fee_applicability_service_read ON arbitrage.cycle_leg_fee_applicability
FOR SELECT TO service_role USING (true);
GRANT SELECT ON arbitrage.cycle_leg_fee_applicability TO service_role;
REVOKE UPDATE, DELETE ON arbitrage.cycle_leg_fee_applicability FROM service_role;

-- Preserve the DFlow receipt payload and provenance after insertion. Only the
-- verification lifecycle columns may transition; evidence itself cannot be rewritten.
CREATE OR REPLACE FUNCTION arbitrage.protect_dflow_fee_evidence_payload()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.fee_category = 'dflow_transfer_fee' THEN
      RAISE EXCEPTION 'DFlow fee evidence is append-only; deletion is prohibited';
    END IF;
    RETURN OLD;
  END IF;
  IF (OLD.fee_category = 'dflow_transfer_fee' OR NEW.fee_category = 'dflow_transfer_fee') AND (
    NEW.cycle_id IS DISTINCT FROM OLD.cycle_id OR NEW.leg_id IS DISTINCT FROM OLD.leg_id OR
    NEW.fee_category IS DISTINCT FROM OLD.fee_category OR NEW.fee_asset IS DISTINCT FROM OLD.fee_asset OR
    NEW.fee_amount IS DISTINCT FROM OLD.fee_amount OR NEW.fee_value_usd IS DISTINCT FROM OLD.fee_value_usd OR
    NEW.transaction_hash IS DISTINCT FROM OLD.transaction_hash OR NEW.evidence_source IS DISTINCT FROM OLD.evidence_source OR
    NEW.evidence_reference IS DISTINCT FROM OLD.evidence_reference OR NEW.evidence_digest IS DISTINCT FROM OLD.evidence_digest OR
    NEW.valuation_source IS DISTINCT FROM OLD.valuation_source OR NEW.valuation_at IS DISTINCT FROM OLD.valuation_at OR
    NEW.verification_method IS DISTINCT FROM OLD.verification_method OR NEW.observed_at IS DISTINCT FROM OLD.observed_at
  ) THEN
    RAISE EXCEPTION 'DFlow fee evidence payload is immutable; only verification lifecycle fields may change';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS cycle_leg_fee_evidence_dflow_payload_immutable ON arbitrage.cycle_leg_fee_evidence;
CREATE TRIGGER cycle_leg_fee_evidence_dflow_payload_immutable
BEFORE UPDATE OR DELETE ON arbitrage.cycle_leg_fee_evidence
FOR EACH ROW EXECUTE FUNCTION arbitrage.protect_dflow_fee_evidence_payload();

COMMIT;
