-- Creator-fee deposit amount verification and separately valued treasury allocation.
alter table arbitrage.creator_fee_revenue_ledger
  add column if not exists deposit_amount_verified_raw text,
  add column if not exists deposit_amount_verified_at timestamptz,
  add column if not exists deposit_valuation_status text not null default 'pending',
  add column if not exists deposit_valuation_snapshot jsonb not null default '{}'::jsonb,
  add column if not exists deposit_value_verified_at timestamptz,
  add column if not exists treasury_allocation_status text not null default 'pending',
  add column if not exists treasury_allocation_snapshot jsonb not null default '{}'::jsonb;

alter table arbitrage.creator_fee_revenue_ledger
  drop constraint if exists creator_fee_revenue_ledger_deposit_valuation_status_check;
alter table arbitrage.creator_fee_revenue_ledger
  add constraint creator_fee_revenue_ledger_deposit_valuation_status_check
  check (deposit_valuation_status in ('pending','verified','rejected'));

alter table arbitrage.creator_fee_revenue_ledger
  drop constraint if exists creator_fee_revenue_ledger_treasury_allocation_status_check;
alter table arbitrage.creator_fee_revenue_ledger
  add constraint creator_fee_revenue_ledger_treasury_allocation_status_check
  check (treasury_allocation_status in ('pending','posted','rejected'));

