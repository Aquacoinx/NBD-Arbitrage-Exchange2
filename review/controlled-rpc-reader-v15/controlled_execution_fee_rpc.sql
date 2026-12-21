begin;

drop index if exists arbitrage.cycle_leg_fee_evidence_native_relay_idempotency;

-- EVM hashes are case-insensitive; Solana base58 signatures are case-sensitive.
create unique index if not exists cycle_leg_fee_evidence_native_relay_evm_idempotency
on arbitrage.cycle_leg_fee_evidence (cycle_id, leg_id, lower(transaction_hash), fee_category)
where fee_category in ('other_execution_fee', 'relay_fee')
  and transaction_hash ~ '^0x[0-9a-fA-F]{64}

create or replace function arbitrage.record_execution_fee_evidence(p_row jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $record$
declare
  v_id uuid;
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_cycle uuid;
  v_leg uuid;
  v_hash text;
  v_cat text;
  v_digest text;
  v_source text;
  v_asset text;
  v_amt numeric;
  v_usd numeric;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_row is null then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  v_cycle := nullif(p_row->>'cycle_id', '')::uuid;
  v_leg := nullif(p_row->>'leg_id', '')::uuid;
  v_hash := p_row->>'transaction_hash';
  if v_hash ~ '^0x[0-9a-fA-F]{64}
  v_cat := p_row->>'fee_category';
  v_digest := p_row->>'evidence_digest';
  v_source := p_row->>'evidence_source';
  v_asset := p_row->>'fee_asset';
  v_amt := nullif(p_row->>'fee_amount', '')::numeric;
  v_usd := nullif(p_row->>'fee_value_usd', '')::numeric;

  if v_cycle is null
     or v_leg is null
     or v_cat is null
     or v_cat not in ('other_execution_fee', 'relay_fee')
     or v_hash is null
     or btrim(v_hash) = ''
     or v_digest is null
     or v_digest !~ '^[0-9a-fA-F]{64}$'
     or v_source is null
     or v_source not in (
       'solana_rpc_transaction_meta',
       'robinhood_receipt_and_logs',
       'relay_requests_v3_authenticated_api'
     )
     or p_row->>'evidence_reference' is null
     or btrim(p_row->>'evidence_reference') = ''
     or v_asset is null
     or btrim(v_asset) = ''
     or v_amt is null
     or v_amt < 0
     or v_usd is null
     or v_usd < 0
  then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  if not exists (
    select 1
    from arbitrage.cycle_leg_accounting l
    where l.id = v_leg
      and l.cycle_id = v_cycle
      and (
        -- source_tx_hash and legacy tx_hash belong to the origin chain.
        (
          lower(l.from_chain) = 'solana'
          and (l.source_tx_hash = v_hash or l.tx_hash = v_hash)
        )
        or (
          lower(l.from_chain) in ('robinhood', 'robinhood_chain')
          and (
            lower(coalesce(l.source_tx_hash, '')) = lower(v_hash)
            or lower(coalesce(l.tx_hash, '')) = lower(v_hash)
          )
        )
        -- Relay fee evidence is keyed to destination_tx_hash; validate it
        -- with destination-chain hash semantics, not origin-chain semantics.
        or (
          lower(l.to_chain) = 'solana'
          and l.destination_tx_hash = v_hash
        )
        or (
          lower(l.to_chain) in ('robinhood', 'robinhood_chain')
          and lower(coalesce(l.destination_tx_hash, '')) = lower(v_hash)
        )
      )
  ) then
    raise exception 'fee_transaction_not_linked_to_leg';
  end if;

  if v_cat = 'other_execution_fee'
     and (
       (upper(v_asset) = 'SOL' and v_source <> 'solana_rpc_transaction_meta')
       or (upper(v_asset) = 'ETH' and v_source <> 'robinhood_receipt_and_logs')
       or upper(v_asset) not in ('SOL', 'ETH')
     )
  then
    raise exception 'native_fee_source_asset_mismatch';
  end if;

  if v_cat = 'relay_fee'
     and v_source <> 'relay_requests_v3_authenticated_api'
  then
    raise exception 'relay_source_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_cycle::text || ':' || v_leg::text || ':' || v_hash || ':' || v_cat, 0)
  );

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where cycle_id = v_cycle
    and leg_id = v_leg
    and (case when v_hash ~ '^0x' then lower(transaction_hash) = v_hash else transaction_hash = v_hash end)
    and fee_category = v_cat
  for update;

  if found then
    if v_old.evidence_digest is distinct from v_digest then
      raise exception 'fee_evidence_digest_conflict' using errcode = '23505';
    end if;

    return jsonb_build_object(
      'ok', true,
      'id', v_old.id,
      'idempotent', true,
      'verification_status', v_old.verification_status
    );
  end if;

  insert into arbitrage.cycle_leg_fee_evidence (
    cycle_id,
    leg_id,
    fee_category,
    fee_asset,
    fee_amount,
    fee_value_usd,
    transaction_hash,
    evidence_source,
    evidence_reference,
    evidence_digest,
    valuation_source,
    verification_status,
    verification_method,
    verified_at,
    observed_at
  )
  values (
    v_cycle,
    v_leg,
    v_cat,
    v_asset,
    v_amt,
    v_usd,
    v_hash,
    v_source,
    p_row->>'evidence_reference',
    v_digest,
    coalesce(p_row->>'valuation_source', 'PENDING'),
    'pending',
    p_row->>'verification_method',
    null,
    coalesce((p_row->>'observed_at')::timestamptz, now())
  )
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'idempotent', false,
    'verification_status', 'pending'
  );
end;
$record$;

alter function arbitrage.record_execution_fee_evidence(jsonb) owner to postgres;

