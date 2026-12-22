-- Enforce the exact USDG handoff between the two three-leg cycles.
-- This migration is review-only until separately approved for database application.

create or replace function arbitrage.validate_round_trip_accounting_link()
returns trigger
language plpgsql
set search_path to pg_catalog, arbitrage
as $function$
declare
  c1 arbitrage.cycle_accounting%rowtype;
  c2 arbitrage.cycle_accounting%rowtype;
begin
  select * into c1 from arbitrage.cycle_accounting where id = new.cycle_1_id;
  select * into c2 from arbitrage.cycle_accounting where id = new.cycle_2_id;

  if c1.id is null or c2.id is null then
    raise exception 'Both cycle accounting records must exist before linking a round trip';
  end if;

  if c1.cycle_type <> 'cycle_1_usdc_to_usdg'
     or c2.cycle_type <> 'cycle_2_usdg_to_usdc'
     or c1.start_asset <> 'USDC' or c1.end_asset <> 'USDG'
     or c2.start_asset <> 'USDG' or c2.end_asset <> 'USDC' then
    raise exception 'Round trip must link the correctly ordered USDC-to-USDG and USDG-to-USDC cycles';
  end if;

  if c1.end_amount is null or c2.start_amount is null
     or c1.end_amount <> c2.start_amount
     or new.usdg_link_amount <> c1.end_amount then
    raise exception 'Cycle 1 USDG output, Cycle 2 USDG input, and recorded link amount must match exactly';
  end if;

  if new.start_usdc_amount <> c1.start_amount then
    raise exception 'Round-trip starting USDC amount must equal Cycle 1 starting amount';
  end if;

  if new.end_usdc_amount is not null
     and (c2.end_amount is null or new.end_usdc_amount <> c2.end_amount) then
    raise exception 'Round-trip ending USDC amount must equal Cycle 2 ending amount';
  end if;

  new.updated_at := now();
  return new;
end;
$function$;

create or replace function arbitrage.guard_cycle_accounting_round_trip_link()
returns trigger
language plpgsql
set search_path to pg_catalog, arbitrage
as $function$
declare
  rt arbitrage.round_trip_accounting%rowtype;
begin
  select * into rt
  from arbitrage.round_trip_accounting
  where cycle_1_id = old.id or cycle_2_id = old.id
  limit 1;

  if rt.id is null then
    return new;
  end if;

  if rt.cycle_1_id = old.id then
    if new.cycle_type <> 'cycle_1_usdc_to_usdg'
       or new.start_asset <> 'USDC' or new.end_asset <> 'USDG'
       or new.start_amount <> rt.start_usdc_amount
       or new.end_amount is null or new.end_amount <> rt.usdg_link_amount then
      raise exception 'Update would break the linked Cycle 1 round-trip accounting invariant';
    end if;
  else
    if new.cycle_type <> 'cycle_2_usdg_to_usdc'
       or new.start_asset <> 'USDG' or new.end_asset <> 'USDC'
       or new.start_amount <> rt.usdg_link_amount
       or (rt.end_usdc_amount is not null and (new.end_amount is null or new.end_amount <> rt.end_usdc_amount)) then
      raise exception 'Update would break the linked Cycle 2 round-trip accounting invariant';
    end if;
  end if;

  return new;
end;
$function$;

drop trigger if exists validate_round_trip_accounting_link on arbitrage.round_trip_accounting;
create trigger validate_round_trip_accounting_link
before insert or update on arbitrage.round_trip_accounting
for each row execute function arbitrage.validate_round_trip_accounting_link();

drop trigger if exists guard_cycle_accounting_round_trip_link on arbitrage.cycle_accounting;
create trigger guard_cycle_accounting_round_trip_link
before update on arbitrage.cycle_accounting
for each row execute function arbitrage.guard_cycle_accounting_round_trip_link();

-- The existing round_trip_accounting foreign keys use ON DELETE RESTRICT so
-- linked cycle rows cannot be removed while their round-trip record exists.
