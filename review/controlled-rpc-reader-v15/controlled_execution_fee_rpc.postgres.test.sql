\set ON_ERROR_STOP on
create extension if not exists pgcrypto;

-- Match production roles, schema access and table grants.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role authenticator login noinherit password 'authenticator';
grant anon, authenticated, service_role to authenticator;

create schema auth;
create schema arbitrage;
grant usage on schema arbitrage to service_role, authenticator;

create or replace function auth.jwt()
returns jsonb language sql stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;

-- Minimal parent table: only its primary key is referenced by the tested fee FK.
create table arbitrage.cycle_accounting (
  id uuid primary key default gen_random_uuid()
);

-- Production leg columns and constraints relevant to evidence linkage.
create table arbitrage.cycle_leg_accounting (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null references arbitrage.cycle_accounting(id) on delete restrict,
  leg_number smallint not null check (leg_number between 1 and 3),
  from_chain text not null check (from_chain in ('solana','robinhood')),
  from_asset text not null,
  from_token_address text not null,
  input_amount numeric not null check (input_amount > 0),
  to_chain text not null check (to_chain in ('solana','robinhood')),
  to_asset text not null,
  to_token_address text not null,
  output_amount numeric,
  input_value_usd numeric,
  output_value_usd numeric,
  price_impact_bps integer,
  swap_fee_usd numeric not null default 0 check (swap_fee_usd >= 0),
  platform_fee_usd numeric not null default 0 check (platform_fee_usd >= 0),
  gas_fee_usd numeric not null default 0 check (gas_fee_usd >= 0),
  quote_provider text,
  quote_reference text,
  tx_hash text,
  status text not null default 'quoted' check (status in ('quoted','simulated','submitted','confirmed','failed','reverted')),
  observed_at timestamptz,
  source_tx_hash text,
  destination_tx_hash text,
  source_tx_submitted_at timestamptz,
  destination_tx_submitted_at timestamptz,
  unique (cycle_id, leg_number),
  unique (id, cycle_id)
);

-- Production fee-evidence columns, nullability, defaults and CHECK/FK/UNIQUE constraints.
create table arbitrage.cycle_leg_fee_evidence (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null references arbitrage.cycle_accounting(id) on delete restrict,
  leg_id uuid not null references arbitrage.cycle_leg_accounting(id) on delete restrict,
  fee_category text not null check (fee_category in ('swap_fee','platform_fee','relay_fee','other_execution_fee','dflow_transfer_fee')),
  fee_asset text not null,
  fee_amount numeric not null check (fee_amount >= 0),
  fee_value_usd numeric not null check (fee_value_usd >= 0),
  transaction_hash text not null,
  evidence_source text not null check (evidence_source in ('solana_rpc_transaction_meta','robinhood_receipt_and_logs','decoded_protocol_event','relay_settlement_receipt','independent_transfer_delta','relay_requests_v3_authenticated_api')),
  evidence_reference text not null,
  evidence_digest text not null check (evidence_digest ~ '^[0-9a-fA-F]{64}$'),
  valuation_source text not null,
  verification_status text not null default 'pending' check (verification_status in ('pending','verified','rejected')),
  verification_method text,
  verified_at timestamptz,
  observed_at timestamptz not null,
  created_at timestamptz not null default now(),
  valuation_at timestamptz,
  constraint fee_evidence_leg_cycle_consistency unique (id, cycle_id, leg_id),
  constraint fee_evidence_verified_requirements check (
    verification_status <> 'verified'
    or (verification_method is not null and length(trim(verification_method)) > 0 and verified_at is not null)
  )
);

create index cycle_leg_fee_evidence_leg_status_idx
on arbitrage.cycle_leg_fee_evidence (leg_id, verification_status, fee_category);

alter table arbitrage.cycle_leg_fee_evidence enable row level security;
-- Production has no policies on this table and grants service_role SELECT only.
revoke all on arbitrage.cycle_leg_fee_evidence from anon, authenticated, service_role;
grant select on arbitrage.cycle_leg_fee_evidence to service_role;

