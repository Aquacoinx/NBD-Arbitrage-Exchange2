-- PROPOSED ONLY. Never execute without separate user approval.
-- V21_2_DFLOW_SCHEMA_CONTRACT_V2
-- Strict DFlow applicability and immutable persisted-evidence contract.
-- This file is a proposed migration; this script does not apply it.

BEGIN;

DO $$
DECLARE
  v_table text;
  v_column text;
  v_count integer;
  v_constraint text;
BEGIN
  IF to_regnamespace('arbitrage') IS NULL THEN
    RAISE EXCEPTION 'Required schema arbitrage is missing';
  END IF;

  FOREACH v_table IN ARRAY ARRAY[
    'cycle_accounting',
    'cycle_leg_accounting',
    'cycle_leg_fee_evidence'
  ] LOOP
    IF to_regclass('arbitrage.' || v_table) IS NULL THEN
      RAISE EXCEPTION 'Required table arbitrage.% is missing', v_table;
    END IF;
  END LOOP;

  FOREACH v_column IN ARRAY ARRAY[
    'cycle_accounting.id',
    'cycle_leg_accounting.id',
    'cycle_leg_accounting.cycle_id',
    'cycle_leg_fee_evidence.cycle_id',
    'cycle_leg_fee_evidence.leg_id',
    'cycle_leg_fee_evidence.fee_category',
    'cycle_leg_fee_evidence.verification_status',
    'cycle_leg_fee_evidence.verification_method',
    'cycle_leg_fee_evidence.verified_at',
    'cycle_leg_fee_evidence.evidence_reference',
    'cycle_leg_fee_evidence.evidence_digest',
    'cycle_leg_fee_evidence.valuation_source'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM information_schema.columns c
      WHERE c.table_schema = 'arbitrage'
        AND c.table_name = split_part(v_column, '.', 1)
        AND c.column_name = split_part(v_column, '.', 2)
    ) THEN
      RAISE EXCEPTION 'Required column arbitrage.% is missing', v_column;
    END IF;
  END LOOP;

  IF to_regclass('arbitrage.cycle_leg_fee_applicability') IS NOT NULL THEN
    RAISE EXCEPTION 'Applicability table already exists; inspect its schema before applying this one-time migration';
  END IF;

  SELECT count(*), min(conname)
    INTO v_count, v_constraint
  FROM pg_constraint
  WHERE conrelid = 'arbitrage.cycle_leg_fee_evidence'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) ILIKE '%fee_category%';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one fee_category CHECK constraint; found %', v_count;
  END IF;

  EXECUTE format(
    'ALTER TABLE arbitrage.cycle_leg_fee_evidence DROP CONSTRAINT %I',
    v_constraint
  );
END;
$$;

ALTER TABLE arbitrage.cycle_leg_fee_evidence
  ADD COLUMN IF NOT EXISTS valuation_at timestamptz;

ALTER TABLE arbitrage.cycle_leg_fee_evidence
  ADD CONSTRAINT cycle_leg_fee_evidence_fee_category_check
  CHECK (fee_category IN (
    'swap_fee',
    'platform_fee',
    'relay_fee',
    'other_execution_fee',
    'dflow_transfer_fee'
  ));

-- Enforce that the referenced leg belongs to the stated cycle.
ALTER TABLE arbitrage.cycle_leg_accounting
  ADD CONSTRAINT cycle_leg_accounting_id_cycle_id_unique
  UNIQUE (id, cycle_id);