create or replace function arbitrage.finalize_execution_fee_evidence(
  p_id uuid,
  p_expected_digest text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $finalize$
declare
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_status text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_id is null or p_patch is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where id = p_id
  for update;

  if not found then
    raise exception 'fee_evidence_not_found';
  end if;

  if v_old.fee_category = 'dflow_transfer_fee' then
    raise exception 'dflow_path_is_separate';
  end if;

  if p_expected_digest is null
     or v_old.evidence_digest is distinct from p_expected_digest
  then
    raise exception 'fee_evidence_digest_conflict' using errcode = '40001';
  end if;

  if p_patch->>'verification_status' is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  if p_patch ? 'evidence_digest'
     and (
       p_patch->>'evidence_digest' is null
       or p_patch->>'evidence_digest' !~ '^[0-9a-fA-F]{64}$'
     )
  then
    raise exception 'invalid_final_evidence_digest';
  end if;

  if p_patch ? 'evidence_reference'
     and coalesce(btrim(p_patch->>'evidence_reference'), '') = ''
  then
    raise exception 'invalid_final_evidence_reference';
  end if;

  if p_patch ? 'fee_amount'
     and (p_patch->>'fee_amount')::numeric < 0
  then
    raise exception 'invalid_final_fee_amount';
  end if;

  if p_patch ? 'fee_value_usd'
     and (p_patch->>'fee_value_usd')::numeric < 0
  then
    raise exception 'invalid_final_fee_value_usd';
  end if;

  v_status := p_patch->>'verification_status';

  if v_old.verification_status in ('verified', 'rejected') then
    if v_old.verification_status = v_status then
      return jsonb_build_object(
        'ok', true,
        'id', v_old.id,
        'idempotent', true,
        'verification_status', v_old.verification_status
      );
    end if;

    raise exception 'fee_evidence_status_regression_forbidden';
  end if;

  if v_old.verification_status <> 'pending'
     or v_status not in ('verified', 'rejected')
  then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  update arbitrage.cycle_leg_fee_evidence
  set
    fee_amount = coalesce((p_patch->>'fee_amount')::numeric, fee_amount),
    fee_value_usd = coalesce((p_patch->>'fee_value_usd')::numeric, fee_value_usd),
    evidence_reference = coalesce(p_patch->>'evidence_reference', evidence_reference),
    evidence_digest = coalesce(p_patch->>'evidence_digest', evidence_digest),
    valuation_source = coalesce(p_patch->>'valuation_source', valuation_source),
    valuation_at = coalesce((p_patch->>'valuation_at')::timestamptz, valuation_at),
    verification_status = v_status,
    verification_method = coalesce(p_patch->>'verification_method', verification_method),
    verified_at = case
      when v_status = 'verified'
      then coalesce((p_patch->>'verified_at')::timestamptz, now())
      else null
    end
  where id = p_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_id,
    'idempotent', false,
    'verification_status', v_status
  );
end;
$finalize$;

alter function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb) owner to postgres;

revoke all on function arbitrage.record_execution_fee_evidence(jsonb)
  from public, anon, authenticated;
revoke all on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function arbitrage.record_execution_fee_evidence(jsonb)
  to service_role;
grant execute on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  to service_role;

commit;
;

create unique index if not exists cycle_leg_fee_evidence_native_relay_solana_idempotency
on arbitrage.cycle_leg_fee_evidence (cycle_id, leg_id, transaction_hash, fee_category)
where fee_category in ('other_execution_fee', 'relay_fee')
  and transaction_hash !~ '^0x[0-9a-fA-F]{64}

create or replace function arbitrage.record_execution_fee_evidence(p_row jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $record$
declare
  v_id uuid;
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_cycle uuid;
  v_leg uuid;
  v_hash text;
  v_cat text;
  v_digest text;
  v_source text;
  v_asset text;
  v_amt numeric;
  v_usd numeric;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_row is null then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  v_cycle := nullif(p_row->>'cycle_id', '')::uuid;
  v_leg := nullif(p_row->>'leg_id', '')::uuid;
  v_hash := p_row->>'transaction_hash';
  v_cat := p_row->>'fee_category';
  v_digest := p_row->>'evidence_digest';
  v_source := p_row->>'evidence_source';
  v_asset := p_row->>'fee_asset';
  v_amt := nullif(p_row->>'fee_amount', '')::numeric;
  v_usd := nullif(p_row->>'fee_value_usd', '')::numeric;

  if v_cycle is null
     or v_leg is null
     or v_cat is null
     or v_cat not in ('other_execution_fee', 'relay_fee')
     or v_hash is null
     or btrim(v_hash) = ''
     or v_digest is null
     or v_digest !~ '^[0-9a-fA-F]{64}$'
     or v_source is null
     or v_source not in (
       'solana_rpc_transaction_meta',
       'robinhood_receipt_and_logs',
       'relay_requests_v3_authenticated_api'
     )
     or p_row->>'evidence_reference' is null
     or btrim(p_row->>'evidence_reference') = ''
     or v_asset is null
     or btrim(v_asset) = ''
     or v_amt is null
     or v_amt < 0
     or v_usd is null
     or v_usd < 0
  then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  if not exists (
    select 1
    from arbitrage.cycle_leg_accounting l
    where l.id = v_leg
      and l.cycle_id = v_cycle
      and (
        -- source_tx_hash and legacy tx_hash belong to the origin chain.
        (
          lower(l.from_chain) = 'solana'
          and (l.source_tx_hash = v_hash or l.tx_hash = v_hash)
        )
        or (
          lower(l.from_chain) in ('robinhood', 'robinhood_chain')
          and (
            lower(coalesce(l.source_tx_hash, '')) = lower(v_hash)
            or lower(coalesce(l.tx_hash, '')) = lower(v_hash)
          )
        )
        -- Relay fee evidence is keyed to destination_tx_hash; validate it
        -- with destination-chain hash semantics, not origin-chain semantics.
        or (
          lower(l.to_chain) = 'solana'
          and l.destination_tx_hash = v_hash
        )
        or (
          lower(l.to_chain) in ('robinhood', 'robinhood_chain')
          and lower(coalesce(l.destination_tx_hash, '')) = lower(v_hash)
        )
      )
  ) then
    raise exception 'fee_transaction_not_linked_to_leg';
  end if;

  if v_cat = 'other_execution_fee'
     and (
       (upper(v_asset) = 'SOL' and v_source <> 'solana_rpc_transaction_meta')
       or (upper(v_asset) = 'ETH' and v_source <> 'robinhood_receipt_and_logs')
       or upper(v_asset) not in ('SOL', 'ETH')
     )
  then
    raise exception 'native_fee_source_asset_mismatch';
  end if;

  if v_cat = 'relay_fee'
     and v_source <> 'relay_requests_v3_authenticated_api'
  then
    raise exception 'relay_source_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_cycle::text || ':' || v_leg::text || ':' || v_hash || ':' || v_cat, 0)
  );

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where cycle_id = v_cycle
    and leg_id = v_leg
    and transaction_hash = v_hash
    and fee_category = v_cat
  for update;

  if found then
    if v_old.evidence_digest is distinct from v_digest then
      raise exception 'fee_evidence_digest_conflict' using errcode = '23505';
    end if;

    return jsonb_build_object(
      'ok', true,
      'id', v_old.id,
      'idempotent', true,
      'verification_status', v_old.verification_status
    );
  end if;

  insert into arbitrage.cycle_leg_fee_evidence (
    cycle_id,
    leg_id,
    fee_category,
    fee_asset,
    fee_amount,
    fee_value_usd,
    transaction_hash,
    evidence_source,
    evidence_reference,
    evidence_digest,
    valuation_source,
    verification_status,
    verification_method,
    verified_at,
    observed_at
  )
  values (
    v_cycle,
    v_leg,
    v_cat,
    v_asset,
    v_amt,
    v_usd,
    v_hash,
    v_source,
    p_row->>'evidence_reference',
    v_digest,
    coalesce(p_row->>'valuation_source', 'PENDING'),
    'pending',
    p_row->>'verification_method',
    null,
    coalesce((p_row->>'observed_at')::timestamptz, now())
  )
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'idempotent', false,
    'verification_status', 'pending'
  );