-- Reproduce the active production DFlow immutability trigger exactly.
create or replace function arbitrage.protect_dflow_fee_evidence_payload()
returns trigger language plpgsql
as $function$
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
$function$;

create trigger cycle_leg_fee_evidence_dflow_payload_immutable
before delete or update on arbitrage.cycle_leg_fee_evidence
for each row execute function arbitrage.protect_dflow_fee_evidence_payload();

-- Production owner is postgres; SECURITY DEFINER functions therefore execute
-- with the table owner's BYPASSRLS authority, while service_role has no direct writes.
alter table arbitrage.cycle_leg_fee_evidence owner to postgres;
alter table arbitrage.cycle_leg_accounting owner to postgres;
grant select on arbitrage.cycle_leg_accounting to service_role;
alter table arbitrage.cycle_accounting owner to postgres;
alter function arbitrage.protect_dflow_fee_evidence_payload() owner to postgres;

insert into arbitrage.cycle_accounting(id)
values ('11111111-1111-4111-8111-111111111111');

-- Deliberately set source_tx_hash to a different value while tx_hash matches.
-- This catches the COALESCE(source_tx_hash, tx_hash) short-circuit defect.
insert into arbitrage.cycle_leg_accounting(
  id, cycle_id, leg_number, from_chain, from_asset, from_token_address,
  input_amount, to_chain, to_asset, to_token_address, tx_hash, source_tx_hash, destination_tx_hash
) values (
  '22222222-2222-4222-8222-222222222222',
  '11111111-1111-4111-8111-111111111111',
  1, 'solana', 'SOL', 'So11111111111111111111111111111111111111112',
  1, 'robinhood', 'NBB', '0x0000000000000000000000000000000000000001',
  '1111111111111111111111111111111111111111111111111111111111111111',
  '2222222222222222222222222222222222222222222222222222222222222222',
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
);

-- Additional fixture row for the Solana case-sensitivity rejection test.
  insert into arbitrage.cycle_leg_accounting(
    id, cycle_id, leg_number, from_chain, from_asset, from_token_address,
    input_amount, to_chain, to_asset, to_token_address, tx_hash, source_tx_hash, destination_tx_hash
  ) values (
    '33333333-3333-4333-8333-333333333333',
    '11111111-1111-4111-8111-111111111111',
    2, 'solana', 'SOL', 'So11111111111111111111111111111111111111112',
    1, 'robinhood', 'NBB', '0x0000000000000000000000000000000000000001',
    'Ab11111111111111111111111111111111111111111111111111111111111111',
    'Ab11111111111111111111111111111111111111111111111111111111111111',
    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  );


-- Minimal Relay mapping, intent and signature-verified webhook tables for real HTTP path tests.
create table arbitrage.relay_request_cycle_leg_map (
  relay_request_id text not null,
  leg_id uuid not null references arbitrage.cycle_leg_accounting(id),
  expected_origin_chain_id bigint not null,
  expected_destination_chain_id bigint not null
);
create table arbitrage.relay_execution_intents (
  relay_request_id text not null,
  leg_id uuid not null references arbitrage.cycle_leg_accounting(id),
  quote_provider text not null,
  origin_chain_id bigint not null,
  destination_chain_id bigint not null,
  input_token_address text not null,
  output_token_address text not null
);
create table arbitrage.relay_webhook_inbox (
  relay_request_id text not null,
  event_name text not null,
  relay_status text not null,
  origin_chain_id bigint not null,
  destination_chain_id bigint not null,
  in_tx_hashes jsonb not null,
  tx_hashes jsonb not null,
  payload_sha256 text not null,
  signature_verified_at timestamptz not null,
  received_at timestamptz not null default now(),
  event_timestamp_ms bigint not null
);
grant select on arbitrage.relay_request_cycle_leg_map,
  arbitrage.relay_execution_intents, arbitrage.relay_webhook_inbox to service_role;