CREATE TABLE arbitrage.cycle_leg_fee_applicability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_id uuid NOT NULL,
  leg_id uuid NOT NULL,
  transaction_hash text NOT NULL,
  applicability text NOT NULL
    CHECK (applicability IN ('expected', 'not_applicable')),
  evidence_source text NOT NULL
    CHECK (evidence_source = 'solana_rpc_transaction_meta'),
  evidence_reference jsonb NOT NULL,
  evidence_digest text NOT NULL
    CHECK (evidence_digest ~ '^[0-9a-fA-F]{64}$'),
  verification_status text NOT NULL DEFAULT 'verified'
    CHECK (verification_status = 'verified'),
  verification_method text NOT NULL
    CHECK (length(trim(verification_method)) > 0),
  verified_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT cycle_leg_fee_applicability_cycle_fk
    FOREIGN KEY (cycle_id)
    REFERENCES arbitrage.cycle_accounting(id),

  CONSTRAINT cycle_leg_fee_applicability_leg_cycle_fk
    FOREIGN KEY (leg_id, cycle_id)
    REFERENCES arbitrage.cycle_leg_accounting(id, cycle_id),

  CONSTRAINT cycle_leg_fee_applicability_one_per_leg
    UNIQUE (cycle_id, leg_id),

  CONSTRAINT cycle_leg_fee_applicability_receipt_contract
    CHECK (
      jsonb_typeof(evidence_reference) = 'object'
      AND evidence_reference->>'transaction_hash' = transaction_hash
      AND evidence_reference->>'finalized' = 'true'
      AND evidence_reference->>'transaction_success' = 'true'
      AND evidence_reference->>'scan_complete' = 'true'
      AND evidence_reference->>'scan_scope' =
        'ALL_OUTER_AND_INNER_INSTRUCTIONS_AND_LOGS'
      AND COALESCE(
        (evidence_reference->>'scanned_instruction_count') ~ '^[0-9]+$',
        false
      )
      AND COALESCE(
        (evidence_reference->>'dflow_invocation_count') ~ '^[0-9]+$',
        false
      )
      AND CASE
        WHEN applicability = 'expected' THEN
          (evidence_reference->>'dflow_invocation_count')::numeric > 0
        WHEN applicability = 'not_applicable' THEN
          evidence_reference->>'dflow_invocation_count' = '0'
          AND evidence_reference->>'no_dflow_invocation_proven' = 'true'
        ELSE false
      END
    )
);

CREATE OR REPLACE FUNCTION arbitrage.reject_cycle_leg_fee_applicability_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION
    'cycle_leg_fee_applicability is append-only; updates and deletes are prohibited';
END;
$$;

CREATE TRIGGER cycle_leg_fee_applicability_immutable
BEFORE UPDATE OR DELETE
ON arbitrage.cycle_leg_fee_applicability
FOR EACH ROW
EXECUTE FUNCTION arbitrage.reject_cycle_leg_fee_applicability_mutation();

ALTER TABLE arbitrage.cycle_leg_fee_applicability ENABLE ROW LEVEL SECURITY;

CREATE POLICY cycle_leg_fee_applicability_service_read
ON arbitrage.cycle_leg_fee_applicability
FOR SELECT TO service_role
USING (true);

GRANT SELECT ON arbitrage.cycle_leg_fee_applicability TO service_role;
REVOKE INSERT, UPDATE, DELETE
ON arbitrage.cycle_leg_fee_applicability FROM service_role;

-- Full-row comparison protects every persisted field, including future columns.
-- Only the pending -> verified/rejected lifecycle transition is allowed.
CREATE OR REPLACE FUNCTION arbitrage.protect_dflow_fee_evidence_payload()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.fee_category = 'dflow_transfer_fee' THEN
      RAISE EXCEPTION 'DFlow fee evidence cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.fee_category = 'dflow_transfer_fee'
     OR NEW.fee_category = 'dflow_transfer_fee' THEN

    IF OLD.fee_category <> 'dflow_transfer_fee' THEN
      RAISE EXCEPTION 'Existing fee rows cannot be relabelled as DFlow';
    END IF;

    IF (to_jsonb(NEW) - ARRAY['verification_status','verified_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['verification_status','verified_at']) THEN
      RAISE EXCEPTION 'DFlow evidence payload and provenance are immutable';
    END IF;

    IF OLD.verification_status <> 'pending'
       OR NEW.verification_status NOT IN ('verified','rejected') THEN
      RAISE EXCEPTION 'Only pending DFlow evidence may transition to verified or rejected';
    END IF;

    IF NEW.verification_status = 'verified'
       AND (OLD.verified_at IS NOT NULL OR NEW.verified_at IS NULL) THEN
      RAISE EXCEPTION 'Verified DFlow evidence requires a single verified_at transition';
    END IF;

    IF NEW.verification_status = 'rejected'
       AND NEW.verified_at IS NOT NULL THEN
      RAISE EXCEPTION 'Rejected DFlow evidence cannot have verified_at';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER cycle_leg_fee_evidence_dflow_payload_immutable
BEFORE UPDATE OR DELETE
ON arbitrage.cycle_leg_fee_evidence
FOR EACH ROW
EXECUTE FUNCTION arbitrage.protect_dflow_fee_evidence_payload();

COMMIT;
