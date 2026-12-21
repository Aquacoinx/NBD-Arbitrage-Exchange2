/// <reference lib="deno.ns" />
import postgres from "npm:postgres@3.4.5";
import { adaptIndependentEvaluatorResponse, type ReservationEvidence } from "./live-evaluator-adapter.ts";
import { assessInventoryBridge, ASSETS } from "./index.ts";

const databaseUrl = Deno.env.get("SUPABASE_READONLY_DATABASE_URL");
if (!databaseUrl) throw new Error("Missing SUPABASE_READONLY_DATABASE_URL.");
const candidateUrl = "http://127.0.0.1:8000/";
const maxAgeSeconds = 600;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

async function fetchCandidate() {
  let lastError = "candidate_not_ready";
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const response = await fetch(candidateUrl, { signal: AbortSignal.timeout(90000) });
      const body = await response.json();
      if (!response.ok || body?.ok !== true || body?.read_only !== true) {
        throw new Error("isolated_candidate_response_invalid:" + JSON.stringify({
          http_status: response.status,
          ok: body?.ok ?? false,
          read_only: body?.read_only ?? false,
          error: body?.error ?? null,
        }));
      }
      return body;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }
  throw new Error("Isolated candidate did not return a valid read-only response: " + lastError);
}

function usdToRaw(usd: number, price: number, decimals: number): string {
  if (!positive(usd) || !positive(price)) return "1";
  const usdMicros = BigInt(Math.round(usd * 1_000_000));
  const priceScaled = BigInt(price.toFixed(18).replace(".", ""));
  if (priceScaled <= 0n) return "1";
  const raw = (usdMicros * (10n ** BigInt(decimals)) * 1_000_000_000_000n) / priceScaled;
  return raw > 0n ? raw.toString() : "1";
}

const candidate = await fetchCandidate();
const observedAt = new Date().toISOString();
const sql = postgres(databaseUrl, {
  ssl: "require",
  max: 1,
  prepare: false,
  connect_timeout: 10,
});

