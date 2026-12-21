create or replace function arbitrage.initialize_inventory_ledger_from_finalized_inventory()
returns jsonb
language plpgsql
security definer
set search_path = arbitrage, pg_temp
as $function$
declare
  v_row record;
  v_account_id uuid;
  v_existing_decimals smallint;
  v_reserved_raw numeric(78,0);
  v_observed_raw numeric(78,0);
  v_result jsonb;
  v_items jsonb := '[]'::jsonb;
  v_count integer := 0;
  v_source text;
  v_evidence_ref text;
  v_idempotency_key text;
begin
  if coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' then
    raise exception 'service_role is required';
  end if;

  perform pg_advisory_xact_lock(hashtext('arbitrage.initialize_inventory_ledger_from_finalized_inventory'));

  for v_row in
    select chain, token_symbol, token_address, wallet_address,
           available_amount, reserved_amount, token_decimals,
           verification_status, observed_at, block_number, balance_source
    from arbitrage.inventory
    where verification_status = 'verified'
      and balance_source in ('solana_finalized_rpc', 'robinhood_finalized_rpc')
    order by chain, token_symbol
  loop
    if v_row.chain not in ('solana', 'robinhood')
       or v_row.wallet_address is null
       or length(trim(v_row.wallet_address)) = 0
       or v_row.token_address is null
       or length(trim(v_row.token_address)) = 0
       or v_row.token_decimals is null
       or v_row.token_decimals < 0
       or v_row.token_decimals > 30
       or v_row.observed_at is null
       or v_row.observed_at > now() + interval '30 seconds'
       or v_row.observed_at < now() - interval '10 minutes'
       or v_row.block_number is null
       or v_row.block_number !~ '^[0-9]+$'
       or v_row.available_amount < 0
       or v_row.reserved_amount < 0 then
      raise exception 'Invalid or stale finalized inventory observation for %:%',
        v_row.chain, v_row.token_symbol;
    end if;

    if (v_row.chain = 'solana' and v_row.balance_source <> 'solana_finalized_rpc')
       or (v_row.chain = 'robinhood' and v_row.balance_source <> 'robinhood_finalized_rpc') then
      raise exception 'Finality source does not match chain for %:%',
        v_row.chain, v_row.token_symbol;
    end if;

    v_observed_raw := v_row.available_amount * power(10::numeric, v_row.token_decimals);
    v_reserved_raw := v_row.reserved_amount * power(10::numeric, v_row.token_decimals);

    if v_observed_raw <> trunc(v_observed_raw) or v_reserved_raw <> trunc(v_reserved_raw) then
      raise exception 'Inventory amount precision exceeds token decimals for %:%',
        v_row.chain, v_row.token_symbol;
    end if;

    insert into arbitrage.inventory_ledger_accounts (
      chain, wallet_address, asset_symbol, token_address, token_decimals,
      available_raw, reserved_raw, pending_raw, settled_out_raw,
      reconciliation_status, spendable_enabled
    )
    values (
      v_row.chain, v_row.wallet_address, v_row.token_symbol, v_row.token_address,
      v_row.token_decimals, 0, 0, 0, 0, 'pending', false
    )
    on conflict (chain, wallet_address, token_address) do nothing;

    select id, token_decimals, reserved_raw
      into v_account_id, v_existing_decimals, v_reserved_raw
    from arbitrage.inventory_ledger_accounts
    where chain = v_row.chain
      and wallet_address = v_row.wallet_address
      and token_address = v_row.token_address
    for update;

    if v_account_id is null or v_existing_decimals <> v_row.token_decimals then
      raise exception 'Ledger account identity or decimals conflict for %:%',
        v_row.chain, v_row.token_symbol;
    end if;

    if v_reserved_raw <> 0 and v_row.reserved_amount = 0 then
      -- The ledger reservation state is authoritative; a zero legacy inventory
      -- reservation must not erase active ledger reservations.
      null;
    elsif v_reserved_raw = 0 and v_row.reserved_amount > 0 then
      raise exception 'Legacy reserved inventory has no matching ledger reservation for %:%',
        v_row.chain, v_row.token_symbol;
    end if;

    v_source := case
      when v_row.chain = 'solana' then 'solana_finalized_rpc'
      else 'robinhood_finalized_rpc'
    end;
    v_evidence_ref := 'wallet-balance:' || v_row.chain || ':' ||
      lower(v_row.wallet_address) || ':' || lower(v_row.token_address) || ':' ||
      v_row.block_number;
    v_idempotency_key := 'wallet-balance:' || v_row.chain || ':' ||
      md5(lower(v_row.wallet_address) || ':' || lower(v_row.token_address) || ':' ||
          v_row.block_number || ':' || extract(epoch from v_row.observed_at)::text);

    v_result := arbitrage.reconcile_inventory_snapshot(
      v_account_id,
      v_observed_raw,
      v_row.observed_at,
      v_row.block_number,
      v_source,
      v_evidence_ref,
      true,
      v_idempotency_key
    );

    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'chain', v_row.chain,
      'asset', v_row.token_symbol,
      'account_id', v_account_id,
      'observed_balance_raw', v_observed_raw,
      'snapshot', v_result
    ));
    v_count := v_count + 1;
  end loop;

  if v_count = 0 then
    raise exception 'No fresh finalized inventory observations are available; no ledger accounts were initialized';
  end if;

  return jsonb_build_object(
    'ok', true,
    'initialized_or_reconciled_accounts', v_count,
    'snapshots', v_items,
    'spendable_requires_matched_finalized_snapshot', true,
    'reservations_created', 0
  );
end;
$function$;

revoke all on function arbitrage.initialize_inventory_ledger_from_finalized_inventory() from public;
revoke all on function arbitrage.initialize_inventory_ledger_from_finalized_inventory() from anon;
revoke all on function arbitrage.initialize_inventory_ledger_from_finalized_inventory() from authenticated;
grant execute on function arbitrage.initialize_inventory_ledger_from_finalized_inventory() to service_role;
