-- Run after 20261224000200_add_six_leg_cycle_safety_controls.sql.
-- Every mutation is rolled back; this test does not enqueue a real participant or move assets.
begin;

do $$
declare
  v_gate jsonb;
  v_reserve text;
  v_claim text;
  v_release text;
  v_outcome text;
  v_timer text;
  v_scheduler text;
  v_probe_claim text;
begin
  update arbitrage.provider_circuit_breakers
     set state='closed',consecutive_failures=0,open_until=null,
         last_success_at=now(),last_error=null
   where enabled;
  v_gate:=arbitrage.provider_admission_gate();
  if coalesce((v_gate->>'admitted')::boolean,false) is not true then
    raise exception 'TEST FAILED: all fresh provider probes should admit';
  end if;

  perform arbitrage.record_provider_circuit_result('relay',false,'contract test failure 1');
  perform arbitrage.record_provider_circuit_result('relay',false,'contract test failure 2');
  v_gate:=arbitrage.provider_admission_gate();
  if coalesce((v_gate->>'admitted')::boolean,true) is not false then
    raise exception 'TEST FAILED: open Relay breaker must stop admissions';
  end if;

  select pg_get_functiondef('arbitrage.reserve_round_cycle_assets(uuid,text,jsonb,text,boolean,integer,integer)'::regprocedure) into v_reserve;
  select pg_get_functiondef('arbitrage.claim_next_trade(text)'::regprocedure) into v_claim;
  select pg_get_functiondef('arbitrage.release_expired_round_cycle_asset_reservations()'::regprocedure) into v_release;
  select pg_get_functiondef('arbitrage.record_round_cycle_leg_submission_outcome(uuid,text,text,text,text)'::regprocedure) into v_outcome;
  select pg_get_functiondef('arbitrage.expire_round_cycle_leg_submission_deadlines()'::regprocedure) into v_timer;
  select pg_get_functiondef('arbitrage.run_return_cycle_scheduler_tick()'::regprocedure) into v_scheduler;
  select pg_get_functiondef('arbitrage.claim_provider_health_probe(text,integer)'::regprocedure) into v_probe_claim;

  if position('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' in v_reserve)=0 then
    raise exception 'TEST FAILED: reservation function must use the canonical USDC mint';
  end if;
  if position('hashtextextended(p_round_cycle_key,0)' in v_reserve)=0 then
    raise exception 'TEST FAILED: reservation function must lock by cycle key';
  end if;
  if position('provider_admission_gate' in v_claim)=0 then
    raise exception 'TEST FAILED: worker claims must pause behind provider circuit';
  end if;
  if position('where status=''reserved''' in v_release)=0 then
    raise exception 'TEST FAILED: expiry must release only unsubmitted reserved rows';
  end if;
  if position('unknown_submission_must_be_reconciled_not_retried' in v_outcome)=0 then
    raise exception 'TEST FAILED: unknown transaction outcome must reject resubmission';
  end if;
  if position('submission_state=''unknown''' in v_timer)=0 then
    raise exception 'TEST FAILED: expired leg timer must mark outcome unknown';
  end if;
  if position('expire_round_cycle_leg_submission_deadlines' in v_scheduler)=0 then
    raise exception 'TEST FAILED: existing minute scheduler must run per-leg timeout handling';
  end if;
  if position('provider_probe_lease_key' in v_probe_claim)=0 then
    raise exception 'TEST FAILED: health probes must be serialized by a database lease';
  end if;
  if not exists (
    select 1 from pg_trigger
     where tgrelid='arbitrage.trade_queue'::regclass
       and tgname='trade_queue_provider_circuit_guard'
       and not tgisinternal
  ) then
    raise exception 'TEST FAILED: queue insert must have provider circuit guard';
  end if;
  if not exists (
    select 1 from pg_trigger
     where tgrelid='arbitrage.round_cycle_asset_reservations'::regclass
       and tgname='round_cycle_reservation_provider_guard'
       and not tgisinternal
  ) then
    raise exception 'TEST FAILED: reservation insert must have cycle lock and circuit guard';
  end if;
end;
$$;

rollback;
