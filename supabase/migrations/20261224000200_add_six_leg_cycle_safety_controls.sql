-- Extend the existing six-leg queue, inventory reservation and cycle ledger.
-- This migration is intentionally not applied to the hosted database in this task.
-- Submitted/unknown reservations must never be released by an expiry sweep.

create table if not exists arbitrage.provider_circuit_breakers (
  provider_name text primary key check (provider_name in (
    'meteora_dbc','jupiter','pons_family','relay','solana_rpc','robinhood_rpc'
  )),
  enabled boolean not null default true,
  state text not null default 'open' check (state in ('closed','open','half_open')),
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  failure_threshold integer not null default 1 check (failure_threshold between 1 and 10),
  cooldown_seconds integer not null default 300 check (cooldown_seconds between 5 and 3600),
  success_max_age_seconds integer not null default 300 check (success_max_age_seconds between 15 and 3600),
  open_until timestamptz,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);

alter table arbitrage.provider_circuit_breakers enable row level security;
alter table arbitrage.provider_circuit_breakers
  add column if not exists probe_lease_key text,
  add column if not exists probe_lease_until timestamptz;

revoke all on arbitrage.provider_circuit_breakers from public, anon, authenticated, service_role;

-- Relay is deliberately half-open at bootstrap: the last verified probes had no usable route.
insert into arbitrage.provider_circuit_breakers(provider_name,state,failure_threshold,success_max_age_seconds,cooldown_seconds,open_until,last_success_at,last_error)
values
 ('meteora_dbc','closed',1,300,300,null,now(),null),
 ('jupiter','closed',1,300,300,null,now(),null),
 ('pons_family','closed',1,300,300,null,now(),null),
 ('relay','open',1,300,300,now(),null,'awaiting_successful_relay_quote'),
 ('solana_rpc','closed',1,300,300,null,now(),null),
 ('robinhood_rpc','closed',1,300,300,null,now(),null)
on conflict (provider_name) do nothing;

create or replace function arbitrage.provider_admission_gate()
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare
  v_blockers jsonb;
  v_required integer;
  v_ready integer;
begin
  update arbitrage.provider_circuit_breakers
     set state='half_open', updated_at=now()
   where enabled and state='open' and open_until is not null and open_until <= now();

  select count(*) into v_required
    from arbitrage.provider_circuit_breakers where enabled;

  select count(*) into v_ready
    from arbitrage.provider_circuit_breakers
   where enabled and state='closed'
     and last_success_at is not null
     and last_success_at >= now()-make_interval(secs=>success_max_age_seconds);

  select coalesce(jsonb_agg(jsonb_build_object(
    'provider',provider_name,'state',state,'last_success_at',last_success_at,
    'open_until',open_until,'last_error',last_error
  ) order by provider_name),'[]'::jsonb)
    into v_blockers
    from arbitrage.provider_circuit_breakers
   where enabled and not (
     state='closed' and last_success_at is not null
     and last_success_at >= now()-make_interval(secs=>success_max_age_seconds)
   );

  return jsonb_build_object(
    'admitted',v_required > 0 and v_ready=v_required,
    'required_provider_count',v_required,
    'healthy_provider_count',v_ready,
    'blockers',v_blockers,
    'checked_at',now()
  );
end;
$$;

create or replace function arbitrage.record_provider_circuit_result(
  p_provider_name text,
  p_success boolean,
  p_error_message text default null
)
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare
  v_row arbitrage.provider_circuit_breakers%rowtype;