end;
$record$;

create or replace function arbitrage.finalize_execution_fee_evidence(
  p_id uuid,
  p_expected_digest text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $finalize$
declare
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_status text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_id is null or p_patch is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where id = p_id
  for update;

  if not found then
    raise exception 'fee_evidence_not_found';
  end if;

  if v_old.fee_category = 'dflow_transfer_fee' then
    raise exception 'dflow_path_is_separate';
  end if;

  if p_expected_digest is null
     or v_old.evidence_digest is distinct from p_expected_digest
  then
    raise exception 'fee_evidence_digest_conflict' using errcode = '40001';
  end if;

  if p_patch->>'verification_status' is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  if p_patch ? 'evidence_digest'
     and (
       p_patch->>'evidence_digest' is null
       or p_patch->>'evidence_digest' !~ '^[0-9a-fA-F]{64}$'
     )
  then
    raise exception 'invalid_final_evidence_digest';
  end if;

  if p_patch ? 'evidence_reference'
     and coalesce(btrim(p_patch->>'evidence_reference'), '') = ''
  then
    raise exception 'invalid_final_evidence_reference';
  end if;

  if p_patch ? 'fee_amount'
     and (p_patch->>'fee_amount')::numeric < 0
  then
    raise exception 'invalid_final_fee_amount';
  end if;

  if p_patch ? 'fee_value_usd'
     and (p_patch->>'fee_value_usd')::numeric < 0
  then
    raise exception 'invalid_final_fee_value_usd';
  end if;

  v_status := p_patch->>'verification_status';

  if v_old.verification_status in ('verified', 'rejected') then
    if v_old.verification_status = v_status then
      return jsonb_build_object(
        'ok', true,
        'id', v_old.id,
        'idempotent', true,
        'verification_status', v_old.verification_status
      );
    end if;

    raise exception 'fee_evidence_status_regression_forbidden';
  end if;

  if v_old.verification_status <> 'pending'
     or v_status not in ('verified', 'rejected')
  then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  update arbitrage.cycle_leg_fee_evidence
  set
    fee_amount = coalesce((p_patch->>'fee_amount')::numeric, fee_amount),
    fee_value_usd = coalesce((p_patch->>'fee_value_usd')::numeric, fee_value_usd),
    evidence_reference = coalesce(p_patch->>'evidence_reference', evidence_reference),
    evidence_digest = coalesce(p_patch->>'evidence_digest', evidence_digest),
    valuation_source = coalesce(p_patch->>'valuation_source', valuation_source),
    valuation_at = coalesce((p_patch->>'valuation_at')::timestamptz, valuation_at),
    verification_status = v_status,
    verification_method = coalesce(p_patch->>'verification_method', verification_method),
    verified_at = case
      when v_status = 'verified'
      then coalesce((p_patch->>'verified_at')::timestamptz, now())
      else null
    end
  where id = p_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_id,
    'idempotent', false,
    'verification_status', v_status
  );
end;
$finalize$;

revoke all on function arbitrage.record_execution_fee_evidence(jsonb)
  from public, anon, authenticated;
revoke all on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function arbitrage.record_execution_fee_evidence(jsonb)
  to service_role;
grant execute on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  to service_role;

commit;
;