insert into arbitrage.relay_request_cycle_leg_map values (
  '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  '22222222-2222-4222-8222-222222222222',792703809,4663
);
insert into arbitrage.relay_execution_intents values (
  '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  '22222222-2222-4222-8222-222222222222','relay',792703809,4663,
  'So11111111111111111111111111111111111111112',
  '0x0000000000000000000000000000000000000001'
);
insert into arbitrage.relay_webhook_inbox(
 relay_request_id,event_name,relay_status,origin_chain_id,destination_chain_id,
 in_tx_hashes,tx_hashes,payload_sha256,signature_verified_at,event_timestamp_ms
) values (
 '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
 'request.status.updated','success',792703809,4663,
 '["2222222222222222222222222222222222222222222222222222222222222222"]',
 '["0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]',
 repeat('f',64),now(),1797850000000
);

\i controlled_execution_fee_rpc.sql

-- Confirm grants/roles/RLS mirror the production write boundary.
do $acl$
begin
  if not has_table_privilege('service_role','arbitrage.cycle_leg_fee_evidence','SELECT')
     or has_table_privilege('service_role','arbitrage.cycle_leg_fee_evidence','INSERT')
     or has_table_privilege('service_role','arbitrage.cycle_leg_fee_evidence','UPDATE')
     or has_table_privilege('service_role','arbitrage.cycle_leg_fee_evidence','DELETE') then
    raise exception 'fixture_service_role_table_acl_mismatch';
  end if;
  if has_function_privilege('authenticated','arbitrage.record_execution_fee_evidence(jsonb)','EXECUTE')
     or has_function_privilege('anon','arbitrage.record_execution_fee_evidence(jsonb)','EXECUTE') then
    raise exception 'unauthorized_roles_have_rpc_execute';
  end if;
  if not (select relrowsecurity from pg_class where oid='arbitrage.cycle_leg_fee_evidence'::regclass) then
    raise exception 'fixture_rls_not_enabled';
  end if;
end;
$acl$;

set role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',false);

do $test$
declare
  v_payload jsonb := jsonb_build_object(
    'cycle_id', '11111111-1111-4111-8111-111111111111',
    'leg_id', '22222222-2222-4222-8222-222222222222',
    'fee_category', 'other_execution_fee',
    'fee_asset', 'SOL',
    'fee_amount', '0.000005',
    'fee_value_usd', '0.001',
    'transaction_hash', '1111111111111111111111111111111111111111111111111111111111111111',
    'evidence_source', 'solana_rpc_transaction_meta',
    'evidence_reference', '{"meta":{"fee":5000}}',
    'evidence_digest', repeat('a', 64),
    'valuation_source', 'test-fixture',
    'verification_method', 'test-fixture',
    'observed_at', now()
  );
  v_first jsonb;
  v_replay jsonb;
  v_id uuid;
  v_failed boolean := false;