try {
  const evidence = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;

    const [mode] = await tx`
      select current_user as role_name,
        current_setting('transaction_read_only') as read_only,
        r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
        r.rolreplication, r.rolinherit,
        has_database_privilege(current_user, current_database(), 'CREATE') as database_create,
        has_schema_privilege(current_user, 'arbitrage', 'CREATE') as schema_create,
        exists(select 1 from pg_auth_members m where m.member = r.oid) as has_role_memberships
      from pg_roles r where r.rolname = current_user
    `;
    if (!mode || mode.read_only !== "on") throw new Error("database_transaction_not_read_only");
    if (mode.rolsuper || mode.rolbypassrls || mode.rolcreaterole ||
        mode.rolcreatedb || mode.rolreplication || mode.rolinherit ||
        mode.database_create || mode.schema_create || mode.has_role_memberships) {
      throw new Error("database_login_is_not_a_standalone_restricted_reader");
    }

    const tables = [
      "arbitrage.inventory",
      "arbitrage.route_token_usd_valuations",
      "arbitrage.inventory_ledger_accounts",
      "arbitrage.inventory_balance_snapshots",
      "arbitrage.inventory_ledger_reservations",
    ];
    const grants = await tx`
      select t.table_name,
        has_table_privilege(current_user,t.table_name,'SELECT') as can_select,
        has_table_privilege(current_user,t.table_name,'INSERT') as can_insert,
        has_table_privilege(current_user,t.table_name,'UPDATE') as can_update,
        has_table_privilege(current_user,t.table_name,'DELETE') as can_delete,
        has_table_privilege(current_user,t.table_name,'TRUNCATE') as can_truncate,
        has_table_privilege(current_user,t.table_name,'REFERENCES') as can_reference,
        has_table_privilege(current_user,t.table_name,'TRIGGER') as can_trigger,
        has_any_column_privilege(current_user,t.table_name,'INSERT') as column_insert,
        has_any_column_privilege(current_user,t.table_name,'UPDATE') as column_update,
        has_any_column_privilege(current_user,t.table_name,'REFERENCES') as column_reference
      from unnest(${tables}::text[]) as t(table_name)
    `;
    for (const grant of grants) {
      if (!grant.can_select || grant.can_insert || grant.can_update ||
          grant.can_delete || grant.can_truncate || grant.can_reference || grant.can_trigger ||
          grant.column_insert || grant.column_update || grant.column_reference) {
        throw new Error("database_table_privileges_not_select_only:" + grant.table_name);
      }
    }

    const inventoryRows = await tx`
      select chain, token_symbol, token_address, available_amount::text,
        reserved_amount::text, wallet_address, verification_status,
        observed_at::text, block_number, token_decimals, balance_source
      from arbitrage.inventory
      where (chain='solana' and token_address=${ASSETS.NBD.address})
         or (chain='robinhood' and lower(token_address)=lower(${ASSETS.NBB.address}))
    `;

    const priceRows = await tx`
      select chain_id, token_address, token_symbol, token_decimals,
        price_usd::text, source, source_quote_id, observed_at::text,
        expires_at::text, status, verification_evidence, liquidity_usd::text
      from arbitrage.route_token_usd_valuations
      where chain_id=4663 and lower(token_address)=lower(${ASSETS.NBB.address})
      order by observed_at desc
      limit 1
    `;

    const ledgerRows = await tx`
      select a.id::text as account_id, a.chain, a.asset_symbol, a.wallet_address, a.token_address,
        a.token_decimals, a.reserved_raw::text, a.pending_raw::text, a.spendable_enabled,
        a.reconciliation_status as account_status,
        s.id::text as snapshot_id, s.observed_at::text as snapshot_observed_at,
        s.finality_confirmed, s.reconciliation_status as snapshot_status,
        s.expected_reserved_raw::text, s.discrepancy_raw::text,
        s.evidence_source, s.evidence_ref, s.chain_reference
      from arbitrage.inventory_ledger_accounts a
      join arbitrage.inventory_balance_snapshots s on s.id=a.last_snapshot_id
      where (a.chain='solana' and a.asset_symbol='NBD' and a.token_address=${ASSETS.NBD.address})
         or (a.chain='robinhood' and a.asset_symbol='NBB' and lower(a.token_address)=lower(${ASSETS.NBB.address}))
    `;

    const counts = await tx`
      select
        (select count(*)::int from arbitrage.inventory) as inventory_rows,
        (select count(*)::int from arbitrage.route_token_usd_valuations) as valuation_rows,
        (select count(*)::int from arbitrage.inventory_ledger_accounts) as ledger_accounts,
        (select count(*)::int from arbitrage.inventory_balance_snapshots) as balance_snapshots,
        (select count(*)::int from arbitrage.inventory_ledger_reservations) as reservation_rows,
        (select count(*)::int from arbitrage.inventory_ledger_reservations where status in ('reserved','pending')) as active_reservations
    `;

    return {
      role: mode.role_name,
      counts: counts[0],
      inventoryRows,
      priceRows,
      ledgerRows,
    };
  });

  const nbdAccount = evidence.ledgerRows.find((r:any) => r.chain === "solana" && r.asset_symbol === "NBD");
  const nbbAccount = evidence.ledgerRows.find((r:any) => r.chain === "robinhood" && r.asset_symbol === "NBB");
  const accountRows = [nbdAccount, nbbAccount];
  const snapshotTimes = accountRows.map((r:any) => Date.parse(r?.snapshot_observed_at ?? ""));
  function decimalToRaw(value:string, decimals:number):string {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(value);
    if (!m) throw new Error("inventory_reserved_amount_invalid");
    const fraction = m[2] ?? "";
    if (fraction.length > decimals && /[^0]/.test(fraction.slice(decimals))) {
      throw new Error("inventory_reserved_amount_precision_invalid");
    }
    return (BigInt(m[1]) * (10n ** BigInt(decimals)) +
      BigInt((fraction.slice(0,decimals) + "0".repeat(decimals)).slice(0,decimals) || "0")).toString();
  }
  const nbdInventoryRow = evidence.inventoryRows.find((r:any) => r.chain === "solana" && r.token_address === ASSETS.NBD.address);
  const nbbInventoryRow = evidence.inventoryRows.find((r:any) => r.chain === "robinhood" && String(r.token_address).toLowerCase() === ASSETS.NBB.address.toLowerCase());
  let inventoryReservationMatch = false;
  try {
    inventoryReservationMatch = !!nbdInventoryRow && !!nbbInventoryRow &&
      nbdInventoryRow.wallet_address === candidate.wallets?.solana &&
      String(nbbInventoryRow.wallet_address).toLowerCase() === String(candidate.wallets?.robinhood).toLowerCase() &&
      nbdInventoryRow.verification_status === "verified" && nbbInventoryRow.verification_status === "verified" &&
      Number(nbdInventoryRow.token_decimals) === ASSETS.NBD.decimals &&
      Number(nbbInventoryRow.token_decimals) === ASSETS.NBB.decimals &&
      decimalToRaw(nbdInventoryRow.reserved_amount, ASSETS.NBD.decimals) === String(nbdAccount?.reserved_raw) &&
      decimalToRaw(nbbInventoryRow.reserved_amount, ASSETS.NBB.decimals) === String(nbbAccount?.reserved_raw);
  } catch { inventoryReservationMatch = false; }
  const snapshotsValid = inventoryReservationMatch && accountRows.every((r:any) =>
    !!r && r.finality_confirmed === true &&
    ((r.chain === "solana" && r.asset_symbol === "NBD" && r.wallet_address === candidate.wallets?.solana && r.token_address === ASSETS.NBD.address && r.token_decimals === ASSETS.NBD.decimals) ||
     (r.chain === "robinhood" && r.asset_symbol === "NBB" && String(r.wallet_address).toLowerCase() === String(candidate.wallets?.robinhood).toLowerCase() && String(r.token_address).toLowerCase() === ASSETS.NBB.address.toLowerCase() && r.token_decimals === ASSETS.NBB.decimals)) &&
    r.account_status === "matched" && r.spendable_enabled === true && String(r.pending_raw) === "0" &&
    r.snapshot_status === "matched" &&
    r.expected_reserved_raw === r.reserved_raw &&
    r.discrepancy_raw === "0" &&
    ((r.chain === "solana" && r.evidence_source === "solana_finalized_rpc") ||
     (r.chain === "robinhood" && r.evidence_source === "robinhood_finalized_rpc")) &&
    Number.isFinite(Date.parse(r.snapshot_observed_at)) &&
    (Date.parse(observedAt) - Date.parse(r.snapshot_observed_at)) / 1000 <= maxAgeSeconds
  ) && accountRows.length === 2;

  const reservationEvidence: ReservationEvidence | null = snapshotsValid && nbdAccount && nbbAccount ? {
    nbdReservedRaw: String(nbdAccount.reserved_raw),
    nbbReservedRaw: String(nbbAccount.reserved_raw),
    observedAt: new Date(Math.min(...snapshotTimes)).toISOString(),
    evidenceId: "paired-finalized-snapshots:" + nbdAccount.snapshot_id + ":" + nbbAccount.snapshot_id,
    independentlyVerified: true,
  } : null;

  const nbbReference:any = evidence.priceRows[0] ? {
    ...evidence.priceRows[0],
    chain_id: Number(evidence.priceRows[0].chain_id),
    token_decimals: Number(evidence.priceRows[0].token_decimals),
    volume_24h_usd: String(evidence.priceRows[0].verification_evidence?.volume_24h_usd ?? 0),
  } : null;

  const snapshot = adaptIndependentEvaluatorResponse(
    candidate,
    observedAt,
    nbbReference,
    reservationEvidence,
    [],
    maxAgeSeconds,
  );

  const nbdPrice = candidate.market_prices?.solana_nbd;
  const nbbPrice = candidate.market_prices?.nbb;
  const matchedNotionalSized = nbdPrice?.ok === true && positive(nbdPrice.usd) &&
    nbbPrice?.ok === true && positive(nbbPrice.usd);
  const testNotionalUsd = matchedNotionalSized ? 0.10 : null;
  const nbdInputRaw = matchedNotionalSized
    ? usdToRaw(0.10, Number(nbdPrice.usd), ASSETS.NBD.decimals)
    : "1";
  const nbbInputRaw = matchedNotionalSized
    ? usdToRaw(0.10, Number(nbbPrice.usd), ASSETS.NBB.decimals)
    : "1";

  const nbdToNbb = assessInventoryBridge("NBD_TO_NBB", nbdInputRaw, snapshot, Date.parse(observedAt));
  const nbbToNbd = assessInventoryBridge("NBB_TO_NBD", nbbInputRaw, snapshot, Date.parse(observedAt));

  console.log(JSON.stringify({
    ok: true,
    mode: "authenticated_isolated_candidate_validation",
    database_role: evidence.role,
    database_transaction_read_only: true,
    table_privileges: "SELECT_ONLY_VERIFIED",
    candidate: {
      source: "isolated local candidate; production evaluator not invoked",
      evaluator: candidate.evaluator ?? null,
      version: candidate.version ?? null,
      read_only: candidate.read_only,
      trading_enabled: candidate.trading_enabled,
      signing_enabled: candidate.signing_enabled,
      broadcasting_enabled: candidate.broadcasting_enabled,
      observed: candidate.observed ?? null,
      balances: candidate.balances ?? null,
    },
    evidence_counts: evidence.counts,
    paired_finalized_reservation_evidence_valid: snapshotsValid,
    persisted_nbb_reference_status: nbbReference?.status ?? "missing",
    matched_test_notional_usd: testNotionalUsd,
    matched_notional_sized: matchedNotionalSized,
    nbd_to_nbb: nbdToNbb,
    nbb_to_nbd: nbbToNbd,
    inventory_reservation_amounts_match: inventoryReservationMatch,
    candidate_eligible_both_directions: nbdToNbb.eligible && nbbToNbd.eligible,
    controls: {
      database_transaction_read_only: true,
      reservation_created: false,
      ledger_written: false,
      transfer_built: false,
      transaction_signed: false,
      transaction_broadcast: false,
      funds_moved: false,
    },
  }));
} finally {
  await sql.end({ timeout: 5 });
}