create or replace function arbitrage.record_execution_fee_evidence(p_row jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $record$
declare
  v_id uuid;
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_cycle uuid;
  v_leg uuid;
  v_hash text;
  v_cat text;
  v_digest text;
  v_source text;
  v_asset text;
  v_amt numeric;
  v_usd numeric;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_row is null then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  v_cycle := nullif(p_row->>'cycle_id', '')::uuid;
  v_leg := nullif(p_row->>'leg_id', '')::uuid;
  v_hash := p_row->>'transaction_hash';
  v_cat := p_row->>'fee_category';
  v_digest := p_row->>'evidence_digest';
  v_source := p_row->>'evidence_source';
  v_asset := p_row->>'fee_asset';
  v_amt := nullif(p_row->>'fee_amount', '')::numeric;
  v_usd := nullif(p_row->>'fee_value_usd', '')::numeric;

  if v_cycle is null
     or v_leg is null
     or v_cat is null
     or v_cat not in ('other_execution_fee', 'relay_fee')
     or v_hash is null
     or btrim(v_hash) = ''
     or v_digest is null
     or v_digest !~ '^[0-9a-fA-F]{64}$'
     or v_source is null
     or v_source not in (
       'solana_rpc_transaction_meta',
       'robinhood_receipt_and_logs',
       'relay_requests_v3_authenticated_api'
     )
     or p_row->>'evidence_reference' is null
     or btrim(p_row->>'evidence_reference') = ''
     or v_asset is null
     or btrim(v_asset) = ''
     or v_amt is null
     or v_amt < 0
     or v_usd is null
     or v_usd < 0
  then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  if not exists (
    select 1
    from arbitrage.cycle_leg_accounting l
    where l.id = v_leg
      and l.cycle_id = v_cycle
      and (
        -- source_tx_hash and legacy tx_hash belong to the origin chain.
        (
          lower(l.from_chain) = 'solana'
          and (l.source_tx_hash = v_hash or l.tx_hash = v_hash)
        )
        or (
          lower(l.from_chain) in ('robinhood', 'robinhood_chain')
          and (
            lower(coalesce(l.source_tx_hash, '')) = lower(v_hash)
            or lower(coalesce(l.tx_hash, '')) = lower(v_hash)
          )
        )
        -- Relay fee evidence is keyed to destination_tx_hash; validate it
        -- with destination-chain hash semantics, not origin-chain semantics.
        or (
          lower(l.to_chain) = 'solana'
          and l.destination_tx_hash = v_hash
        )
        or (
          lower(l.to_chain) in ('robinhood', 'robinhood_chain')
          and lower(coalesce(l.destination_tx_hash, '')) = lower(v_hash)
        )
      )
  ) then
    raise exception 'fee_transaction_not_linked_to_leg';
  end if;

  if v_cat = 'other_execution_fee'
     and (
       (upper(v_asset) = 'SOL' and v_source <> 'solana_rpc_transaction_meta')
       or (upper(v_asset) = 'ETH' and v_source <> 'robinhood_receipt_and_logs')
       or upper(v_asset) not in ('SOL', 'ETH')
     )
  then
    raise exception 'native_fee_source_asset_mismatch';
  end if;

  if v_cat = 'relay_fee'
     and v_source <> 'relay_requests_v3_authenticated_api'
  then
    raise exception 'relay_source_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_cycle::text || ':' || v_leg::text || ':' || v_hash || ':' || v_cat, 0)
  );

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where cycle_id = v_cycle
    and leg_id = v_leg
    and transaction_hash = v_hash
    and fee_category = v_cat
  for update;

  if found then
    if v_old.evidence_digest is distinct from v_digest then
      raise exception 'fee_evidence_digest_conflict' using errcode = '23505';
    end if;

    return jsonb_build_object(
      'ok', true,
      'id', v_old.id,
      'idempotent', true,
      'verification_status', v_old.verification_status
    );
  end if;

  insert into arbitrage.cycle_leg_fee_evidence (
    cycle_id,
    leg_id,
    fee_category,
    fee_asset,
    fee_amount,
    fee_value_usd,
    transaction_hash,
    evidence_source,
    evidence_reference,
    evidence_digest,
    valuation_source,
    verification_status,
    verification_method,
    verified_at,
    observed_at
  )
  values (
    v_cycle,
    v_leg,
    v_cat,
    v_asset,
    v_amt,
    v_usd,
    v_hash,
    v_source,
    p_row->>'evidence_reference',
    v_digest,
    coalesce(p_row->>'valuation_source', 'PENDING'),
    'pending',
    p_row->>'verification_method',
    null,
    coalesce((p_row->>'observed_at')::timestamptz, now())
  )
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'idempotent', false,
    'verification_status', 'pending'
  );
end;
$record$;

create or replace function arbitrage.finalize_execution_fee_evidence(
  p_id uuid,
  p_expected_digest text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $finalize$
declare
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_status text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_id is null or p_patch is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where id = p_id
  for update;

  if not found then
    raise exception 'fee_evidence_not_found';
  end if;

  if v_old.fee_category = 'dflow_transfer_fee' then
    raise exception 'dflow_path_is_separate';
  end if;

  if p_expected_digest is null
     or v_old.evidence_digest is distinct from p_expected_digest
  then
    raise exception 'fee_evidence_digest_conflict' using errcode = '40001';
  end if;

  if p_patch->>'verification_status' is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  if p_patch ? 'evidence_digest'
     and (
       p_patch->>'evidence_digest' is null
       or p_patch->>'evidence_digest' !~ '^[0-9a-fA-F]{64}$'
     )
  then
    raise exception 'invalid_final_evidence_digest';
  end if;

  if p_patch ? 'evidence_reference'
     and coalesce(btrim(p_patch->>'evidence_reference'), '') = ''
  then
    raise exception 'invalid_final_evidence_reference';
  end if;

  if p_patch ? 'fee_amount'
     and (p_patch->>'fee_amount')::numeric < 0
  then
    raise exception 'invalid_final_fee_amount';
  end if;

  if p_patch ? 'fee_value_usd'
     and (p_patch->>'fee_value_usd')::numeric < 0
  then
    raise exception 'invalid_final_fee_value_usd';
  end if;

  v_status := p_patch->>'verification_status';

  if v_old.verification_status in ('verified', 'rejected') then
    if v_old.verification_status = v_status then
      return jsonb_build_object(
        'ok', true,
        'id', v_old.id,
        'idempotent', true,
        'verification_status', v_old.verification_status
      );
    end if;

    raise exception 'fee_evidence_status_regression_forbidden';
  end if;

  if v_old.verification_status <> 'pending'
     or v_status not in ('verified', 'rejected')
  then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  update arbitrage.cycle_leg_fee_evidence
  set
    fee_amount = coalesce((p_patch->>'fee_amount')::numeric, fee_amount),
    fee_value_usd = coalesce((p_patch->>'fee_value_usd')::numeric, fee_value_usd),
    evidence_reference = coalesce(p_patch->>'evidence_reference', evidence_reference),
    evidence_digest = coalesce(p_patch->>'evidence_digest', evidence_digest),
    valuation_source = coalesce(p_patch->>'valuation_source', valuation_source),
    valuation_at = coalesce((p_patch->>'valuation_at')::timestamptz, valuation_at),
    verification_status = v_status,
    verification_method = coalesce(p_patch->>'verification_method', verification_method),
    verified_at = case
      when v_status = 'verified'
      then coalesce((p_patch->>'verified_at')::timestamptz, now())
      else null
    end
  where id = p_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_id,
    'idempotent', false,
    'verification_status', v_status
  );
