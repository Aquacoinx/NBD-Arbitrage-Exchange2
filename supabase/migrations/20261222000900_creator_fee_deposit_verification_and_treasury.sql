-- Creator-fee deposit verification, time-aligned USD valuation and separate $30 startup-recovery/working-capital treasury.
alter table arbitrage.creator_fee_revenue_ledger
  add column if not exists deposit_amount_verified_raw text,
  add column if not exists deposit_amount_verified_at timestamptz,
  add column if not exists deposit_receipt_evidence jsonb not null default '{}'::jsonb,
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

create table if not exists arbitrage.creator_fee_startup_recovery_target (
  id smallint primary key check (id=1),
  target_usd numeric(38,18) not null check (target_usd>0),
  recovered_usd numeric(38,18) not null default 0 check (recovered_usd>=0 and recovered_usd<=target_usd),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
insert into arbitrage.creator_fee_startup_recovery_target(id,target_usd,recovered_usd)
values(1,30,0) on conflict(id) do nothing;

create table if not exists arbitrage.creator_fee_startup_recovery_ledger (
  id bigint generated always as identity primary key,
  creator_fee_id uuid not null unique references arbitrage.creator_fee_revenue_ledger(id) on delete restrict,
  idempotency_key text not null unique,
  amount_usd numeric(38,18) not null check(amount_usd>0),
  central_wallet_deposit_tx_hash text not null,
  evidence jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

CREATE OR REPLACE FUNCTION arbitrage.prevent_creator_fee_startup_recovery_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'arbitrage'
AS $function$ begin raise exception 'CREATOR_FEE_STARTUP_RECOVERY_LEDGER_IS_APPEND_ONLY'; end; $function$
;
drop trigger if exists creator_fee_startup_recovery_immutable on arbitrage.creator_fee_startup_recovery_ledger;
create trigger creator_fee_startup_recovery_immutable
before update or delete on arbitrage.creator_fee_startup_recovery_ledger
for each row execute function arbitrage.prevent_creator_fee_startup_recovery_mutation();

alter table arbitrage.creator_fee_startup_recovery_target enable row level security;
alter table arbitrage.creator_fee_startup_recovery_ledger enable row level security;
revoke all on arbitrage.creator_fee_startup_recovery_target from public,anon,authenticated;
revoke all on arbitrage.creator_fee_startup_recovery_ledger from public,anon,authenticated;
grant select,update on arbitrage.creator_fee_startup_recovery_target to service_role;
grant select,insert on arbitrage.creator_fee_startup_recovery_ledger to service_role;
grant usage,select on sequence arbitrage.creator_fee_startup_recovery_ledger_id_seq to service_role;

CREATE OR REPLACE FUNCTION arbitrage.allocate_verified_creator_fee_treasury(p_creator_fee_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'arbitrage'
AS $function$
declare
  v_fee arbitrage.creator_fee_revenue_ledger%rowtype;
  v_target numeric(38,18);
  v_recovered numeric(38,18);
  v_outstanding numeric(38,18);
  v_startup_share numeric(38,18);
  v_startup_recovery numeric(38,18);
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
     or coalesce((v_fee.deposit_valuation_snapshot->>'time_alignment_passed')::boolean,false) is not true
     or v_fee.fee_value_usd<=0
     or v_fee.allocation_bps<>7000
     or v_fee.reserve_allocation_usd<=0
     or v_fee.platform_retained_usd<0
     or abs(v_fee.fee_value_usd-v_fee.reserve_allocation_usd-v_fee.platform_retained_usd)>0.0000000001
     or abs(v_fee.reserve_allocation_usd-round(v_fee.fee_value_usd*0.70,18))>0.0000000001 then
    return jsonb_build_object('ok',false,'error','VERIFIED_DEPOSIT_TIME_ALIGNED_USD_VALUATION_AND_70_30_SPLIT_REQUIRED');
  end if;

  select target_usd,recovered_usd into v_target,v_recovered
  from arbitrage.creator_fee_startup_recovery_target where id=1 for update;
  if not found then return jsonb_build_object('ok',false,'error','CREATOR_FEE_STARTUP_RECOVERY_TARGET_NOT_CONFIGURED'); end if;
  v_outstanding:=greatest(v_target-v_recovered,0);
  v_startup_share:=coalesce(v_fee.reserve_allocation_usd,0);
  v_startup_recovery:=least(v_startup_share,v_outstanding);
  if v_outstanding>0 then
    v_working_capital:=coalesce(v_fee.platform_retained_usd,0)+greatest(v_startup_share-v_startup_recovery,0);
  else
    v_startup_recovery:=0;
    v_working_capital:=coalesce(v_fee.fee_value_usd,0);
  end if;

  if v_startup_recovery>0 then
    insert into arbitrage.creator_fee_startup_recovery_ledger(
      creator_fee_id,idempotency_key,amount_usd,central_wallet_deposit_tx_hash,evidence
    ) values (
      v_fee.id,'creator-fee-startup-recovery:'||v_fee.idempotency_key,
      v_startup_recovery,v_fee.central_wallet_deposit_tx_hash,
      jsonb_build_object(
        'creator_fee_id',v_fee.id,
        'claim_tx_hash',v_fee.claim_tx_hash,
        'deposit_valuation_snapshot',v_fee.deposit_valuation_snapshot,
        'startup_recovery_target_usd',v_target,
        'startup_outstanding_before_usd',v_outstanding,
        'source_reserve_allocation_usd',v_fee.reserve_allocation_usd,
        'recovery_source','verified_creator_fee_reserve_allocation_70_percent',
        'internal_accounting_only',true,'no_wallet_transfer',true
      )
    );
    update arbitrage.creator_fee_startup_recovery_target
    set recovered_usd=recovered_usd+v_startup_recovery,updated_at=now()
    where id=1;
  end if;

  if v_working_capital>0 then
    insert into arbitrage.creator_payout_reserve_ledger(
      idempotency_key,source_type,source_id,direction,amount_usd,status,description,posted_at
    ) values (
      'creator-fee-working-capital:'||v_fee.idempotency_key,
      'creator_fee_allocation',v_fee.id,'credit',v_working_capital,'posted',
      case when v_outstanding>0
        then '30% creator-fee working capital plus any 70% startup recovery allocation exceeding the remaining $30 recovery target'
        else '100% creator-fee working capital after the $30 startup recovery target is met' end,
      now()
    );
  end if;

  v_snapshot:=jsonb_build_object(
    'allocation_policy','70_percent_startup_recovery_30_percent_working_capital_until_30_usd_target_recovered',
    'startup_recovery_target_usd',v_target,
    'startup_recovered_before_usd',v_recovered,
    'startup_outstanding_before_usd',v_outstanding,
    'fee_value_usd',v_fee.fee_value_usd,
    'startup_recovery_share_usd',v_startup_share,
    'startup_recovery_posted_usd',v_startup_recovery,
    'working_capital_posted_usd',v_working_capital,
    'startup_recovered_after_usd',v_recovered+v_startup_recovery,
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

CREATE OR REPLACE FUNCTION arbitrage.finalize_verified_creator_fee_deposit(p_creator_fee_id uuid, p_deposit_tx_hash text, p_evidence jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'arbitrage'
AS $function$
declare
  v_fee arbitrage.creator_fee_revenue_ledger%rowtype;
  v_expected_wallet text;
  v_chain text;
begin
  if p_creator_fee_id is null or nullif(trim(p_deposit_tx_hash),'') is null or p_evidence is null then
    return jsonb_build_object('ok',false,'error','CREATOR_FEE_ID_TX_HASH_AND_RECEIPT_EVIDENCE_REQUIRED');
  end if;
  perform pg_advisory_xact_lock(hashtext('creator_fee_deposit_verification'));
  select * into v_fee from arbitrage.creator_fee_revenue_ledger where id=p_creator_fee_id for update;
  if not found then return jsonb_build_object('ok',false,'error','CREATOR_FEE_RECORD_NOT_FOUND'); end if;
  if v_fee.deposit_status='verified' then
    if v_fee.central_wallet_deposit_tx_hash=p_deposit_tx_hash and v_fee.deposit_verification_source='independent_chain_receipt_verifier' then
      return jsonb_build_object('ok',true,'idempotent_replay',true,'creator_fee_id',v_fee.id,'deposit_status',v_fee.deposit_status,'deposit_valuation_status',v_fee.deposit_valuation_status);
    end if;
    return jsonb_build_object('ok',false,'error','CREATOR_FEE_ALREADY_VERIFIED_WITH_DIFFERENT_DEPOSIT');
  end if;
  if v_fee.deposit_status not in ('awaiting_central_deposit','submitted_for_verification')
     or v_fee.collection_status<>'pending' or v_fee.launchpad_source is null or v_fee.claim_tx_hash is null then
    return jsonb_build_object('ok',false,'error','CLAIMED_FEE_MUST_BE_PENDING_AND_AWAITING_CENTRAL_DEPOSIT');
  end if;
  v_chain:=lower(v_fee.chain);
  v_expected_wallet:=case
    when v_chain='solana' then '6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY'
    when v_chain in ('robinhood','robinhood_chain','4663') then '0x7d2fdbd9d99287c866f97fa161469ce828f52dfa'
    else null end;
  if v_expected_wallet is null then return jsonb_build_object('ok',false,'error','UNSUPPORTED_CREATOR_FEE_DEPOSIT_CHAIN'); end if;
  if p_evidence->>'verifier' is distinct from 'independent_chain_receipt_verifier'
     or p_evidence->>'transaction_hash' is distinct from p_deposit_tx_hash
     or lower(coalesce(p_evidence->>'recipient',''))<>lower(v_expected_wallet)
     or lower(coalesce(p_evidence->>'token_address',''))<>lower(v_fee.token_address)
     or lower(coalesce(p_evidence->>'chain','')) not in (v_chain,case when v_chain='robinhood_chain' then 'robinhood' when v_chain='robinhood' then 'robinhood_chain' else v_chain end)
     or p_evidence->>'success' is distinct from 'true'
     or p_evidence->>'finalized' is distinct from 'true'
     or nullif(p_evidence->>'actual_amount_raw','') is null
     or p_evidence->>'actual_amount_raw' is distinct from p_evidence->>'expected_amount_raw' then
    return jsonb_build_object('ok',false,'error','INDEPENDENT_RECEIPT_EVIDENCE_DOES_NOT_MATCH_CLAIMED_FEE');
  end if;
  if exists(select 1 from arbitrage.creator_fee_revenue_ledger where central_wallet_deposit_tx_hash=p_deposit_tx_hash and id<>p_creator_fee_id) then
    return jsonb_build_object('ok',false,'error','DEPOSIT_TRANSACTION_ALREADY_LINKED_TO_ANOTHER_CREATOR_FEE');
  end if;
  update arbitrage.creator_fee_revenue_ledger
  set deposit_status='verified',
      deposit_amount_verified_raw=p_evidence->>'actual_amount_raw',
      deposit_amount_verified_at=now(),
      central_wallet_address=v_expected_wallet,
      central_wallet_deposit_tx_hash=p_deposit_tx_hash,
      deposit_verified_at=now(),
      deposit_verification_source='independent_chain_receipt_verifier',
      collection_status='confirmed',
      collection_tx_hash=coalesce(collection_tx_hash,p_deposit_tx_hash),
      collected_at=coalesce(collected_at,now()),
      deposit_receipt_evidence=p_evidence,
      deposit_valuation_status='pending',
      deposit_valuation_snapshot='{}'::jsonb,
      deposit_value_verified_at=null
  where id=p_creator_fee_id;
  return jsonb_build_object(
    'ok',true,'creator_fee_id',v_fee.id,'deposit_status','verified',
    'deposit_amount_verified_raw',p_evidence->>'actual_amount_raw',
    'deposit_valuation_status','pending',
    'central_wallet_address',v_expected_wallet,
    'central_wallet_deposit_tx_hash',p_deposit_tx_hash,
    'treasury_allocation_posted',false,
    'next_required','Independently value the deposited token amount in USD before applying the 70/30 startup-recovery and working-capital allocation.',
    'internal_accounting_only',true,'wallet_transfer_enabled',false,'funds_moved',false
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION arbitrage.post_creator_fee_collection(p_idempotency_key text, p_chain text, p_fee_asset text, p_token_address text, p_fee_amount numeric, p_fee_value_usd numeric, p_valuation_source text, p_collection_tx_hash text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'arbitrage'
AS $function$
declare
  v_fee_id uuid;
  v_reserve numeric(38,18);
  v_retained numeric(38,18);
begin
  if p_idempotency_key is null or length(trim(p_idempotency_key))=0 then raise exception 'idempotency key required'; end if;
  if p_fee_amount is null or p_fee_amount<=0 or p_fee_value_usd is null or p_fee_value_usd<=0 then raise exception 'positive fee amount and indicative USD value required'; end if;
  if p_collection_tx_hash is null or length(trim(p_collection_tx_hash))=0 then raise exception 'collection transaction hash required'; end if;
  v_reserve:=round(p_fee_value_usd*0.70,18);
  v_retained:=p_fee_value_usd-v_reserve;
  insert into arbitrage.creator_fee_revenue_ledger(
    idempotency_key,chain,creator_fee_asset,token_address,fee_amount,fee_value_usd,
    valuation_source,allocation_bps,reserve_allocation_usd,platform_retained_usd,
    collection_status,collection_tx_hash,collected_at,deposit_status,deposit_valuation_status
  ) values (
    p_idempotency_key,p_chain,p_fee_asset,p_token_address,p_fee_amount,p_fee_value_usd,
    coalesce(nullif(p_valuation_source,''),'claim_amount_indicative_only'),7000,v_reserve,v_retained,
    'confirmed',p_collection_tx_hash,now(),'awaiting_central_deposit','pending'
  )
  on conflict(idempotency_key) do nothing returning id into v_fee_id;
  if v_fee_id is null then
    select id into v_fee_id from arbitrage.creator_fee_revenue_ledger where idempotency_key=p_idempotency_key;
    if not exists(select 1 from arbitrage.creator_fee_revenue_ledger where id=v_fee_id and collection_status='confirmed' and collection_tx_hash=p_collection_tx_hash and fee_value_usd=p_fee_value_usd) then
      raise exception 'idempotency key already used with different fee data';
    end if;
    return v_fee_id;
  end if;
  -- Do not credit participant payout reserve here. Central-wallet receipt and
  -- independent USD valuation must both be verified before treasury allocation.
  return v_fee_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION arbitrage.recover_startup_capital_from_creator_fee(p_creator_fee_id uuid, p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'arbitrage'
AS $function$
declare
  v_result jsonb;
begin
  if p_creator_fee_id is null or nullif(trim(p_idempotency_key),'') is null then
    return jsonb_build_object('ok',false,'error','creator_fee_id_and_idempotency_key_required');
  end if;
  v_result:=arbitrage.allocate_verified_creator_fee_treasury(p_creator_fee_id);
  return v_result||jsonb_build_object('legacy_entrypoint','delegated_to_creator_fee_startup_recovery_target','idempotency_key',p_idempotency_key);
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
