import { assertEquals, assert } from "jsr:@std/assert@1";

const config = Deno.readTextFileSync(new URL("../../supabase/config.toml", import.meta.url));

const FUNCTIONS = [
  "central-wallet-capital-refresh",
  "central-wallet-balance-snapshot",
  "central-wallet-sell-valuation",
  "central-wallet-capital-allocator",
  "central-wallet-capital-plan",
  "central-wallet-funding-admin",
  "central-wallet-nbd-balance-refresh",
  "central-wallet-nbd-valuation-pipeline",
  "capital-readiness-smoke-test",
  "startup-capital-dashboard",
  "startup-capital-recovery-verifier",
  "queue-capital-coverage-gate",
  "outgoing-funds-recovery-gate",
  "round-cycle-route-readiness-gate",
  "admin-creator-fee-funding-dashboard",
  "creator-fee-admin-workflow",
  "creator-fee-central-wallet-deposit-verifier",
  "creator-fee-deposit-valuation",
  "nbd-admin",
  "nbd-verify",
  "nbd-relay-sequential-cycle-evaluator",
  "cross-chain-recovery-qualification-gate",
  "internal-cross-chain-route-feasibility-engine",
  "round-cycle-live-six-leg-preflight",
  "round-cycle-independent-market-reference-collector",
  "relay-message-correlation-verifier",
  "chain-settlement-reconciliation-writer",
  "transaction-settlement-evidence-reader",
  "cross-chain-two-sided-settlement-reconciler",
  "round-cycle-realized-pnl-audit",
  "nbd-nbb-internal-conversion-quote",
];

function source(slug: string): string {
  return Deno.readTextFileSync(new URL(`../../supabase/functions/${slug}/index.ts`, import.meta.url));
}

Deno.test("all 31 protected Edge Functions use the shared verified-admin gate", () => {
  assertEquals(FUNCTIONS.length, 31);
  for (const slug of FUNCTIONS) {
    const text = source(slug);
    assert(text.includes('../_shared/admin-auth.ts'), `${slug}: shared helper import missing`);
    assert(text.includes('adminAuthFailure(req)'), `${slug}: request is not checked against the admin allowlist`);
    assert(!text.includes('NBD_ADMIN_PASSWORD'), `${slug}: legacy password secret remains`);
    assert(!text.includes('x-admin-password'), `${slug}: legacy password header remains`);
  }
});

Deno.test("all known user-initiated child calls preserve the original administrator JWT", () => {
  const requiredForwarders: Record<string, string[]> = {
    "central-wallet-capital-refresh": ["forwardedAdminHeaders(req)", 'call(req,"central-wallet-balance-snapshot"', 'call(req,"central-wallet-sell-valuation"', 'call(req,"central-wallet-capital-allocator"'],
    "central-wallet-capital-plan": ["forwardedAdminHeaders(req)"],
    "central-wallet-nbd-valuation-pipeline": ["forwardedAdminHeaders(req)", 'call("central-wallet-nbd-balance-refresh",req)', 'call("central-wallet-sell-valuation",req)'],
    "capital-readiness-smoke-test": ["forwardedAdminHeaders(request)", 'probe("central-wallet-capital-allocator",req)', 'probe("queue-capital-coverage-gate",req)', 'probe("outgoing-funds-recovery-gate",req)'],
    "queue-capital-coverage-gate": ["forwardedAdminHeaders(req)"],
    "round-cycle-route-readiness-gate": ["forwardedAdminHeaders(req)"],
    "creator-fee-admin-workflow": ["forwardedAdminHeaders(req)"],
    "round-cycle-live-six-leg-preflight": ["forwardedAdminHeaders(request)", "centralWalletTopup(e.output_raw,raw,jk,req,targetProfitBps)"],
    "round-cycle-realized-pnl-audit": ["forwardedAdminHeaders(req)", '"/functions/v1/relay-message-correlation-verifier"', '"/functions/v1/pons-v2-fee-verification-pipeline"'],
  };
  for (const [slug, markers] of Object.entries(requiredForwarders)) {
    const text = source(slug);
    for (const marker of markers) assert(text.includes(marker), `${slug}: missing JWT forwarding marker ${marker}`);
  }
  const writer = source("chain-settlement-reconciliation-writer");
  assert(writer.includes("forwardedAdminHeaders(req)"), "settlement writer must forward original user JWT and anon API key");
});

Deno.test("shared helper does not identify administrators using service-role credentials", () => {
  const helper = Deno.readTextFileSync(new URL("../../supabase/functions/_shared/admin-auth.ts", import.meta.url));
  assert(helper.includes("supabase.auth.getUser(accessToken)"), "Supabase Auth getUser(token) verification missing");
  assert(!helper.includes("SUPABASE_SERVICE_ROLE_KEY"), "service-role key must not be used to authenticate human administrators");
  assert(!helper.includes("NBD_ADMIN_PASSWORD"), "legacy password fallback must not exist");
});