begin
  if p_provider_name is null or p_success is null then
    raise exception 'provider_name and success are required';
  end if;

  select * into v_row
    from arbitrage.provider_circuit_breakers
   where provider_name=p_provider_name and enabled
   for update;
  if not found then raise exception 'unknown_or_disabled_provider: %',p_provider_name; end if;

  if p_success then
    -- A provider still inside its open interval cannot close its own breaker.
    if v_row.state='open' and v_row.open_until is not null and v_row.open_until > now() then
      return jsonb_build_object('ok',true,'provider',p_provider_name,'state','open','success_ignored_during_cooldown',true);
    end if;
    update arbitrage.provider_circuit_breakers
       set state='closed',consecutive_failures=0,open_until=null,
           last_success_at=now(),last_error=null,updated_at=now()
     where provider_name=p_provider_name;
  else
    update arbitrage.provider_circuit_breakers
       set consecutive_failures=consecutive_failures+1,
           state=case when state='half_open' or consecutive_failures+1 >= failure_threshold then 'open' else state end,
           open_until=case when state='half_open' or consecutive_failures+1 >= failure_threshold
                           then now()+make_interval(secs=>cooldown_seconds) else open_until end,
           last_failure_at=now(),
           last_error=left(coalesce(nullif(trim(p_error_message),''),'provider health check failed'),1000),
           updated_at=now()
     where provider_name=p_provider_name;
  end if;

  select * into v_row from arbitrage.provider_circuit_breakers where provider_name=p_provider_name;
  return jsonb_build_object('ok',true,'provider',p_provider_name,'state',v_row.state,
    'consecutive_failures',v_row.consecutive_failures,'last_success_at',v_row.last_success_at,
    'open_until',v_row.open_until);
end;
$$;

revoke all on function arbitrage.provider_admission_gate() from public, anon, authenticated;
revoke all on function arbitrage.record_provider_circuit_result(text,boolean,text) from public, anon, authenticated;
grant execute on function arbitrage.provider_admission_gate() to service_role;
grant execute on function arbitrage.record_provider_circuit_result(text,boolean,text) to service_role;