begin
  v_first := arbitrage.record_execution_fee_evidence(v_payload);
  if coalesce((v_first->>'idempotent')::boolean, true) then
    raise exception 'first insert was incorrectly idempotent';
  end if;
  v_id := (v_first->>'id')::uuid;

  v_replay := arbitrage.record_execution_fee_evidence(v_payload);
  if (v_replay->>'idempotent')::boolean is distinct from true
     or (v_replay->>'id')::uuid is distinct from v_id then
    raise exception 'idempotent replay did not return original row';
  end if;

  v_failed := false;
  begin
    perform arbitrage.record_execution_fee_evidence(
      jsonb_set(v_payload, '{evidence_digest}', to_jsonb(repeat('b', 64)))
    );
  exception when sqlstate '23505' then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'digest conflict was not rejected';
  end if;

  -- JWT role mismatch must fail closed even when the DB role can execute the RPC.
  perform set_config('request.jwt.claims','{"role":"authenticated"}',true);
  v_failed := false;
  begin
    perform arbitrage.record_execution_fee_evidence(v_payload);
  exception when insufficient_privilege then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'unauthorized JWT role was not rejected';
  end if;
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);

  perform arbitrage.finalize_execution_fee_evidence(
    v_id,
    repeat('a', 64),
    jsonb_build_object(
      'verification_status', 'verified',
      'verification_method', 'isolated-postgres-test',
      'verified_at', now(),
      'fee_amount', '0.000005',
      'fee_value_usd', '0.001'
    )
  );

  v_failed := false;
  begin
    perform arbitrage.finalize_execution_fee_evidence(
      v_id,
      repeat('a', 64),
      jsonb_build_object(
        'verification_status', 'rejected',
        'verification_method', 'attempted-regression'
      )
    );
  exception when raise_exception then
    if sqlerrm = 'fee_evidence_status_regression_forbidden' then
      v_failed := true;
    else
      raise;
    end if;
  end;
  if not v_failed then
    raise exception 'verified-to-rejected status regression was not rejected';
  end if;

  -- Relay fee evidence uses the destination-chain hash on this cross-chain leg.
  -- Uppercase EVM hex verifies case-insensitive matching on the Robinhood side.
  v_replay := arbitrage.record_execution_fee_evidence(jsonb_build_object(
    'cycle_id', '11111111-1111-4111-8111-111111111111',
    'leg_id', '33333333-3333-4333-8333-333333333333',
    'fee_category', 'relay_fee',
    'fee_asset', 'USDC',
    'fee_amount', '0.25',
    'fee_value_usd', '0.25',
    'transaction_hash', '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    'evidence_source', 'relay_requests_v3_authenticated_api',
    'evidence_reference', '{"relay_request_id":"test-cross-chain"}',
    'evidence_digest', repeat('d', 64),
    'valuation_source', 'test-fixture',
    'verification_method', 'test-fixture',
    'observed_at', now()
  ));
  if coalesce((v_replay->>'idempotent')::boolean, true)
     or (v_replay->>'verification_status') <> 'pending' then
    raise exception 'Relay destination-chain hash was not accepted for cross-chain leg';
  end if;

  -- EVM case variants must replay the same persisted row.
  v_replay := arbitrage.record_execution_fee_evidence(jsonb_build_object(
    'cycle_id', '11111111-1111-4111-8111-111111111111',
    'leg_id', '33333333-3333-4333-8333-333333333333',
    'fee_category', 'relay_fee', 'fee_asset', 'USDC',
    'fee_amount', '0.25', 'fee_value_usd', '0.25',
    'transaction_hash', '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    'evidence_source', 'relay_requests_v3_authenticated_api',
    'evidence_reference', '{"relay_request_id":"test-cross-chain"}',
    'evidence_digest', repeat('d', 64), 'valuation_source', 'test-fixture',
    'verification_method', 'test-fixture', 'observed_at', now()
  ));
  if coalesce((v_replay->>'idempotent')::boolean, false) is distinct from true then
    raise exception 'EVM case-variant replay created a duplicate';
  end if;

  -- Solana base58 signatures must remain case-sensitive.
  v_failed := false;
  begin
    perform arbitrage.record_execution_fee_evidence(jsonb_build_object(
      'cycle_id', '11111111-1111-4111-8111-111111111111',
      'leg_id', '33333333-3333-4333-8333-333333333333',
      'fee_category', 'other_execution_fee', 'fee_asset', 'SOL',
      'fee_amount', '0.000005', 'fee_value_usd', '0.001',
      'transaction_hash', 'aB11111111111111111111111111111111111111111111111111111111111111',
      'evidence_source', 'solana_rpc_transaction_meta',
      'evidence_reference', '{"meta":{"fee":5000}}',
      'evidence_digest', repeat('e', 64), 'valuation_source', 'test-fixture',
      'observed_at', now()
    ));
  exception when raise_exception then
    if sqlerrm = 'fee_transaction_not_linked_to_leg' then v_failed := true; else raise; end if;
  end;
  if not v_failed then raise exception 'case-changed Solana signature was incorrectly accepted'; end if;

  raise notice 'PASS: ACL/RLS, inserts, replay, digest conflict, unauthorized JWT, cross-chain linkage, EVM case-insensitive replay, Solana case-sensitive linkage, status regression';