end;
$finalize$;

revoke all on function arbitrage.record_execution_fee_evidence(jsonb)
  from public, anon, authenticated;
revoke all on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function arbitrage.record_execution_fee_evidence(jsonb)
  to service_role;
grant execute on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  to service_role;

commit;
 then v_hash := lower(v_hash); end if;
  v_cat := p_row->>'fee_category';
  v_digest := p_row->>'evidence_digest';
  v_source := p_row->>'evidence_source';
  v_asset := p_row->>'fee_asset';
  v_amt := nullif(p_row->>'fee_amount', '')::numeric;
  v_usd := nullif(p_row->>'fee_value_usd', '')::numeric;

  if v_cycle is null
     or v_leg is null
     or v_cat is null
     or v_cat not in ('other_execution_fee', 'relay_fee')
     or v_hash is null
     or btrim(v_hash) = ''
     or v_digest is null
     or v_digest !~ '^[0-9a-fA-F]{64}$'
     or v_source is null
     or v_source not in (
       'solana_rpc_transaction_meta',
       'robinhood_receipt_and_logs',
       'relay_requests_v3_authenticated_api'
     )
     or p_row->>'evidence_reference' is null
     or btrim(p_row->>'evidence_reference') = ''
     or v_asset is null
     or btrim(v_asset) = ''
     or v_amt is null
     or v_amt < 0
     or v_usd is null
     or v_usd < 0
  then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  if not exists (
    select 1
    from arbitrage.cycle_leg_accounting l
    where l.id = v_leg
      and l.cycle_id = v_cycle
      and (
        -- source_tx_hash and legacy tx_hash belong to the origin chain.
        (
          lower(l.from_chain) = 'solana'
          and (l.source_tx_hash = v_hash or l.tx_hash = v_hash)
        )
        or (
          lower(l.from_chain) in ('robinhood', 'robinhood_chain')
          and (
            lower(coalesce(l.source_tx_hash, '')) = lower(v_hash)
            or lower(coalesce(l.tx_hash, '')) = lower(v_hash)
          )
        )
        -- Relay fee evidence is keyed to destination_tx_hash; validate it
        -- with destination-chain hash semantics, not origin-chain semantics.
        or (
          lower(l.to_chain) = 'solana'
          and l.destination_tx_hash = v_hash
        )
        or (
          lower(l.to_chain) in ('robinhood', 'robinhood_chain')
          and lower(coalesce(l.destination_tx_hash, '')) = lower(v_hash)
        )
      )
  ) then
    raise exception 'fee_transaction_not_linked_to_leg';
  end if;

  if v_cat = 'other_execution_fee'
     and (
       (upper(v_asset) = 'SOL' and v_source <> 'solana_rpc_transaction_meta')
       or (upper(v_asset) = 'ETH' and v_source <> 'robinhood_receipt_and_logs')
       or upper(v_asset) not in ('SOL', 'ETH')
     )
  then
    raise exception 'native_fee_source_asset_mismatch';
  end if;

  if v_cat = 'relay_fee'
     and v_source <> 'relay_requests_v3_authenticated_api'
  then
    raise exception 'relay_source_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_cycle::text || ':' || v_leg::text || ':' || v_hash || ':' || v_cat, 0)
  );

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where cycle_id = v_cycle
    and leg_id = v_leg
    and transaction_hash = v_hash
    and fee_category = v_cat
  for update;

  if found then
    if v_old.evidence_digest is distinct from v_digest then
      raise exception 'fee_evidence_digest_conflict' using errcode = '23505';
    end if;

    return jsonb_build_object(
      'ok', true,
      'id', v_old.id,
      'idempotent', true,
      'verification_status', v_old.verification_status
    );
  end if;

  insert into arbitrage.cycle_leg_fee_evidence (
    cycle_id,
    leg_id,
    fee_category,
    fee_asset,
    fee_amount,
    fee_value_usd,
    transaction_hash,
    evidence_source,
    evidence_reference,
    evidence_digest,
    valuation_source,
    verification_status,
    verification_method,
    verified_at,
    observed_at
  )
  values (
    v_cycle,
    v_leg,
    v_cat,
    v_asset,
    v_amt,
    v_usd,
    v_hash,
    v_source,
    p_row->>'evidence_reference',
    v_digest,
    coalesce(p_row->>'valuation_source', 'PENDING'),
    'pending',
    p_row->>'verification_method',
    null,
    coalesce((p_row->>'observed_at')::timestamptz, now())
  )
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'idempotent', false,
    'verification_status', 'pending'
  );
end;
$record$;

create or replace function arbitrage.finalize_execution_fee_evidence(
  p_id uuid,
  p_expected_digest text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $finalize$
declare
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_status text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_id is null or p_patch is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where id = p_id
  for update;

  if not found then
    raise exception 'fee_evidence_not_found';
  end if;

  if v_old.fee_category = 'dflow_transfer_fee' then
    raise exception 'dflow_path_is_separate';
  end if;

  if p_expected_digest is null
     or v_old.evidence_digest is distinct from p_expected_digest
  then
    raise exception 'fee_evidence_digest_conflict' using errcode = '40001';
  end if;

  if p_patch->>'verification_status' is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  if p_patch ? 'evidence_digest'
     and (
       p_patch->>'evidence_digest' is null
       or p_patch->>'evidence_digest' !~ '^[0-9a-fA-F]{64}$'
     )
  then
    raise exception 'invalid_final_evidence_digest';
  end if;

  if p_patch ? 'evidence_reference'
     and coalesce(btrim(p_patch->>'evidence_reference'), '') = ''
  then
    raise exception 'invalid_final_evidence_reference';
  end if;

  if p_patch ? 'fee_amount'
     and (p_patch->>'fee_amount')::numeric < 0
  then
    raise exception 'invalid_final_fee_amount';
  end if;

  if p_patch ? 'fee_value_usd'
     and (p_patch->>'fee_value_usd')::numeric < 0
  then
    raise exception 'invalid_final_fee_value_usd';
  end if;

  v_status := p_patch->>'verification_status';

  if v_old.verification_status in ('verified', 'rejected') then
    if v_old.verification_status = v_status then
      return jsonb_build_object(
        'ok', true,
        'id', v_old.id,
        'idempotent', true,
        'verification_status', v_old.verification_status
      );
    end if;

    raise exception 'fee_evidence_status_regression_forbidden';
  end if;

  if v_old.verification_status <> 'pending'
     or v_status not in ('verified', 'rejected')
  then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  update arbitrage.cycle_leg_fee_evidence
  set
    fee_amount = coalesce((p_patch->>'fee_amount')::numeric, fee_amount),
    fee_value_usd = coalesce((p_patch->>'fee_value_usd')::numeric, fee_value_usd),
    evidence_reference = coalesce(p_patch->>'evidence_reference', evidence_reference),
    evidence_digest = coalesce(p_patch->>'evidence_digest', evidence_digest),
    valuation_source = coalesce(p_patch->>'valuation_source', valuation_source),
    valuation_at = coalesce((p_patch->>'valuation_at')::timestamptz, valuation_at),
    verification_status = v_status,
    verification_method = coalesce(p_patch->>'verification_method', verification_method),
    verified_at = case
      when v_status = 'verified'
      then coalesce((p_patch->>'verified_at')::timestamptz, now())
      else null
    end
  where id = p_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_id,
    'idempotent', false,
    'verification_status', v_status
  );