create or replace function arbitrage.claim_provider_health_probe(p_probe_key text,p_ttl_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
begin
  if nullif(trim(coalesce(p_probe_key,'')),'') is null or p_ttl_seconds<15 or p_ttl_seconds>180 then
    return jsonb_build_object('ok',false,'claimed',false,'reason','invalid_probe_lease_parameters');
  end if;
  perform pg_advisory_xact_lock(hashtext('provider-health-probe-lease'));
  if exists(select 1 from arbitrage.provider_circuit_breakers
    where enabled and probe_lease_until>now() and probe_lease_key is distinct from p_probe_key) then
    return jsonb_build_object('ok',true,'claimed',false,'reason','another_provider_probe_holds_lease');
  end if;
  update arbitrage.provider_circuit_breakers
     set probe_lease_key=p_probe_key,
         probe_lease_until=now()+make_interval(secs=>p_ttl_seconds),
         updated_at=now()
   where enabled;
  return jsonb_build_object('ok',true,'claimed',true,'probe_lease_key',p_probe_key,
    'probe_lease_until',now()+make_interval(secs=>p_ttl_seconds));
end;
$$;

create or replace function arbitrage.release_provider_health_probe(p_probe_key text)
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare v_released integer;
begin
  update arbitrage.provider_circuit_breakers
     set probe_lease_key=null,probe_lease_until=null,updated_at=now()
   where probe_lease_key=p_probe_key;
  get diagnostics v_released=row_count;
  return jsonb_build_object('ok',true,'released_rows',v_released);
end;
$$;

revoke all on function arbitrage.claim_provider_health_probe(text,integer) from public, anon, authenticated;
revoke all on function arbitrage.release_provider_health_probe(text) from public, anon, authenticated;
grant execute on function arbitrage.claim_provider_health_probe(text,integer) to service_role;
grant execute on function arbitrage.release_provider_health_probe(text) to service_role;


create or replace function arbitrage.guard_queue_admission_circuit()
returns trigger
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare v_gate jsonb;
begin
  v_gate:=arbitrage.provider_admission_gate();
  if coalesce((v_gate->>'admitted')::boolean,false) is not true then
    raise exception 'provider_health_unavailable_cycle_admission_paused';
  end if;
  return new;
end;
$$;

drop trigger if exists trade_queue_provider_circuit_guard on arbitrage.trade_queue;
create trigger trade_queue_provider_circuit_guard
before insert on arbitrage.trade_queue
for each row execute function arbitrage.guard_queue_admission_circuit();

alter table arbitrage.round_cycle_asset_reservations
  drop constraint if exists round_cycle_asset_reservations_status_check;
alter table arbitrage.round_cycle_asset_reservations
  add constraint round_cycle_asset_reservations_status_check
  check (status = any (array['reserved'::text,'pending'::text,'consumed'::text,'released'::text,'expired'::text]));

alter table arbitrage.cycle_leg_accounting
  add column if not exists submission_state text not null default 'not_started',
  add column if not exists submission_idempotency_key text,
  add column if not exists submission_intent_ref text,
  add column if not exists submission_started_at timestamptz,
  add column if not exists submission_deadline_at timestamptz,
  add column if not exists last_status_checked_at timestamptz,
  add column if not exists status_unknown_since timestamptz,
  add column if not exists status_check_attempts integer not null default 0,
  add column if not exists quote_deadline_at timestamptz;

alter table arbitrage.cycle_leg_accounting
  add constraint cycle_leg_accounting_submission_state_check
  check (submission_state = any (array[
    'not_started'::text,'intent_recorded'::text,'submitted'::text,
    'unknown'::text,'confirmed'::text,'failed_final'::text
  ]));
alter table arbitrage.cycle_leg_accounting
  add constraint cycle_leg_accounting_status_check_attempts_check
  check (status_check_attempts >= 0);

create unique index if not exists cycle_leg_accounting_submission_idempotency_key_uidx
  on arbitrage.cycle_leg_accounting(submission_idempotency_key)
  where submission_idempotency_key is not null;

create index if not exists cycle_leg_accounting_submission_deadline_idx
  on arbitrage.cycle_leg_accounting(submission_deadline_at)
  where submission_state in ('intent_recorded','submitted');

create or replace function arbitrage.guard_round_cycle_reservation_insert()
returns trigger
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare
  v_gate jsonb;
  v_max integer;
  v_active integer;
begin
  perform pg_advisory_xact_lock(hashtext('round-cycle-inventory-reservations'));
  perform pg_advisory_xact_lock(hashtextextended(new.round_cycle_key,0));

  v_gate:=arbitrage.provider_admission_gate();
  if coalesce((v_gate->>'admitted')::boolean,false) is not true then
    raise exception 'provider_health_unavailable_cycle_admission_paused';
  end if;

  select max_concurrent_cycles into v_max
    from arbitrage.queue_controls where singleton=true;
  select count(distinct round_cycle_key) into v_active
    from arbitrage.round_cycle_asset_reservations
   where status in ('reserved','pending')
     and (status='pending' or expires_at>now())
     and round_cycle_key<>new.round_cycle_key;
  if v_active >= coalesce(v_max,1) then
    raise exception 'maximum_concurrent_round_cycles_reached';
  end if;
  return new;
end;
$$;

drop trigger if exists round_cycle_reservation_provider_guard on arbitrage.round_cycle_asset_reservations;
create trigger round_cycle_reservation_provider_guard
before insert on arbitrage.round_cycle_asset_reservations
for each row execute function arbitrage.guard_round_cycle_reservation_insert();

revoke all on function arbitrage.guard_queue_admission_circuit() from public, anon, authenticated;
revoke all on function arbitrage.guard_round_cycle_reservation_insert() from public, anon, authenticated;

create or replace function arbitrage.record_round_cycle_leg_submission_intent(
  p_leg_id uuid,
  p_idempotency_key text,
  p_intent_ref text,
  p_timeout_seconds integer default 45
)
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare
  v_cycle_id uuid;
  v_cycle_key text;
  v_leg arbitrage.cycle_leg_accounting%rowtype;
  v_queue arbitrage.trade_queue%rowtype;
  v_reservations integer;
begin
  if p_leg_id is null or length(trim(coalesce(p_idempotency_key,''))) < 12
     or length(trim(coalesce(p_intent_ref,'')))=0
     or p_timeout_seconds < 15 or p_timeout_seconds > 300 then
    return jsonb_build_object('ok',false,'reason','invalid_submission_intent_parameters');
  end if;

  select cycle_id into v_cycle_id from arbitrage.cycle_leg_accounting where id=p_leg_id;
  if not found then return jsonb_build_object('ok',false,'reason','cycle_leg_not_found'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_cycle_id::text,0));

  select * into v_leg from arbitrage.cycle_leg_accounting where id=p_leg_id for update;
  if v_leg.submission_state <> 'not_started' then
    if v_leg.submission_idempotency_key=p_idempotency_key then
      return jsonb_build_object('ok',true,'idempotent_replay',true,
        'submission_state',v_leg.submission_state,'submission_intent_ref',v_leg.submission_intent_ref,
        'transaction_submission_enabled',false);
    end if;
    return jsonb_build_object('ok',false,'reason','submission_already_started_no_retry',
      'submission_state',v_leg.submission_state);
  end if;
  if v_leg.status not in ('quoted','simulated') then
    return jsonb_build_object('ok',false,'reason','leg_not_in_quote_or_simulation_state');
  end if;

  select cycle_key into v_cycle_key from arbitrage.cycle_accounting where id=v_cycle_id;
  select * into v_queue from arbitrage.trade_queue
   where round_cycle_key=v_cycle_key and cycle_direction in ('entry','return')
   order by created_at desc limit 1 for update;
  if not found or v_queue.quote_expires_at is null or v_queue.quote_expires_at <= now() then
    return jsonb_build_object('ok',false,'reason','cycle_queue_or_fresh_quote_missing');
  end if;

  select count(*) into v_reservations
    from arbitrage.round_cycle_asset_reservations
   where round_cycle_key=v_cycle_key and queue_id=v_queue.id and status in ('reserved','pending');
  if v_reservations=0 then
    return jsonb_build_object('ok',false,'reason','active_cycle_inventory_reservations_missing');
  end if;

  update arbitrage.round_cycle_asset_reservations
     set status='pending',updated_at=now()
   where round_cycle_key=v_cycle_key and queue_id=v_queue.id and status='reserved';

  update arbitrage.cycle_leg_accounting
     set submission_state='intent_recorded',
         submission_idempotency_key=p_idempotency_key,
         submission_intent_ref=p_intent_ref,
         submission_started_at=now(),
         submission_deadline_at=least(v_queue.quote_expires_at,now()+make_interval(secs=>p_timeout_seconds)),
         quote_deadline_at=v_queue.quote_expires_at,
         last_status_checked_at=now(),
         status_unknown_since=null
   where id=p_leg_id
   returning * into v_leg;

  insert into arbitrage.queue_events(queue_id,event_type,details)
  values(v_queue.id,'cycle_leg_submission_intent_recorded',jsonb_build_object(
    'cycle_id',v_cycle_id,'leg_id',p_leg_id,'submission_intent_ref',p_intent_ref,
    'submission_state','intent_recorded','broadcasting_enabled',false
  ));

  return jsonb_build_object('ok',true,'idempotent_replay',false,
    'leg_id',p_leg_id,'submission_state',v_leg.submission_state,
    'submission_deadline_at',v_leg.submission_deadline_at,
    'reservation_status','pending','transaction_submission_enabled',false,
    'signing_enabled',false,'broadcasting_enabled',false,'funds_moved',false);
