-- Atomic, quote-only creation of the linked two-cycle / six-leg accounting skeleton.
-- No transaction hashes, fees, settlement status, P&L or funds movement are fabricated.
-- Review-only candidate: do not apply to the production database without separate approval.

create or replace function arbitrage.record_quoted_round_trip_snapshot(
  p_round_trip_key text,
  p_legs jsonb
)
returns jsonb
language plpgsql
set search_path to pg_catalog, arbitrage
as $function$
declare
  v_cycle_1_id uuid;
  v_cycle_2_id uuid;
  v_cycle_1_number bigint;
  v_cycle_2_number bigint;
  v_count integer;
  v_c1_l1 record;
  v_c1_l2 record;
  v_c1_l3 record;
  v_c2_l1 record;
  v_c2_l2 record;
  v_c2_l3 record;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'service_role_required' using errcode='42501';
  end if;

  if p_round_trip_key is null
     or length(trim(p_round_trip_key)) < 8
     or length(trim(p_round_trip_key)) > 100
     or p_round_trip_key !~ '^[A-Za-z0-9:_-]+$' then
    raise exception 'invalid_round_trip_key';
  end if;
  if p_legs is null or jsonb_typeof(p_legs) <> 'array' then
    raise exception 'six_leg_quote_array_required';
  end if;
  if jsonb_array_length(p_legs) <> 6 then
    raise exception 'exactly_six_leg_quote_records_required';
  end if;

  perform pg_advisory_xact_lock(hashtext('arbitrage.round_trip:' || p_round_trip_key));
  if exists(select 1 from arbitrage.round_trip_accounting where round_trip_key=p_round_trip_key) then
    raise exception 'round_trip_key_already_exists';
  end if;

  perform pg_advisory_xact_lock(hashtext('arbitrage.cycle_accounting.sequence'));
  select coalesce(max(cycle_number),0)+1 into v_cycle_1_number
  from arbitrage.cycle_accounting;
  v_cycle_2_number := v_cycle_1_number + 1;

  select count(*) into v_count
  from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,
    leg_number smallint,
    from_chain text,
    from_asset text,
    from_token_address text,
    input_amount numeric,
    to_chain text,
    to_asset text,
    to_token_address text,
    output_amount numeric,
    input_value_usd numeric,
    output_value_usd numeric,
    price_impact_bps integer,
    quote_provider text,
    quote_reference text,
    observed_at timestamptz
  )
  where x.cycle_index in (1,2) and x.leg_number between 1 and 3;
  if v_count <> 6 then raise exception 'invalid_cycle_or_leg_number'; end if;

  if (select count(*) from jsonb_to_recordset(p_legs) as x(cycle_index smallint) where x.cycle_index=1) <> 3
     or (select count(*) from jsonb_to_recordset(p_legs) as x(cycle_index smallint) where x.cycle_index=2) <> 3
     or (select count(distinct (x.cycle_index,x.leg_number)) from jsonb_to_recordset(p_legs) as x(cycle_index smallint,leg_number smallint)) <> 6 then
    raise exception 'each_cycle_must_have_exactly_three_unique_legs';
  end if;

  if exists (
    select 1
    from jsonb_to_recordset(p_legs) as x(
      cycle_index smallint, leg_number smallint, from_chain text, from_asset text,
      from_token_address text, input_amount numeric, to_chain text, to_asset text,
      to_token_address text, output_amount numeric, input_value_usd numeric,
      output_value_usd numeric, price_impact_bps integer, quote_provider text,
      quote_reference text, observed_at timestamptz
    )
    where x.input_amount is null or x.input_amount <= 0
       or x.output_amount is null or x.output_amount <= 0
       or coalesce(trim(x.quote_provider),'') = ''
       or coalesce(trim(x.quote_reference),'') = ''
       or x.observed_at is null
       or x.observed_at > now() + interval '10 seconds'
       or x.observed_at < now() - interval '60 seconds'
       or (x.input_value_usd is not null and x.input_value_usd < 0)
       or (x.output_value_usd is not null and x.output_value_usd < 0)
       or (upper(x.from_asset) in ('USDC','NBD','USDG') and scale(x.input_amount)>6)
       or (upper(x.from_asset)='NBB' and scale(x.input_amount)>18)
       or (upper(x.to_asset) in ('USDC','NBD','USDG') and scale(x.output_amount)>6)
       or (upper(x.to_asset)='NBB' and scale(x.output_amount)>18)
       or (x.price_impact_bps is not null and x.price_impact_bps not between -10000 and 10000)
  ) then
    raise exception 'invalid_or_stale_quote_leg_fields';
  end if;

  -- Canonical token identity and the exact six-leg route order.
  if exists (
    select 1
    from jsonb_to_recordset(p_legs) as x(
      cycle_index smallint, leg_number smallint, from_chain text, from_asset text,
      from_token_address text, input_amount numeric, to_chain text, to_asset text,
      to_token_address text, output_amount numeric, input_value_usd numeric,
      output_value_usd numeric, price_impact_bps integer, quote_provider text,
      quote_reference text, observed_at timestamptz
    )
    where not (
      (x.cycle_index=1 and x.leg_number=1 and lower(x.from_chain)='solana' and upper(x.from_asset)='USDC'
        and x.from_token_address='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
        and lower(x.to_chain)='solana' and upper(x.to_asset)='NBD'
        and x.to_token_address='Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx')
      or
      (x.cycle_index=1 and x.leg_number=2 and lower(x.from_chain)='solana' and upper(x.from_asset)='NBD'
        and x.from_token_address='Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx'
        and lower(x.to_chain)='robinhood' and upper(x.to_asset)='NBB'
        and lower(x.to_token_address)='0xfc786a3d29753aea901020c628e57354a1361690')
      or
      (x.cycle_index=1 and x.leg_number=3 and lower(x.from_chain)='robinhood' and upper(x.from_asset)='NBB'
        and lower(x.from_token_address)='0xfc786a3d29753aea901020c628e57354a1361690'
        and lower(x.to_chain)='robinhood' and upper(x.to_asset)='USDG'
        and lower(x.to_token_address)='0x5fc5360d0400a0fd4f2af552add042d716f1d168')
      or
      (x.cycle_index=2 and x.leg_number=1 and lower(x.from_chain)='robinhood' and upper(x.from_asset)='USDG'
        and lower(x.from_token_address)='0x5fc5360d0400a0fd4f2af552add042d716f1d168'
        and lower(x.to_chain)='robinhood' and upper(x.to_asset)='NBB'
        and lower(x.to_token_address)='0xfc786a3d29753aea901020c628e57354a1361690')
      or
      (x.cycle_index=2 and x.leg_number=2 and lower(x.from_chain)='robinhood' and upper(x.from_asset)='NBB'
        and lower(x.from_token_address)='0xfc786a3d29753aea901020c628e57354a1361690'
        and lower(x.to_chain)='solana' and upper(x.to_asset)='NBD'
        and x.to_token_address='Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx')
      or
      (x.cycle_index=2 and x.leg_number=3 and lower(x.from_chain)='solana' and upper(x.from_asset)='NBD'
        and x.from_token_address='Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx'
        and lower(x.to_chain)='solana' and upper(x.to_asset)='USDC'
        and x.to_token_address='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
    )
  ) then
    raise exception 'six_leg_asset_chain_or_token_identity_does_not_match_required_route';
  end if;

  -- Enforce the provider for each same-chain leg and allow either Relay or
  -- the central-wallet quote engine for the two cross-chain conversion legs.
  if exists (
    select 1
    from jsonb_to_recordset(p_legs) as x(
      cycle_index smallint, leg_number smallint, quote_provider text
    )
    where
      ((x.cycle_index=1 and x.leg_number=1) or (x.cycle_index=2 and x.leg_number=3))
        and lower(trim(x.quote_provider)) not like '%jupiter%'
      or ((x.cycle_index=1 and x.leg_number=3) or (x.cycle_index=2 and x.leg_number=1))
        and lower(trim(x.quote_provider)) not like '%pons%'
      or ((x.cycle_index=1 and x.leg_number=2) or (x.cycle_index=2 and x.leg_number=2))
        and lower(trim(x.quote_provider)) not in ('relay','internal_central_wallet')
  ) then
    raise exception 'quote_provider_does_not_match_six_leg_route';
  end if;

  -- Quote fees are already reflected in quoted output unless separately reconciled.
  -- This snapshot therefore stores zero fee fields; verified fee rows are added later.
  select * into v_c1_l1 from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  ) where x.cycle_index=1 and x.leg_number=1;
  select * into v_c1_l2 from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  ) where x.cycle_index=1 and x.leg_number=2;
  select * into v_c1_l3 from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  ) where x.cycle_index=1 and x.leg_number=3;
  select * into v_c2_l1 from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  ) where x.cycle_index=2 and x.leg_number=1;
  select * into v_c2_l2 from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  ) where x.cycle_index=2 and x.leg_number=2;
  select * into v_c2_l3 from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  ) where x.cycle_index=2 and x.leg_number=3;

  if v_c1_l1.output_amount <> v_c1_l2.input_amount
     or v_c1_l2.output_amount <> v_c1_l3.input_amount
     or v_c2_l1.output_amount <> v_c2_l2.input_amount
     or v_c2_l2.output_amount <> v_c2_l3.input_amount then
    raise exception 'within_cycle_leg_amount_continuity_mismatch';
  end if;
  if v_c1_l3.output_amount <> v_c2_l1.input_amount then
    raise exception 'cycle_1_usdg_output_must_equal_cycle_2_usdg_input';
  end if;

  insert into arbitrage.cycle_accounting (
    cycle_number,cycle_key,cycle_type,status,start_chain,start_asset,start_token_address,
    start_amount,start_value_usd,end_chain,end_asset,end_token_address,end_amount,end_value_usd,
    total_cost_usd,reserve_support_usd
  ) values (
    v_cycle_1_number,p_round_trip_key||':cycle1','cycle_1_usdc_to_usdg','quoted',
    'solana','USDC','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    v_c1_l1.input_amount,v_c1_l1.input_value_usd,'robinhood','USDG',
    '0x5fc5360d0400a0fd4f2af552add042d716f1d168',v_c1_l3.output_amount,v_c1_l3.output_value_usd,0,0
  ) returning id into v_cycle_1_id;

  insert into arbitrage.cycle_accounting (
    cycle_number,cycle_key,cycle_type,status,start_chain,start_asset,start_token_address,
    start_amount,start_value_usd,end_chain,end_asset,end_token_address,end_amount,end_value_usd,
    total_cost_usd,reserve_support_usd
  ) values (
    v_cycle_2_number,p_round_trip_key||':cycle2','cycle_2_usdg_to_usdc','quoted',
    'robinhood','USDG','0x5fc5360d0400a0fd4f2af552add042d716f1d168',
    v_c2_l1.input_amount,v_c2_l1.input_value_usd,'solana','USDC',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',v_c2_l3.output_amount,v_c2_l3.output_value_usd,0,0
  ) returning id into v_cycle_2_id;

  insert into arbitrage.cycle_leg_accounting (
    cycle_id,leg_number,from_chain,from_asset,from_token_address,input_amount,
    to_chain,to_asset,to_token_address,output_amount,input_value_usd,output_value_usd,
    price_impact_bps,swap_fee_usd,platform_fee_usd,gas_fee_usd,quote_provider,quote_reference,
    status,observed_at
  )
  select case when x.cycle_index=1 then v_cycle_1_id else v_cycle_2_id end,
    x.leg_number,lower(x.from_chain),upper(x.from_asset),case when lower(x.from_chain)='robinhood' then lower(x.from_token_address) else x.from_token_address end,x.input_amount,
    lower(x.to_chain),upper(x.to_asset),case when lower(x.to_chain)='robinhood' then lower(x.to_token_address) else x.to_token_address end,x.output_amount,x.input_value_usd,x.output_value_usd,
    x.price_impact_bps,0,0,0,x.quote_provider,x.quote_reference,'quoted',x.observed_at
  from jsonb_to_recordset(p_legs) as x(
    cycle_index smallint,leg_number smallint,from_chain text,from_asset text,from_token_address text,
    input_amount numeric,to_chain text,to_asset text,to_token_address text,output_amount numeric,
    input_value_usd numeric,output_value_usd numeric,price_impact_bps integer,quote_provider text,
    quote_reference text,observed_at timestamptz
  )
  order by x.cycle_index,x.leg_number;

  insert into arbitrage.round_trip_accounting (
    round_trip_key,cycle_1_id,cycle_2_id,status,usdg_link_amount,start_usdc_amount,
    end_usdc_amount,total_cost_usd
  ) values (
    p_round_trip_key,v_cycle_1_id,v_cycle_2_id,'quoted',v_c1_l3.output_amount,
    v_c1_l1.input_amount,v_c2_l3.output_amount,0
  );

  return jsonb_build_object(
    'ok',true,'round_trip_key',p_round_trip_key,
    'cycle_1_id',v_cycle_1_id,'cycle_2_id',v_cycle_2_id,
    'cycle_1_number',v_cycle_1_number,'cycle_2_number',v_cycle_2_number,
    'legs_inserted',6,'status','quoted',
    'usdg_handoff_amount',v_c1_l3.output_amount,
    'usdg_handoff_exact_match',true,
    'fee_fields_recorded_usd',0,
    'fees_require_separate_verified_evidence',true,
    'settlement_proven',false,'pnl_eligible',false,
    'trading_enabled',false,'signing_enabled',false,'broadcasting_enabled',false,
    'approvals_enabled',false,'swaps_enabled',false,'transfers_enabled',false,
    'payouts_enabled',false,'funds_moved',false
  );
end;
$function$;

revoke all on function arbitrage.record_quoted_round_trip_snapshot(text,jsonb) from public;
revoke all on function arbitrage.record_quoted_round_trip_snapshot(text,jsonb) from anon;
revoke all on function arbitrage.record_quoted_round_trip_snapshot(text,jsonb) from authenticated;
grant execute on function arbitrage.record_quoted_round_trip_snapshot(text,jsonb) to service_role;