Deno.test("all 31 protected admin functions require platform JWT verification", () => {
  const config = Deno.readTextFileSync(new URL("../../supabase/config.toml", import.meta.url));
  for (const slug of FUNCTIONS) {
    const section = config.split(`[functions.${slug}]`)[1]?.split("\n\n")[0] ?? "";
    assert(section.includes("verify_jwt = true"), `${slug}: gateway JWT verification is not enabled in candidate config`);
  }
});

Deno.test("Solana USDC and ERC-20 Transfer identifiers use canonical values", () => {
  const verify = source("nbd-verify");
  assert(verify.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), "nbd-verify must use the canonical Solana USDC mint");
  assert(!verify.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v"), "incorrect Solana USDC mint must not be present");
  const recovery = source("startup-capital-recovery-verifier");
  assert(recovery.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), "startup recovery verifier must use the canonical Solana USDC mint");
  assert(!recovery.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v"), "startup recovery verifier still contains the invalid mint");
  const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  for (const slug of ["transaction-settlement-evidence-reader", "cross-chain-two-sided-settlement-reconciler"]) {
    assert(source(slug).includes(transferTopic), `${slug}: canonical ERC-20 Transfer topic missing`);
  }
});


Deno.test("rollback rehearsal verifies all 31 preserved originals and restore destinations", async () => {
  const manifestText = await Deno.readTextFile(
    new URL("../../supabase/functions/deployed-source-manifest.json", import.meta.url),
  );
  const manifest = JSON.parse(manifestText);
  assertEquals(manifest.functions.length, 31);

  for (const entry of manifest.functions) {
    const originalPath = new URL(
      `../../supabase/functions/_deployed_originals/${entry.slug}/index.ts`,
      import.meta.url,
    );
    const candidatePath = new URL(
      `../../supabase/functions/${entry.slug}/index.ts`,
      import.meta.url,
    );
    const original = await Deno.readTextFile(originalPath);
    const candidate = await Deno.readTextFile(candidatePath);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(original));
    const actualHash = [...new Uint8Array(digest)]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");

    assert(original.length > 0, `${entry.slug}: rollback source is empty`);
    assert(candidate.length > 0, `${entry.slug}: candidate restore destination is missing`);
    assert(/^[a-f0-9]{64}$/.test(entry.deployed_bundle_sha256), `${entry.slug}: deployed bundle SHA-256 is missing`);
    assert(/^[a-f0-9]{64}$/.test(entry.preserved_source_sha256), `${entry.slug}: preserved source SHA-256 is missing`);
    assertEquals(actualHash, entry.preserved_source_sha256, `${entry.slug}: preserved source integrity changed`);
    // Dry-run only: source and destination are checked; no file is overwritten.
  }
});


Deno.test("read-only inventory evaluator uses the canonical Solana USDC mint and cannot broadcast", async () => {
  const evaluator = await Deno.readTextFile(
    new URL("../../supabase/functions/nbd-independent-inventory-evaluator/index.ts", import.meta.url),
  );
  assert(evaluator.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), "canonical Solana USDC mint missing");
  assert(!evaluator.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v"), "incorrect Solana USDC mint remains");
  assert(evaluator.includes('req.method!=="GET"'), "inventory evaluator must remain GET-only");
  assert(evaluator.includes("simulateTransaction"), "unsigned transaction simulation must remain available");
  assert(!evaluator.includes("sendRawTransaction"), "inventory evaluator must not broadcast transactions");
  assert(!evaluator.includes("eth_sendRawTransaction"), "inventory evaluator must not broadcast EVM transactions");
});


Deno.test("Pons V3 route quote uses the deployed Quoter's actual factory and remains GET-only", async () => {
  const ponsV3 = await Deno.readTextFile(
    new URL("../../supabase/functions/pons-v3-usdg-nbb-route-quote/index.ts", import.meta.url),
  );
  assert(ponsV3.includes("0x1f7d7550b1b028f7571e69a784071f0205fd2efa"), "Pons V3 factory address does not match the Quoter's embedded factory");
  assert(!ponsV3.includes("0x1f7d7551B0B028f7571E69A784071F0205FD2EfA"), "incorrect Pons V3 factory address remains");
  assert(ponsV3.includes("quoteExactInputSingle"), "Pons V3 quote method is missing");
  assert(ponsV3.includes("fee_tier_units:FEE") && !ponsV3.includes("fee_bps:FEE"), "V3 fee tier units must not be mislabeled as basis points");
  const preflight = source("round-cycle-live-six-leg-preflight");
  assert(preflight.includes("ponsV2CurveQuote(req") && preflight.includes("pons-v2-usdg-nbb-curve-quote"), "six-leg preflight must use the token-specific Pons V2 curve in both directions");
  assert(!preflight.includes("ponsV3RouteQuote("), "Pons V3 must not be treated as the NBB Pons V2 route");
  assert(ponsV3.includes('req.method!=="GET"'), "Pons V3 diagnostic must remain GET-only");
  assert(!ponsV3.includes("eth_sendRawTransaction"), "Pons V3 diagnostic must not broadcast EVM transactions");
});