end;
$$;

create or replace function arbitrage.record_round_cycle_leg_submission_outcome(
  p_leg_id uuid,
  p_idempotency_key text,
  p_target_state text,
  p_tx_hash text default null,
  p_evidence_ref text default null
)
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare
  v_cycle_id uuid;
  v_leg arbitrage.cycle_leg_accounting%rowtype;
  v_next text;
begin
  if p_target_state not in ('submitted','unknown','confirmed','failed_final') then
    return jsonb_build_object('ok',false,'reason','unsupported_submission_state');
  end if;
  if p_target_state in ('unknown','confirmed','failed_final') and nullif(trim(coalesce(p_evidence_ref,'')),'') is null then
    return jsonb_build_object('ok',false,'reason','independent_status_evidence_required');
  end if;
  if p_target_state in ('submitted','confirmed') and nullif(trim(coalesce(p_tx_hash,'')),'') is null then
    return jsonb_build_object('ok',false,'reason','transaction_hash_required');
  end if;

  select cycle_id into v_cycle_id from arbitrage.cycle_leg_accounting where id=p_leg_id;
  if not found then return jsonb_build_object('ok',false,'reason','cycle_leg_not_found'); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_cycle_id::text,0));
  select * into v_leg from arbitrage.cycle_leg_accounting where id=p_leg_id for update;

  if v_leg.submission_idempotency_key is distinct from p_idempotency_key then
    return jsonb_build_object('ok',false,'reason','submission_idempotency_key_mismatch');
  end if;
  if v_leg.submission_state in ('confirmed','failed_final') then
    return jsonb_build_object('ok',v_leg.submission_state=p_target_state,'idempotent_replay',true,
      'submission_state',v_leg.submission_state);
  end if;
  if v_leg.submission_state='unknown' and p_target_state='submitted' then
    return jsonb_build_object('ok',false,'reason','unknown_submission_must_be_reconciled_not_retried');
  end if;
  if v_leg.submission_state not in ('intent_recorded','submitted','unknown') then
    return jsonb_build_object('ok',false,'reason','submission_state_transition_not_allowed');
  end if;
  if v_leg.submission_state='unknown' and p_target_state not in ('confirmed','failed_final','unknown') then
    return jsonb_build_object('ok',false,'reason','unknown_submission_requires_terminal_chain_evidence');
  end if;

  v_next:=p_target_state;
  update arbitrage.cycle_leg_accounting
     set submission_state=v_next,
         status=case when v_next='submitted' then 'submitted'
                     when v_next='confirmed' then 'confirmed'
                     when v_next='failed_final' then 'failed'
                     else status end,
         tx_hash=coalesce(p_tx_hash,tx_hash),
         last_status_checked_at=now(),
         status_unknown_since=case when v_next='unknown' then coalesce(status_unknown_since,now()) else status_unknown_since end,
         status_check_attempts=status_check_attempts+case when v_next in ('unknown','confirmed','failed_final') then 1 else 0 end
   where id=p_leg_id
   returning * into v_leg;

  if v_next='unknown' then
    update arbitrage.trade_queue q
       set status='awaiting_review',cycle_stage='blocked',
           failure_reason='Transaction submission outcome unknown; do not retry or release inventory.',
           updated_at=now()
     where q.round_cycle_key=(select cycle_key from arbitrage.cycle_accounting where id=v_cycle_id)
       and q.status not in ('completed','failed','expired','cancelled','rejected');
  end if;

  insert into arbitrage.queue_events(queue_id,event_type,details)
  select q.id,'cycle_leg_submission_state_changed',jsonb_build_object(
    'leg_id',p_leg_id,'submission_state',v_next,'tx_hash',p_tx_hash,
    'evidence_ref',p_evidence_ref,'retry_allowed',false
  ) from arbitrage.trade_queue q
  where q.round_cycle_key=(select cycle_key from arbitrage.cycle_accounting where id=v_cycle_id)
  limit 1;

  return jsonb_build_object('ok',true,'submission_state',v_leg.submission_state,
    'status_check_attempts',v_leg.status_check_attempts,
    'retry_allowed',false,'reservation_release_allowed',false);
