create or replace function arbitrage.reconcile_inventory_snapshot(
  p_account_id uuid,
  p_observed_balance_raw numeric,
  p_observed_at timestamptz,
  p_chain_reference text,
  p_evidence_source text,
  p_evidence_ref text,
  p_finality_confirmed boolean,
  p_idempotency_key text
)
returns jsonb
language plpgsql
set search_path to arbitrage, pg_temp
as $function$
declare
  v_account arbitrage.inventory_ledger_accounts%rowtype;
  v_existing arbitrage.inventory_balance_snapshots%rowtype;
  v_locked numeric(78,0);
  v_spendable numeric(78,0);
  v_discrepancy numeric(78,0);
  v_status text;
  v_snapshot_id uuid;
begin
  if p_observed_balance_raw is null or p_observed_balance_raw < 0 then
    raise exception 'observed balance must be non-negative';
  end if;
  if coalesce(length(trim(p_chain_reference)),0)=0
     or coalesce(length(trim(p_evidence_ref)),0)=0
     or coalesce(length(trim(p_idempotency_key)),0)<12 then
    raise exception 'chain reference, evidence ref and idempotency key are required';
  end if;
  if p_evidence_source not in ('solana_finalized_rpc','robinhood_finalized_rpc') then
    raise exception 'unsupported evidence source';
  end if;

  select * into v_existing
  from arbitrage.inventory_balance_snapshots
  where idempotency_key=p_idempotency_key;
  if found then
    if v_existing.account_id<>p_account_id
       or v_existing.observed_balance_raw<>p_observed_balance_raw then
      raise exception 'idempotency key conflict';
    end if;
    return jsonb_build_object(
      'ok',true,'replayed',true,'snapshot_id',v_existing.id,
      'reconciliation_status',v_existing.reconciliation_status
    );
  end if;

  select * into v_account
  from arbitrage.inventory_ledger_accounts
  where id=p_account_id
  for update;
  if not found then raise exception 'inventory account not found'; end if;
  if (v_account.chain='solana' and p_evidence_source<>'solana_finalized_rpc')
     or (v_account.chain='robinhood' and p_evidence_source<>'robinhood_finalized_rpc') then
    raise exception 'evidence source does not match account chain';
  end if;
  if p_observed_at is null or p_observed_at>now()+interval '30 seconds' then
    raise exception 'invalid observation timestamp';
  end if;
  if v_account.balance_observed_at is not null
     and p_observed_at<=v_account.balance_observed_at then
    raise exception 'snapshot is not newer than the current account observation';
  end if;

  -- Both reserved and pending buckets are unavailable to new allocations.
  v_locked:=v_account.reserved_raw+v_account.pending_raw;
  v_discrepancy:=greatest(v_locked-p_observed_balance_raw,0);
  if not p_finality_confirmed then v_status:='invalid';
  elsif now()-p_observed_at>interval '10 minutes' then v_status:='stale';
  elsif v_discrepancy>0 then v_status:='deficit';
  else v_status:='matched';
  end if;
  v_spendable:=case when v_status='matched' then p_observed_balance_raw-v_locked else 0 end;

  insert into arbitrage.inventory_balance_snapshots
    (account_id,idempotency_key,observed_balance_raw,observed_at,chain_reference,
     evidence_source,evidence_ref,finality_confirmed,reconciliation_status,
     expected_reserved_raw,discrepancy_raw,spendable_after_raw)
  values
    (p_account_id,p_idempotency_key,p_observed_balance_raw,p_observed_at,p_chain_reference,
     p_evidence_source,p_evidence_ref,p_finality_confirmed,v_status,
     v_locked,v_discrepancy,v_spendable)
  returning id into v_snapshot_id;

  update arbitrage.inventory_ledger_accounts
  set reconciliation_status=v_status,
      spendable_enabled=(v_status='matched'),
      discrepancy_raw=v_discrepancy,
      last_snapshot_id=v_snapshot_id,
      last_reconciled_at=case when v_status='matched' then now() else last_reconciled_at end,
      balance_snapshot_ref=p_evidence_ref,
      balance_observed_at=p_observed_at,
      available_raw=v_spendable,
      updated_at=now()
  where id=p_account_id;

  if p_observed_balance_raw>0 then
    insert into arbitrage.inventory_ledger_journal
      (account_id,idempotency_key,event_type,from_bucket,to_bucket,amount_raw,evidence_ref,metadata)
    values
      (p_account_id,'snapshot:'||p_idempotency_key,'balance_reconciliation',
       'chain_observed','available',p_observed_balance_raw,p_evidence_ref,
       jsonb_build_object(
         'snapshot_id',v_snapshot_id,
         'status',v_status,
         'observed_balance_raw',p_observed_balance_raw,
         'reserved_raw',v_account.reserved_raw,
         'pending_raw',v_account.pending_raw,
         'locked_raw',v_locked,
         'discrepancy_raw',v_discrepancy,
         'chain_reference',p_chain_reference
       ));
  end if;

  return jsonb_build_object(
    'ok',true,'replayed',false,'snapshot_id',v_snapshot_id,
    'reconciliation_status',v_status,'spendable_enabled',(v_status='matched'),
    'available_raw',v_spendable,'reserved_raw',v_account.reserved_raw,
    'pending_raw',v_account.pending_raw,'locked_raw',v_locked,
    'discrepancy_raw',v_discrepancy
  );
end;
$function$;