end;
$finalize$;

revoke all on function arbitrage.record_execution_fee_evidence(jsonb)
  from public, anon, authenticated;
revoke all on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function arbitrage.record_execution_fee_evidence(jsonb)
  to service_role;
grant execute on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  to service_role;

commit;
;

create unique index if not exists cycle_leg_fee_evidence_native_relay_solana_idempotency
on arbitrage.cycle_leg_fee_evidence (cycle_id, leg_id, transaction_hash, fee_category)
where fee_category in ('other_execution_fee', 'relay_fee')
  and transaction_hash !~ '^0x[0-9a-fA-F]{64}

create or replace function arbitrage.record_execution_fee_evidence(p_row jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $record$
declare
  v_id uuid;
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_cycle uuid;
  v_leg uuid;
  v_hash text;
  v_cat text;
  v_digest text;
  v_source text;
  v_asset text;
  v_amt numeric;
  v_usd numeric;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_row is null then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  v_cycle := nullif(p_row->>'cycle_id', '')::uuid;
  v_leg := nullif(p_row->>'leg_id', '')::uuid;
  v_hash := p_row->>'transaction_hash';
  v_cat := p_row->>'fee_category';
  v_digest := p_row->>'evidence_digest';
  v_source := p_row->>'evidence_source';
  v_asset := p_row->>'fee_asset';
  v_amt := nullif(p_row->>'fee_amount', '')::numeric;
  v_usd := nullif(p_row->>'fee_value_usd', '')::numeric;

  if v_cycle is null
     or v_leg is null
     or v_cat is null
     or v_cat not in ('other_execution_fee', 'relay_fee')
     or v_hash is null
     or btrim(v_hash) = ''
     or v_digest is null
     or v_digest !~ '^[0-9a-fA-F]{64}$'
     or v_source is null
     or v_source not in (
       'solana_rpc_transaction_meta',
       'robinhood_receipt_and_logs',
       'relay_requests_v3_authenticated_api'
     )
     or p_row->>'evidence_reference' is null
     or btrim(p_row->>'evidence_reference') = ''
     or v_asset is null
     or btrim(v_asset) = ''
     or v_amt is null
     or v_amt < 0
     or v_usd is null
     or v_usd < 0
  then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  if not exists (
    select 1
    from arbitrage.cycle_leg_accounting l
    where l.id = v_leg
      and l.cycle_id = v_cycle
      and (
        -- source_tx_hash and legacy tx_hash belong to the origin chain.
        (
          lower(l.from_chain) = 'solana'
          and (l.source_tx_hash = v_hash or l.tx_hash = v_hash)
        )
        or (
          lower(l.from_chain) in ('robinhood', 'robinhood_chain')
          and (
            lower(coalesce(l.source_tx_hash, '')) = lower(v_hash)
            or lower(coalesce(l.tx_hash, '')) = lower(v_hash)
          )
        )
        -- Relay fee evidence is keyed to destination_tx_hash; validate it
        -- with destination-chain hash semantics, not origin-chain semantics.
        or (
          lower(l.to_chain) = 'solana'
          and l.destination_tx_hash = v_hash
        )
        or (
          lower(l.to_chain) in ('robinhood', 'robinhood_chain')
          and lower(coalesce(l.destination_tx_hash, '')) = lower(v_hash)
        )
      )
  ) then
    raise exception 'fee_transaction_not_linked_to_leg';
  end if;

  if v_cat = 'other_execution_fee'
     and (
       (upper(v_asset) = 'SOL' and v_source <> 'solana_rpc_transaction_meta')
       or (upper(v_asset) = 'ETH' and v_source <> 'robinhood_receipt_and_logs')
       or upper(v_asset) not in ('SOL', 'ETH')
     )
  then
    raise exception 'native_fee_source_asset_mismatch';
  end if;

  if v_cat = 'relay_fee'
     and v_source <> 'relay_requests_v3_authenticated_api'
  then
    raise exception 'relay_source_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_cycle::text || ':' || v_leg::text || ':' || v_hash || ':' || v_cat, 0)
  );

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where cycle_id = v_cycle
    and leg_id = v_leg
    and transaction_hash = v_hash
    and fee_category = v_cat
  for update;

  if found then
    if v_old.evidence_digest is distinct from v_digest then
      raise exception 'fee_evidence_digest_conflict' using errcode = '23505';
    end if;

    return jsonb_build_object(
      'ok', true,
      'id', v_old.id,
      'idempotent', true,
      'verification_status', v_old.verification_status
    );
  end if;

  insert into arbitrage.cycle_leg_fee_evidence (
    cycle_id,
    leg_id,
    fee_category,
    fee_asset,
    fee_amount,
    fee_value_usd,
    transaction_hash,
    evidence_source,
    evidence_reference,
    evidence_digest,
    valuation_source,
    verification_status,
    verification_method,
    verified_at,
    observed_at
  )
  values (
    v_cycle,
    v_leg,
    v_cat,
    v_asset,
    v_amt,
    v_usd,
    v_hash,
    v_source,
    p_row->>'evidence_reference',
    v_digest,
    coalesce(p_row->>'valuation_source', 'PENDING'),
    'pending',
    p_row->>'verification_method',
    null,
    coalesce((p_row->>'observed_at')::timestamptz, now())
  )
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'idempotent', false,
    'verification_status', 'pending'
  );