end;
$$;

create or replace function arbitrage.expire_round_cycle_leg_submission_deadlines()
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare v_count integer;
begin
  with timed_out as (
    update arbitrage.cycle_leg_accounting
       set submission_state='unknown',
           status_unknown_since=coalesce(status_unknown_since,now()),
           last_status_checked_at=now(),
           status_check_attempts=status_check_attempts+1
     where submission_state in ('intent_recorded','submitted')
       and submission_deadline_at is not null
       and submission_deadline_at <= now()
     returning cycle_id,id
  )
  select count(*) into v_count from timed_out;

  update arbitrage.trade_queue q
     set status='awaiting_review',cycle_stage='blocked',
         failure_reason='Per-leg submission timer expired with unknown transaction outcome; automatic retry disabled.',
         updated_at=now()
   where q.round_cycle_key in (
     select c.cycle_key from arbitrage.cycle_accounting c
     join arbitrage.cycle_leg_accounting l on l.cycle_id=c.id
     where l.submission_state='unknown'
   )
     and q.status not in ('completed','failed','expired','cancelled','rejected');

  return jsonb_build_object('ok',true,'timed_out_legs_marked_unknown',v_count,
    'automatic_retry_enabled',false,'pending_reservations_released',false);
end;
$$;

create or replace function arbitrage.release_expired_round_cycle_asset_reservations()
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_catalog
as $$
declare
  r record;
  v_released integer := 0;