CREATE OR REPLACE FUNCTION arbitrage.allocate_verified_creator_fee_treasury(p_creator_fee_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'arbitrage'
AS $function$
declare
  v_fee arbitrage.creator_fee_revenue_ledger%rowtype;
  v_cycle_key text;
  v_allocated numeric(38,18);
  v_recovered numeric(38,18);
  v_outstanding numeric(38,18);
  v_startup_share numeric(38,18);
  v_startup_recovery numeric(38,18);
  v_existing_recovery numeric(38,18);
  v_working_capital numeric(38,18);
  v_expected_wallet text;
  v_snapshot jsonb;
begin
  if p_creator_fee_id is null then return jsonb_build_object('ok',false,'error','CREATOR_FEE_ID_REQUIRED'); end if;
  perform pg_advisory_xact_lock(hashtext('creator_fee_treasury_allocation'));
  select * into v_fee from arbitrage.creator_fee_revenue_ledger where id=p_creator_fee_id for update;
  if not found then return jsonb_build_object('ok',false,'error','CREATOR_FEE_RECORD_NOT_FOUND'); end if;
  if v_fee.treasury_allocation_status='posted' then
    return jsonb_build_object('ok',true,'idempotent_replay',true,'creator_fee_id',v_fee.id,'treasury_allocation_snapshot',v_fee.treasury_allocation_snapshot);
  end if;
  v_expected_wallet:=case when lower(v_fee.chain)='solana'
    then '6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY'
    when lower(v_fee.chain) in ('robinhood','robinhood_chain','4663')
    then '0x7d2fdbd9d99287c866f97fa161469ce828f52dfa' else null end;
  if v_fee.deposit_status<>'verified'
     or v_fee.deposit_verification_source<>'independent_chain_receipt_verifier'
     or v_fee.central_wallet_address is distinct from v_expected_wallet
     or v_fee.central_wallet_deposit_tx_hash is null
     or v_fee.deposit_amount_verified_raw is null
     or v_fee.deposit_amount_verified_at is null
     or v_fee.deposit_valuation_status<>'verified'
     or v_fee.deposit_value_verified_at is null
     or coalesce((v_fee.deposit_valuation_snapshot->>'independent_sources_passed')::boolean,false) is not true
     or v_fee.deposit_valuation_snapshot->>'input_amount_raw' is distinct from v_fee.deposit_amount_verified_raw
     or v_fee.fee_value_usd<=0
     or v_fee.reserve_allocation_usd<=0
     or v_fee.platform_retained_usd<0 then
    return jsonb_build_object('ok',false,'error','VERIFIED_DEPOSIT_AND_INDEPENDENT_USD_VALUATION_REQUIRED');
  end if;

  select x.cycle_key,x.allocated,x.recovered,greatest(x.allocated-x.recovered,0)
    into v_cycle_key,v_allocated,v_recovered,v_outstanding
  from (
    select cycle_key,
      coalesce(sum(amount_usd) filter(where event_type='capital_allocated'),0) as allocated,
      coalesce(sum(amount_usd) filter(where event_type in ('principal_returned','capital_replenished')),0) as recovered,
      max(recorded_at) as last_event_at
    from arbitrage.startup_capital_ledger group by cycle_key
  ) x
  where x.allocated>x.recovered
  order by x.last_event_at desc limit 1;

  v_outstanding:=coalesce(v_outstanding,0);
  v_startup_share:=coalesce(v_fee.reserve_allocation_usd,0);
  select coalesce(sum(amount_usd),0) into v_existing_recovery
  from arbitrage.startup_capital_ledger
  where evidence->>'creator_fee_id'=v_fee.id::text and event_type='capital_replenished';
  if v_existing_recovery>0 then
    if v_existing_recovery>v_startup_share then
      return jsonb_build_object('ok',false,'error','EXISTING_STARTUP_RECOVERY_EXCEEDS_THIS_CREATOR_FEE_70_PERCENT_SHARE');
    end if;
    v_startup_recovery:=v_existing_recovery;
    v_working_capital:=coalesce(v_fee.platform_retained_usd,0)+greatest(v_startup_share-v_existing_recovery,0);
  else
    v_startup_recovery:=least(v_startup_share,v_outstanding);
    if v_outstanding>0 then
      v_working_capital:=coalesce(v_fee.platform_retained_usd,0)+greatest(v_startup_share-v_startup_recovery,0);
    else
      v_startup_recovery:=0;
      v_working_capital:=coalesce(v_fee.fee_value_usd,0);
    end if;
  end if;

  if v_startup_recovery>0 and v_cycle_key is not null and v_existing_recovery=0 then
    insert into arbitrage.startup_capital_ledger(
      cycle_key,idempotency_key,event_type,amount_usd,chain,token_symbol,token_address,tx_hash,evidence
    ) values (
      v_cycle_key,'creator-fee-startup-recovery:'||v_fee.idempotency_key,
      'capital_replenished',v_startup_recovery,v_fee.chain,v_fee.creator_fee_asset,
      v_fee.token_address,v_fee.central_wallet_deposit_tx_hash,
      jsonb_build_object(
        'creator_fee_id',v_fee.id,
        'claim_tx_hash',v_fee.claim_tx_hash,
        'central_wallet_deposit_tx_hash',v_fee.central_wallet_deposit_tx_hash,
        'deposit_valuation_snapshot',v_fee.deposit_valuation_snapshot,
        'source_reserve_allocation_usd',v_fee.reserve_allocation_usd,
        'recovery_source','verified_creator_fee_reserve_allocation_70_percent',
        'internal_accounting_only',true,'no_wallet_transfer',true
      )
    ) on conflict(idempotency_key) do nothing;
  end if;

  if v_working_capital>0 then
    insert into arbitrage.creator_payout_reserve_ledger(
      idempotency_key,source_type,source_id,direction,amount_usd,status,description,posted_at
    ) values (
      'creator-fee-working-capital:'||v_fee.idempotency_key,
      'creator_fee_allocation',v_fee.id,'credit',v_working_capital,'posted',
      case when v_outstanding>0
        then '30% creator-fee working capital plus startup recovery allocation exceeding outstanding principal'
        else '100% creator-fee working capital after startup capital recovery completed' end,
      now()
    ) on conflict(idempotency_key) do nothing;
  end if;

  v_snapshot:=jsonb_build_object(
    'allocation_policy','70_percent_startup_recovery_30_percent_working_capital_until_startup_recovered',
    'fee_value_usd',v_fee.fee_value_usd,
    'startup_recovery_share_usd',v_startup_share,
    'startup_recovery_posted_usd',v_startup_recovery,
    'working_capital_posted_usd',v_working_capital,
    'startup_outstanding_before_usd',v_outstanding,
    'central_wallet_deposit_tx_hash',v_fee.central_wallet_deposit_tx_hash,
    'deposit_valuation_snapshot',v_fee.deposit_valuation_snapshot,
    'internal_accounting_only',true,'no_wallet_transfer',true
  );
  update arbitrage.creator_fee_revenue_ledger
  set treasury_allocation_status='posted',treasury_allocation_snapshot=v_snapshot
  where id=p_creator_fee_id;

  return jsonb_build_object('ok',true,'creator_fee_id',v_fee.id,'treasury_allocation_status','posted','treasury_allocation_snapshot',v_snapshot,'wallet_transfer_enabled',false,'funds_moved',false);
end;
$function$
;

revoke all on function arbitrage.finalize_verified_creator_fee_deposit(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function arbitrage.finalize_verified_creator_fee_deposit(uuid,text,jsonb) to service_role;
revoke all on function arbitrage.allocate_verified_creator_fee_treasury(uuid) from public,anon,authenticated;
grant execute on function arbitrage.allocate_verified_creator_fee_treasury(uuid) to service_role;
revoke all on function arbitrage.recover_startup_capital_from_creator_fee(uuid,text) from public,anon,authenticated;
grant execute on function arbitrage.recover_startup_capital_from_creator_fee(uuid,text) to service_role;
revoke all on function arbitrage.post_creator_fee_collection(text,text,text,text,numeric,numeric,text,text) from public,anon,authenticated;
grant execute on function arbitrage.post_creator_fee_collection(text,text,text,text,numeric,numeric,text,text) to service_role;