end;
$record$;

create or replace function arbitrage.finalize_execution_fee_evidence(
  p_id uuid,
  p_expected_digest text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $finalize$
declare
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_status text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_id is null or p_patch is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where id = p_id
  for update;

  if not found then
    raise exception 'fee_evidence_not_found';
  end if;

  if v_old.fee_category = 'dflow_transfer_fee' then
    raise exception 'dflow_path_is_separate';
  end if;

  if p_expected_digest is null
     or v_old.evidence_digest is distinct from p_expected_digest
  then
    raise exception 'fee_evidence_digest_conflict' using errcode = '40001';
  end if;

  if p_patch->>'verification_status' is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  if p_patch ? 'evidence_digest'
     and (
       p_patch->>'evidence_digest' is null
       or p_patch->>'evidence_digest' !~ '^[0-9a-fA-F]{64}$'
     )
  then
    raise exception 'invalid_final_evidence_digest';
  end if;

  if p_patch ? 'evidence_reference'
     and coalesce(btrim(p_patch->>'evidence_reference'), '') = ''
  then
    raise exception 'invalid_final_evidence_reference';
  end if;

  if p_patch ? 'fee_amount'
     and (p_patch->>'fee_amount')::numeric < 0
  then
    raise exception 'invalid_final_fee_amount';
  end if;

  if p_patch ? 'fee_value_usd'
     and (p_patch->>'fee_value_usd')::numeric < 0
  then
    raise exception 'invalid_final_fee_value_usd';
  end if;

  v_status := p_patch->>'verification_status';

  if v_old.verification_status in ('verified', 'rejected') then
    if v_old.verification_status = v_status then
      return jsonb_build_object(
        'ok', true,
        'id', v_old.id,
        'idempotent', true,
        'verification_status', v_old.verification_status
      );
    end if;

    raise exception 'fee_evidence_status_regression_forbidden';
  end if;

  if v_old.verification_status <> 'pending'
     or v_status not in ('verified', 'rejected')
  then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  update arbitrage.cycle_leg_fee_evidence
  set
    fee_amount = coalesce((p_patch->>'fee_amount')::numeric, fee_amount),
    fee_value_usd = coalesce((p_patch->>'fee_value_usd')::numeric, fee_value_usd),
    evidence_reference = coalesce(p_patch->>'evidence_reference', evidence_reference),
    evidence_digest = coalesce(p_patch->>'evidence_digest', evidence_digest),
    valuation_source = coalesce(p_patch->>'valuation_source', valuation_source),
    valuation_at = coalesce((p_patch->>'valuation_at')::timestamptz, valuation_at),
    verification_status = v_status,
    verification_method = coalesce(p_patch->>'verification_method', verification_method),
    verified_at = case
      when v_status = 'verified'
      then coalesce((p_patch->>'verified_at')::timestamptz, now())
      else null
    end
  where id = p_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_id,
    'idempotent', false,
    'verification_status', v_status
  );
end;
$finalize$;

revoke all on function arbitrage.record_execution_fee_evidence(jsonb)
  from public, anon, authenticated;
revoke all on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function arbitrage.record_execution_fee_evidence(jsonb)
  to service_role;
grant execute on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  to service_role;

commit;
;