Deno.test("Relay sequential quote writer requires allowlisted admin auth and the canonical USDC mint", () => {
  const relay = source("nbd-relay-sequential-cycle-evaluator");
  assert(relay.includes("adminAuthFailure(req)"), "Relay quote snapshot writer must require the shared admin allowlist");
  assert(relay.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), "Relay sequential evaluator must use the canonical Solana USDC mint");
  assert(!relay.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v"), "Relay sequential evaluator still contains the invalid USDC mint");
  assert(relay.includes("quote_only: true"), "Relay sequential evaluator must remain quote-only");
  assert(relay.includes("evidence_persistence: true"), "Relay quote snapshot persistence must be explicit");
  assert(relay.includes("read_only: false"), "Relay quote snapshot writer must not claim to be read-only");
  assert(relay.includes("broadcasting_enabled: false"), "Relay sequential evaluator must not enable broadcasting");
});

Deno.test("round-trip migration enforces exact USDG handoff and protects linked cycle updates", () => {
  const migration = Deno.readTextFileSync(new URL("../route-comparison-return-profit-v1/migrations/20261222093000_enforce_usdg_round_trip_link_invariant.sql", import.meta.url));
  assert(migration.includes("c1.cycle_type <> 'cycle_1_usdc_to_usdg'"), "Cycle 1 type invariant missing");
  assert(migration.includes("c2.cycle_type <> 'cycle_2_usdg_to_usdc'"), "Cycle 2 type invariant missing");
  assert(migration.includes("c1.end_amount <> c2.start_amount"), "Exact USDG handoff comparison missing");
  assert(migration.includes("new.usdg_link_amount <> c1.end_amount"), "Persisted USDG link equality missing");
  assert(migration.includes("new.start_usdc_amount <> c1.start_amount"), "Starting USDC linkage missing");
  assert(migration.includes("before insert or update on arbitrage.round_trip_accounting"), "Round-trip insert/update trigger missing");
  assert(migration.includes("before update on arbitrage.cycle_accounting"), "Linked cycle update guard missing");
});

Deno.test("quoted round-trip writer enforces six-leg continuity without claiming settlement", () => {
  const migration = Deno.readTextFileSync(new URL("../route-comparison-return-profit-v1/migrations/20261222094500_record_quoted_round_trip_snapshot.sql", import.meta.url));
  assert(migration.includes("auth.jwt()->>'role'"), "service-role authorization missing");
  assert(migration.includes("jsonb_array_length(p_legs) <> 6"), "exact six-leg payload check missing");
  assert(migration.includes("x.observed_at < now() - interval '60 seconds'"), "stale quote rejection missing");
  assert(migration.includes("scale(x.input_amount)>6") && migration.includes("scale(x.output_amount)>18"), "canonical token decimal precision checks missing");
  assert(migration.includes("cycle_1_usdg_output_must_equal_cycle_2_usdg_input"), "USDG cross-cycle equality check missing");
  assert(migration.includes("quote_provider_does_not_match_six_leg_route"), "provider-to-leg route validation missing");
  assert(migration.includes("internal_central_wallet"), "internal central-wallet quote option missing for cross-chain conversion legs");
  assert(migration.includes("v_c1_l1.output_amount <> v_c1_l2.input_amount"), "Cycle 1 amount continuity check missing");
  assert(migration.includes("v_c2_l2.output_amount <> v_c2_l3.input_amount"), "Cycle 2 amount continuity check missing");
  assert(migration.includes("x.price_impact_bps,0,0,0,x.quote_provider"), "unverified fee fields must not be recorded as verified costs");
  assert(migration.includes("'settlement_proven',false,'pnl_eligible',false"), "quote snapshot must remain ineligible for realized P&L");
  assert(migration.includes("revoke all on function arbitrage.record_quoted_round_trip_snapshot(text,jsonb) from authenticated"), "authenticated users must not execute the writer");
});