end;
$test$;

reset role;

-- Exercise the real DFlow immutability trigger against an actual DFlow row.
insert into arbitrage.cycle_leg_fee_evidence(
  cycle_id, leg_id, fee_category, fee_asset, fee_amount, fee_value_usd,
  transaction_hash, evidence_source, evidence_reference, evidence_digest,
  valuation_source, verification_status, observed_at
) values (
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  'dflow_transfer_fee', 'NBD', 1, 0.01,
  'dflow-test-hash', 'decoded_protocol_event', '{"event":"transfer"}',
  repeat('c',64), 'test-fixture', 'pending', now()
);

do $trigger_test$
declare
  v_id uuid;
  v_failed boolean := false;
begin
  select id into v_id from arbitrage.cycle_leg_fee_evidence
  where transaction_hash='dflow-test-hash';

  begin
    update arbitrage.cycle_leg_fee_evidence
    set evidence_reference='{"event":"tampered"}'
    where id=v_id;
  exception when raise_exception then
    if sqlerrm='DFlow evidence payload and provenance are immutable' then
      v_failed := true;
    else
      raise;
    end if;
  end;
  if not v_failed then raise exception 'DFlow payload mutation was not blocked'; end if;

  v_failed := false;
  begin
    delete from arbitrage.cycle_leg_fee_evidence where id=v_id;
  exception when raise_exception then
    if sqlerrm='DFlow fee evidence cannot be deleted' then
      v_failed := true;
    else
      raise;
    end if;
  end;
  if not v_failed then raise exception 'DFlow deletion was not blocked'; end if;

  raise notice 'PASS: production DFlow payload immutability and delete protection';
end;
$trigger_test$;

-- The controlled RPC must not become an alternate writer for DFlow or legacy
-- swap/platform fee categories.
insert into arbitrage.cycle_leg_fee_evidence(
  cycle_id, leg_id, fee_category, fee_asset, fee_amount, fee_value_usd,
  transaction_hash, evidence_source, evidence_reference, evidence_digest,
  valuation_source, verification_status, observed_at
) values (
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  'platform_fee', 'USDC', 1, 1,
  'legacy-platform-test-hash', 'decoded_protocol_event', '{"event":"platform"}',
  repeat('f',64), 'test-fixture', 'pending', now()
);

set role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',false);

do $category_guard$
declare
  v_dflow_id uuid;
  v_platform_id uuid;
  v_failed boolean := false;
begin
  select id into v_dflow_id from arbitrage.cycle_leg_fee_evidence
  where transaction_hash='dflow-test-hash';
  begin
    perform arbitrage.finalize_execution_fee_evidence(
      v_dflow_id, repeat('c',64),
      jsonb_build_object('verification_status','verified','verification_method','should-not-run','verified_at',now())
    );
  exception when raise_exception then
    if sqlerrm='dflow_path_is_separate' then v_failed := true; else raise; end if;
  end;
  if not v_failed then raise exception 'DFlow was accepted by controlled finalization RPC'; end if;

  select id into v_platform_id from arbitrage.cycle_leg_fee_evidence
  where transaction_hash='legacy-platform-test-hash';
  v_failed := false;
  begin
    perform arbitrage.finalize_execution_fee_evidence(
      v_platform_id, repeat('f',64),
      jsonb_build_object('verification_status','verified','verification_method','should-not-run','verified_at',now())
    );
  exception when raise_exception then
    if sqlerrm='fee_category_not_supported_by_rpc' then v_failed := true; else raise; end if;
  end;
  if not v_failed then raise exception 'Legacy platform fee was accepted by controlled finalization RPC'; end if;
  raise notice 'PASS: controlled RPC excludes DFlow and legacy platform fee categories';
end;
$category_guard$;

reset role;