begin
  perform pg_advisory_xact_lock(hashtext('round-cycle-inventory-reservations'));
  for r in
    select * from arbitrage.round_cycle_asset_reservations
     where status='reserved' and expires_at<=now()
     order by expires_at
     for update skip locked
  loop
    update arbitrage.inventory
       set reserved_amount=greatest(0,reserved_amount-r.amount),updated_at=now()
     where chain=r.chain and lower(token_address)=lower(r.token_address);
    update arbitrage.round_cycle_asset_reservations
       set status='expired',updated_at=now()
     where id=r.id and status='reserved';
    v_released:=v_released+1;
  end loop;

  update arbitrage.trade_queue q
     set status='expired',cycle_stage='expired',updated_at=now()
   where q.id in (
     select distinct queue_id from arbitrage.round_cycle_asset_reservations
      where status='expired' and expires_at<=now()
   )
     and q.status in ('queued','awaiting_review')
     and not exists (
       select 1 from arbitrage.round_cycle_asset_reservations a
        where a.queue_id=q.id and a.status in ('reserved','pending')
     )
     and not exists (
       select 1 from arbitrage.cycle_accounting c
       join arbitrage.cycle_leg_accounting l on l.cycle_id=c.id
        where c.cycle_key=q.round_cycle_key
          and l.submission_state in ('intent_recorded','submitted','unknown')
     );

  return jsonb_build_object('ok',true,'expired_reservations_released',v_released,
    'pending_reservations_released',false,'trading_enabled',false,
    'signing_enabled',false,'broadcasting_enabled',false);
end;
$$;

create or replace function arbitrage.run_return_cycle_scheduler_tick()
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, public
as $$
declare
  v_result jsonb;
  v_status text;
  v_batch uuid;
  v_timeouts jsonb;
  v_expired jsonb;