Deno.test("internal NBD/NBB reference conversion checks both inventories and refuses unverified fee assumptions", () => {
  const quote = source("nbd-nbb-internal-conversion-quote");
  assert(quote.includes("const sourceStock=inputSymbol"), "source wallet inventory must be selected");
  assert(quote.includes("sourceInventorySufficient=sourceStock.verified && sourceStock.free>=amount"), "source inventory sufficiency must be checked");
  assert(quote.includes("targetInventorySufficient=targetStock.verified && targetStock.free>=netOutput"), "target inventory sufficiency must be checked");
  assert(quote.includes("grossUsd=amount*sourcePrice"), "conversion must value input using its own market price");
  assert(quote.includes("grossOutput=grossUsd/targetPrice"), "conversion must value output using its own market price");
  assert(quote.includes("feeAssumptionsVerified=false"), "unverified output fee assumptions must remain explicitly unverified");
  assert(quote.includes("quote_available:false"), "unverified internal conversion must never be marked executable");
  assert(quote.includes("ledger_write:false") && quote.includes("inventory_reservation_created:false"), "reference conversion must remain read-only");
});

Deno.test("market reference collector authorizes admins before external requests and valuation writes", () => {
  const collector = source("round-cycle-independent-market-reference-collector");
  const handler = collector.slice(collector.indexOf("Deno.serve"));
  const auth = handler.indexOf("adminAuthFailure(req)");
  const fetch = handler.indexOf("inspectDex(");
  assert(auth >= 0 && fetch >= 0 && auth < fetch, "market fetch must not start before verified-admin authorization");
  assert(collector.includes("record_route_token_usd_valuation"), "valuation persistence RPC must remain explicit");
});

Deno.test("realized P&L audit never treats an internal central-wallet quote as a Relay settlement", () => {
  const audit = source("round-cycle-realized-pnl-audit");
  assert(audit.includes('!String(l.quote_provider ?? "").toLowerCase().includes("internal_central_wallet")'), "internal conversion legs must be excluded from Relay correlation calls");
  assert(audit.includes("const internalConversionEvidenceProven = false"), "internal conversion must remain unmatched until its evidence contract exists");
  assert(audit.includes("internal_central_wallet_settlement_evidence_not_implemented"), "audit must identify the missing internal settlement evidence");
  assert(audit.includes("internal_conversion_evidence_required: isInternalCentralWalletLeg"), "audit output must expose the internal evidence requirement");
  assert(audit.includes("INTERNAL_CENTRAL_WALLET_CONVERSION_SETTLEMENT_EVIDENCE_NOT_IMPLEMENTED_OR_VERIFIED"), "audit must explicitly block unproven internal conversion settlement");
});

Deno.test("Pons V2 fee pipeline decodes documented curve trade events without claiming verified full ABI", () => {
  const pipeline = source("pons-v2-fee-verification-pipeline");
  assert(pipeline.includes("PONS_V2_CURVE_EVENT_ABI"), "documented event-only fallback import missing");
  assert(pipeline.includes("documented_curve_event_signature_fallback"), "fallback ABI source must be disclosed");
  assert(pipeline.includes("verified:false"), "fallback ABI must not claim verified contract source");
  assert(pipeline.includes("CurveBuy|CurveSell|SnipeTaxCharged|SnipeTaxExempted"), "curve trade and tax events must be included in the scan pattern");
});

Deno.test("new Pons V2 curve quote candidate is admin-gated, read-only and uses both curve directions", () => {
  const quote = source("pons-v2-usdg-nbb-curve-quote");
  assert(quote.includes("adminAuthFailure(req)"), "new Pons curve quote must require verified admin authorization");
  assert(quote.includes("PONS_V2_CURVE_TRADE_ABI"), "Pons V2 buy/sell ABI must be used");
  assert(quote.includes('functionName: "buy"') && quote.includes('functionName: "sell"'), "both Pons V2 curve directions must be simulated");
  assert(quote.includes("eth_call") && quote.includes("eth_estimateGas"), "quote must be read-only simulation");
  assert(quote.includes("approval_requested: false") && quote.includes("signing_enabled: false") && quote.includes("funds_moved: false"), "quote must not approve, sign or move funds");
  assert(quote.includes("quote_output_includes_curve_fees_and_creator_tax"), "curve fees must not be double-counted downstream");
  assert(!quote.includes("eth_sendRawTransaction"), "quote candidate must not broadcast transactions");
  assert(config.includes("[functions.pons-v2-usdg-nbb-curve-quote]") && config.includes("verify_jwt = true"), "new function must require gateway JWT");
});

Deno.test("Pons V2 fee pipeline includes graduated-hook event fallback", () => {
  const pipeline = source("pons-v2-fee-verification-pipeline");
  assert(pipeline.includes("PONS_V2_HOOK_EVENT_ABI"), "fee pipeline must load the Pons V2 hook event ABI fallback");
  assert(pipeline.includes("PoolRegistered") && pipeline.includes("HookFeeCollected") && pipeline.includes("PoolFeesSwept"), "fee pipeline must classify Pons V2 hook lifecycle and fee events");
  assert(pipeline.includes("documented_hook_event_signature_fallback"), "hook fallback must remain explicitly unverified");
});
