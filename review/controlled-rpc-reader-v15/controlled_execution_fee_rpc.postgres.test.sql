\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

create schema auth;
create schema arbitrage;

create or replace function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;

create table arbitrage.cycle_accounting (
  id uuid primary key
);

create table arbitrage.cycle_leg_accounting (
  id uuid primary key,
  cycle_id uuid not null references arbitrage.cycle_accounting(id),
  source_tx_hash text,
  tx_hash text,
  destination_tx_hash text
);

create table arbitrage.cycle_leg_fee_evidence (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null references arbitrage.cycle_accounting(id),
  leg_id uuid not null references arbitrage.cycle_leg_accounting(id),
  fee_category text not null check (fee_category in ('swap_fee','platform_fee','relay_fee','other_execution_fee','dflow_transfer_fee')),
  fee_asset text not null,
  fee_amount numeric not null,
  fee_value_usd numeric not null,
  transaction_hash text not null,
  evidence_source text not null check (evidence_source in ('solana_rpc_transaction_meta','robinhood_receipt_and_logs','decoded_protocol_event','relay_settlement_receipt','independent_transfer_delta','relay_requests_v3_authenticated_api')),
  evidence_reference text not null,
  evidence_digest text not null check (evidence_digest ~ '^[0-9a-fA-F]{64}$'),
  valuation_source text,
  verification_status text not null check (verification_status in ('pending','verified','rejected')),
  verification_method text,
  verified_at timestamptz,
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  valuation_at timestamptz,
  check (verification_status <> 'verified' or (verification_method is not null and verified_at is not null))
);

insert into arbitrage.cycle_accounting(id)
values ('11111111-1111-4111-8111-111111111111');

insert into arbitrage.cycle_leg_accounting(id, cycle_id, source_tx_hash, tx_hash, destination_tx_hash)
values (
  '22222222-2222-4222-8222-222222222222',
  '11111111-1111-4111-8111-111111111111',
  '0xabc123',
  '0xabc123',
  null
);

\i controlled_execution_fee_rpc.sql

do $test$
declare
  v_payload jsonb := jsonb_build_object(
    'cycle_id', '11111111-1111-4111-8111-111111111111',
    'leg_id', '22222222-2222-4222-8222-222222222222',
    'fee_category', 'other_execution_fee',
    'fee_asset', 'SOL',
    'fee_amount', '0.000005',
    'fee_value_usd', '0.001',
    'transaction_hash', '0xabc123',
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
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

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

  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  v_failed := false;
  begin
    perform arbitrage.record_execution_fee_evidence(v_payload);
  exception when insufficient_privilege then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'unauthorized RPC call was not rejected';
  end if;

  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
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

  raise notice 'PASS: first insert, idempotent replay, digest conflict, unauthorized call, forbidden status regression';
end;
$test$;