begin
  v_timeouts:=arbitrage.expire_round_cycle_leg_submission_deadlines();
  v_expired:=arbitrage.release_expired_round_cycle_asset_reservations();
  v_result:=arbitrage.get_return_cycle_batch_worklist(10);
  v_status:=coalesce(v_result->>'scheduler_status','error');
  v_batch:=nullif(v_result #>> '{head_batch,batch_id}','')::uuid;

  insert into arbitrage.return_cycle_scheduler_runs(scheduler_status,head_batch_id,result)
  values(v_status,v_batch,v_result||jsonb_build_object(
    'submission_timeouts',v_timeouts,'expired_pre_submission_reservations',v_expired
  ));

  delete from arbitrage.return_cycle_scheduler_runs
   where created_at<now()-interval '7 days';

  return jsonb_build_object('ok',coalesce((v_result->>'ok')::boolean,false),
    'scheduler_status',v_status,'head_batch_id',v_batch,'run_logged',true,
    'submission_timeouts',v_timeouts,'expired_pre_submission_reservations',v_expired,
    'trading_started',false,'funds_moved',false);
end;
$$;

revoke all on function arbitrage.record_round_cycle_leg_submission_intent(uuid,text,text,integer) from public, anon, authenticated;
revoke all on function arbitrage.record_round_cycle_leg_submission_outcome(uuid,text,text,text,text) from public, anon, authenticated;
revoke all on function arbitrage.expire_round_cycle_leg_submission_deadlines() from public, anon, authenticated;
grant execute on function arbitrage.record_round_cycle_leg_submission_intent(uuid,text,text,integer) to service_role;
grant execute on function arbitrage.record_round_cycle_leg_submission_outcome(uuid,text,text,text,text) to service_role;
grant execute on function arbitrage.expire_round_cycle_leg_submission_deadlines() to service_role;

comment on table arbitrage.provider_circuit_breakers is
  'Private provider health state. New cycle admissions require fresh successful read-only probes for Meteora DBC, Jupiter, PonsFamily, Relay and both chain RPCs.';
comment on column arbitrage.round_cycle_asset_reservations.status is
  'pending is sticky: expiry sweeps must never release inventory while any transaction outcome is unknown.';
comment on column arbitrage.cycle_leg_accounting.submission_state is
  'At-most-once submission state. unknown is terminal for automatic retry; only independent chain evidence can resolve it.';


-- Reuse the existing reservation RPC, correcting the USDC mint identity and adding the per-cycle lock.
CREATE OR REPLACE FUNCTION arbitrage.reserve_round_cycle_assets(p_queue_id uuid, p_round_cycle_key text, p_asset_requirements jsonb, p_idempotency_key text, p_quotes_verified boolean DEFAULT false, p_max_snapshot_age_seconds integer DEFAULT 60, p_ttl_seconds integer DEFAULT 120)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'arbitrage', 'public'
AS $function$
declare
 q arbitrage.trade_queue%rowtype;
 v_item record;
 v_chain text;
 v_address text;
 v_inventory arbitrage.inventory%rowtype;
 v_existing_count integer;
 v_created integer := 0;
 v_expiry timestamptz;
 v_result jsonb := '[]'::jsonb;
 v_amount numeric;
begin
 if p_queue_id is null or coalesce(trim(p_round_cycle_key),'')='' or coalesce(trim(p_idempotency_key),'')='' then
   return jsonb_build_object('ok',false,'reason','missing_required_parameters');
 end if;
 if jsonb_typeof(p_asset_requirements) <> 'object' or p_asset_requirements = '{}'::jsonb then
   return jsonb_build_object('ok',false,'reason','asset_requirements_must_be_nonempty_object');
 end if;
 if not coalesce(p_quotes_verified,false) then
   return jsonb_build_object('ok',false,'reason','fresh_executable_quotes_not_verified');
 end if;
 if p_max_snapshot_age_seconds < 1 or p_max_snapshot_age_seconds > 300 or p_ttl_seconds < 15 or p_ttl_seconds > 300 then
   return jsonb_build_object('ok',false,'reason','invalid_snapshot_age_or_reservation_ttl');
 end if;

 perform pg_advisory_xact_lock(hashtext('round-cycle-inventory-reservations'));
 perform pg_advisory_xact_lock(hashtextextended(p_round_cycle_key,0));
 select * into q from arbitrage.trade_queue where id=p_queue_id for update;
 if not found then return jsonb_build_object('ok',false,'reason','queue_item_not_found'); end if;
 if q.round_cycle_key is distinct from p_round_cycle_key or q.cycle_direction not in ('entry','return') then
   return jsonb_build_object('ok',false,'reason','queue_cycle_identity_mismatch');
 end if;
 if q.status not in ('queued','awaiting_review') then
   return jsonb_build_object('ok',false,'reason','queue_item_not_reservable','queue_status',q.status);
 end if;
 if q.quote_expires_at is null or q.quote_expires_at <= now()
    or coalesce((q.quote_snapshot->>'all_legs_quoted')::boolean,false) is not true
    or coalesce((q.quote_snapshot->>'balances_verified')::boolean,false) is not true
    or coalesce((q.quote_snapshot->>'liquidity_verified')::boolean,false) is not true then
   return jsonb_build_object('ok',false,'reason','queue_quote_evidence_missing_or_expired');
 end if;

 select count(*) into v_existing_count
 from arbitrage.round_cycle_asset_reservations
 where idempotency_key=p_idempotency_key;
 if v_existing_count > 0 then
   if exists(select 1 from arbitrage.round_cycle_asset_reservations
      where idempotency_key=p_idempotency_key and (queue_id<>p_queue_id or round_cycle_key<>p_round_cycle_key)) then
     return jsonb_build_object('ok',false,'reason','idempotency_key_reused_for_different_cycle');
   end if;
   return jsonb_build_object('ok',true,'idempotent_replay',true,'reservations',
     (select coalesce(jsonb_agg(jsonb_build_object('asset',asset_symbol,'amount',amount,'status',status,'expires_at',expires_at)),'[]'::jsonb)
      from arbitrage.round_cycle_asset_reservations where idempotency_key=p_idempotency_key));
 end if;

 for v_item in select key as symbol, value as amount_text from jsonb_each_text(p_asset_requirements) order by key loop
   begin v_amount := v_item.amount_text::numeric;
   exception when others then return jsonb_build_object('ok',false,'reason','invalid_asset_amount','asset',v_item.symbol); end;
   if v_amount <= 0 then return jsonb_build_object('ok',false,'reason','asset_amount_must_be_positive','asset',v_item.symbol); end if;
   case v_item.symbol
    when 'NBD' then v_chain:='solana'; v_address:='Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx';
    when 'USDC' then v_chain:='solana'; v_address:='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    when 'NBB' then v_chain:='robinhood'; v_address:='0xfc786a3d29753aea901020c628e57354a1361690';
    when 'USDG' then v_chain:='robinhood'; v_address:='0x5fc5360d0400a0fd4f2af552add042d716f1d168';
    else return jsonb_build_object('ok',false,'reason','unsupported_asset','asset',v_item.symbol);
   end case;
   select * into v_inventory from arbitrage.inventory
    where chain=v_chain and upper(token_symbol)=v_item.symbol and lower(token_address)=lower(v_address)
    for update;
   if not found then return jsonb_build_object('ok',false,'reason','inventory_record_missing','asset',v_item.symbol); end if;
   if v_inventory.verification_status <> 'verified' or v_inventory.observed_at is null
      or v_inventory.observed_at < now() - make_interval(secs=>p_max_snapshot_age_seconds) then
     return jsonb_build_object('ok',false,'reason','inventory_snapshot_stale_or_unverified','asset',v_item.symbol,
       'observed_at',v_inventory.observed_at);
   end if;
   if v_inventory.available_amount - v_inventory.reserved_amount < v_amount then
     return jsonb_build_object('ok',false,'reason','insufficient_free_inventory','asset',v_item.symbol,
       'free_amount',v_inventory.available_amount-v_inventory.reserved_amount,'required_amount',v_amount);
   end if;
 end loop;

 v_expiry := least(q.quote_expires_at, now()+make_interval(secs=>p_ttl_seconds));
 for v_item in select key as symbol, value as amount_text from jsonb_each_text(p_asset_requirements) order by key loop
   v_amount := v_item.amount_text::numeric;
   case v_item.symbol
    when 'NBD' then v_chain:='solana'; v_address:='Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx';
    when 'USDC' then v_chain:='solana'; v_address:='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    when 'NBB' then v_chain:='robinhood'; v_address:='0xfc786a3d29753aea901020c628e57354a1361690';
    when 'USDG' then v_chain:='robinhood'; v_address:='0x5fc5360d0400a0fd4f2af552add042d716f1d168';
   end case;
   update arbitrage.inventory set reserved_amount=reserved_amount+v_amount,updated_at=now()
    where chain=v_chain and upper(token_symbol)=v_item.symbol and lower(token_address)=lower(v_address);
   insert into arbitrage.round_cycle_asset_reservations(round_cycle_key,queue_id,asset_symbol,chain,token_address,amount,idempotency_key,expires_at)
    values(p_round_cycle_key,p_queue_id,v_item.symbol,v_chain,v_address,v_amount,p_idempotency_key,v_expiry);
   v_created:=v_created+1;
 end loop;
 update arbitrage.trade_queue set cycle_stage='queued',updated_at=now()
  where id=p_queue_id;
 return jsonb_build_object('ok',true,'reserved_count',v_created,'expires_at',v_expiry,
   'reservations',(select jsonb_agg(jsonb_build_object('asset',asset_symbol,'amount',amount,'chain',chain))
    from arbitrage.round_cycle_asset_reservations where idempotency_key=p_idempotency_key),
   'trading_enabled',false,'signing_enabled',false,'broadcasting_enabled',false,'payouts_enabled',false);
end $function$



-- Pause worker claims as well as new admissions while any required provider/RPC is unhealthy.
CREATE OR REPLACE FUNCTION arbitrage.claim_next_trade(p_worker_id text)
 RETURNS SETOF arbitrage.trade_queue
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_controls arbitrage.queue_controls%rowtype;
  v_active integer;
  v_gate jsonb;
begin
  if p_worker_id is null or length(trim(p_worker_id)) < 8 then
    raise exception 'A valid worker identifier is required';
  end if;

  select * into v_controls
  from arbitrage.queue_controls
  where singleton=true
  for update;

  if not coalesce(v_controls.queue_enabled,false) then
    return;
  end if;

  v_gate := arbitrage.provider_admission_gate();
  if coalesce((v_gate->>'admitted')::boolean,false) is not true then
    return;
  end if;

  update arbitrage.trade_queue
  set status='expired', failure_reason='Queue entry expired before worker claim',
      lease_owner=null, lease_until=null, updated_at=now()
  where status='queued' and expires_at <= now();

  update arbitrage.trade_queue
  set status='failed', failure_reason='Worker lease expired; manual review required',
      lease_owner=null, lease_until=null, updated_at=now()
  where status='checking' and lease_until <= now();

  select count(*) into v_active
  from arbitrage.trade_queue
  where status in ('checking','awaiting_signature','executing','partial')
    and (lease_until is null or lease_until > now());

  if v_active >= v_controls.max_concurrent_cycles then
    return;
  end if;

  return query
  with candidate as (
    select id
    from arbitrage.trade_queue
    where status='queued' and expires_at > now()
    order by created_at asc, queue_position asc, id asc
    for update skip locked
    limit 1
  )
  update arbitrage.trade_queue q
  set status='checking',
      lease_owner=p_worker_id,
      lease_until=now()+interval '30 seconds',
      attempts=attempts+1,
      updated_at=now()
  from candidate c
  where q.id=c.id
  returning q.*;
end;
$function$