create or replace function arbitrage.record_execution_fee_evidence(p_row jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $record$
declare
  v_id uuid;
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_cycle uuid;
  v_leg uuid;
  v_hash text;
  v_cat text;
  v_digest text;
  v_source text;
  v_asset text;
  v_amt numeric;
  v_usd numeric;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_row is null then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  v_cycle := nullif(p_row->>'cycle_id', '')::uuid;
  v_leg := nullif(p_row->>'leg_id', '')::uuid;
  v_hash := p_row->>'transaction_hash';
  v_cat := p_row->>'fee_category';
  v_digest := p_row->>'evidence_digest';
  v_source := p_row->>'evidence_source';
  v_asset := p_row->>'fee_asset';
  v_amt := nullif(p_row->>'fee_amount', '')::numeric;
  v_usd := nullif(p_row->>'fee_value_usd', '')::numeric;

  if v_cycle is null
     or v_leg is null
     or v_cat is null
     or v_cat not in ('other_execution_fee', 'relay_fee')
     or v_hash is null
     or btrim(v_hash) = ''
     or v_digest is null
     or v_digest !~ '^[0-9a-fA-F]{64}$'
     or v_source is null
     or v_source not in (
       'solana_rpc_transaction_meta',
       'robinhood_receipt_and_logs',
       'relay_requests_v3_authenticated_api'
     )
     or p_row->>'evidence_reference' is null
     or btrim(p_row->>'evidence_reference') = ''
     or v_asset is null
     or btrim(v_asset) = ''
     or v_amt is null
     or v_amt < 0
     or v_usd is null
     or v_usd < 0
  then
    raise exception 'invalid_fee_evidence_payload';
  end if;

  if not exists (
    select 1
    from arbitrage.cycle_leg_accounting l
    where l.id = v_leg
      and l.cycle_id = v_cycle
      and (
        -- source_tx_hash and legacy tx_hash belong to the origin chain.
        (
          lower(l.from_chain) = 'solana'
          and (l.source_tx_hash = v_hash or l.tx_hash = v_hash)
        )
        or (
          lower(l.from_chain) in ('robinhood', 'robinhood_chain')
          and (
            lower(coalesce(l.source_tx_hash, '')) = lower(v_hash)
            or lower(coalesce(l.tx_hash, '')) = lower(v_hash)
          )
        )
        -- Relay fee evidence is keyed to destination_tx_hash; validate it
        -- with destination-chain hash semantics, not origin-chain semantics.
        or (
          lower(l.to_chain) = 'solana'
          and l.destination_tx_hash = v_hash
        )
        or (
          lower(l.to_chain) in ('robinhood', 'robinhood_chain')
          and lower(coalesce(l.destination_tx_hash, '')) = lower(v_hash)
        )
      )
  ) then
    raise exception 'fee_transaction_not_linked_to_leg';
  end if;

  if v_cat = 'other_execution_fee'
     and (
       (upper(v_asset) = 'SOL' and v_source <> 'solana_rpc_transaction_meta')
       or (upper(v_asset) = 'ETH' and v_source <> 'robinhood_receipt_and_logs')
       or upper(v_asset) not in ('SOL', 'ETH')
     )
  then
    raise exception 'native_fee_source_asset_mismatch';
  end if;

  if v_cat = 'relay_fee'
     and v_source <> 'relay_requests_v3_authenticated_api'
  then
    raise exception 'relay_source_required';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_cycle::text || ':' || v_leg::text || ':' || v_hash || ':' || v_cat, 0)
  );

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where cycle_id = v_cycle
    and leg_id = v_leg
    and transaction_hash = v_hash
    and fee_category = v_cat
  for update;

  if found then
    if v_old.evidence_digest is distinct from v_digest then
      raise exception 'fee_evidence_digest_conflict' using errcode = '23505';
    end if;

    return jsonb_build_object(
      'ok', true,
      'id', v_old.id,
      'idempotent', true,
      'verification_status', v_old.verification_status
    );
  end if;

  insert into arbitrage.cycle_leg_fee_evidence (
    cycle_id,
    leg_id,
    fee_category,
    fee_asset,
    fee_amount,
    fee_value_usd,
    transaction_hash,
    evidence_source,
    evidence_reference,
    evidence_digest,
    valuation_source,
    verification_status,
    verification_method,
    verified_at,
    observed_at
  )
  values (
    v_cycle,
    v_leg,
    v_cat,
    v_asset,
    v_amt,
    v_usd,
    v_hash,
    v_source,
    p_row->>'evidence_reference',
    v_digest,
    coalesce(p_row->>'valuation_source', 'PENDING'),
    'pending',
    p_row->>'verification_method',
    null,
    coalesce((p_row->>'observed_at')::timestamptz, now())
  )
  returning id into v_id;

  return jsonb_build_object(
    'ok', true,
    'id', v_id,
    'idempotent', false,
    'verification_status', 'pending'
  );
end;
$record$;

create or replace function arbitrage.finalize_execution_fee_evidence(
  p_id uuid,
  p_expected_digest text,
  p_patch jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $finalize$
declare
  v_old arbitrage.cycle_leg_fee_evidence%rowtype;
  v_status text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service_role_required' using errcode = '42501';
  end if;

  if p_id is null or p_patch is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  select *
  into v_old
  from arbitrage.cycle_leg_fee_evidence
  where id = p_id
  for update;

  if not found then
    raise exception 'fee_evidence_not_found';
  end if;

  if v_old.fee_category = 'dflow_transfer_fee' then
    raise exception 'dflow_path_is_separate';
  end if;

  if p_expected_digest is null
     or v_old.evidence_digest is distinct from p_expected_digest
  then
    raise exception 'fee_evidence_digest_conflict' using errcode = '40001';
  end if;

  if p_patch->>'verification_status' is null then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  if p_patch ? 'evidence_digest'
     and (
       p_patch->>'evidence_digest' is null
       or p_patch->>'evidence_digest' !~ '^[0-9a-fA-F]{64}$'
     )
  then
    raise exception 'invalid_final_evidence_digest';
  end if;

  if p_patch ? 'evidence_reference'
     and coalesce(btrim(p_patch->>'evidence_reference'), '') = ''
  then
    raise exception 'invalid_final_evidence_reference';
  end if;

  if p_patch ? 'fee_amount'
     and (p_patch->>'fee_amount')::numeric < 0
  then
    raise exception 'invalid_final_fee_amount';
  end if;

  if p_patch ? 'fee_value_usd'
     and (p_patch->>'fee_value_usd')::numeric < 0
  then
    raise exception 'invalid_final_fee_value_usd';
  end if;

  v_status := p_patch->>'verification_status';

  if v_old.verification_status in ('verified', 'rejected') then
    if v_old.verification_status = v_status then
      return jsonb_build_object(
        'ok', true,
        'id', v_old.id,
        'idempotent', true,
        'verification_status', v_old.verification_status
      );
    end if;

    raise exception 'fee_evidence_status_regression_forbidden';
  end if;

  if v_old.verification_status <> 'pending'
     or v_status not in ('verified', 'rejected')
  then
    raise exception 'invalid_fee_evidence_transition';
  end if;

  update arbitrage.cycle_leg_fee_evidence
  set
    fee_amount = coalesce((p_patch->>'fee_amount')::numeric, fee_amount),
    fee_value_usd = coalesce((p_patch->>'fee_value_usd')::numeric, fee_value_usd),
    evidence_reference = coalesce(p_patch->>'evidence_reference', evidence_reference),
    evidence_digest = coalesce(p_patch->>'evidence_digest', evidence_digest),
    valuation_source = coalesce(p_patch->>'valuation_source', valuation_source),
    valuation_at = coalesce((p_patch->>'valuation_at')::timestamptz, valuation_at),
    verification_status = v_status,
    verification_method = coalesce(p_patch->>'verification_method', verification_method),
    verified_at = case
      when v_status = 'verified'
      then coalesce((p_patch->>'verified_at')::timestamptz, now())
      else null
    end
  where id = p_id;

  return jsonb_build_object(
    'ok', true,
    'id', p_id,
    'idempotent', false,
    'verification_status', v_status
  );
end;
$finalize$;

revoke all on function arbitrage.record_execution_fee_evidence(jsonb)
  from public, anon, authenticated;
revoke all on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function arbitrage.record_execution_fee_evidence(jsonb)
  to service_role;
grant execute on function arbitrage.finalize_execution_fee_evidence(uuid, text, jsonb)
  to service_role;

commit;
