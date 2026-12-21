Deno.env.set("NBD_TEST_NO_SERVE", "1");
Deno.env.set("SUPABASE_URL", "https://unit-test.supabase.co");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role");
Deno.env.set("NBD_ADMIN_PASSWORD", "test-admin");

const { handleRequest, selectLinkedSourceHash } = await import("./index.ts");

const CYCLE_ID = "11111111-1111-4111-8111-111111111111";
const LEG_ID = "22222222-2222-4222-8222-222222222222";
const SIGNATURE = "Ab11111111111111111111111111111111111111111111111111111111111111";
const DESTINATION_HASH = "0x" + "a".repeat(64);
const FEE_ID = "33333333-3333-4333-8333-333333333333";
const FEE_PAYER = "FeePayer111111111111111111111111111111111";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
function legRow() {
  return {
    id: LEG_ID, cycle_id: CYCLE_ID, leg_number: 1,
    from_chain: "solana", from_asset: "USDC", from_token_address: "MintIn",
    input_amount: "1", to_chain: "robinhood", to_asset: "NBB",
    to_token_address: "MintOut", output_amount: "2",
    tx_hash: SIGNATURE, source_tx_hash: SIGNATURE,
    destination_tx_hash: DESTINATION_HASH, status: "settled"
  };
}
function solanaTransaction() {
  return {
    jsonrpc: "2.0", id: 1,
    result: {
      slot: 123456,
      blockTime: 1700000000,
      transaction: { message: { accountKeys: [{ pubkey: FEE_PAYER, signer: true }] } },
      meta: {
        err: null, fee: 5000,
        preTokenBalances: [{ owner: FEE_PAYER, mint: "MintIn", uiTokenAmount: { amount: "1000000", decimals: 6 } }],
        postTokenBalances: [{ owner: FEE_PAYER, mint: "MintOut", uiTokenAmount: { amount: "900000", decimals: 6 } }]
      }
    }
  };
}
function withMockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => await handler(String(input), init);
  return () => { globalThis.fetch = original; };
}

Deno.test("Relay source hash selection falls back to a matching legacy tx_hash", () => {
  const selected = selectLinkedSourceHash(
    { source_tx_hash: "stale-source-hash", tx_hash: SIGNATURE },
    "solana",
    [SIGNATURE]
  );
  assert(selected === SIGNATURE, "Relay must select the source hash actually present in the signed webhook");
  const evm = selectLinkedSourceHash(
    { source_tx_hash: "0x" + "0".repeat(64), tx_hash: "0x" + "A".repeat(64) },
    "robinhood",
    ["0x" + "a".repeat(64)]
  );
  assert(evm === "0x" + "A".repeat(64), "Robinhood hash matching must remain case-insensitive");
});

Deno.test("reader OPTIONS and authorization remain fail-closed", async () => {
  const options = await handleRequest(new Request("https://reader.test/", { method: "OPTIONS" }));
  assert(options.status === 200, "OPTIONS should return 200");
  const unauthenticated = await handleRequest(new Request("https://reader.test/?cycle_id=x"));
  assert(unauthenticated.status === 401, "missing bearer token should return 401");
});

Deno.test("GET remains read-only and rejects changed-case Solana signatures", async () => {
  let rpcCalls = 0;
  const restore = withMockFetch(async (url) => {
    if (url.includes("/rest/v1/cycle_leg_accounting?")) return json([legRow()]);
    if (url === "https://api.mainnet-beta.solana.com") { rpcCalls++; return json(solanaTransaction()); }
    throw new Error("Unexpected fetch: " + url);
  });
  try {
    const good = await handleRequest(new Request(
      `https://reader.test/?cycle_id=${CYCLE_ID}&leg_id=${LEG_ID}&tx_hash=${encodeURIComponent(SIGNATURE)}`,
      { headers: { authorization: "Bearer test" } }
    ));
    const goodBody = await good.json();
    assert(good.status === 200 && goodBody.database_write === false, "valid GET should return read-only evidence");
    assert(goodBody.evidence.network_fee_lamports === 5000, "GET should expose receipt network fee");
    assert(rpcCalls === 1, "valid signature should query Solana RPC once");

    const changedCase = "a" + SIGNATURE.slice(1);
    const bad = await handleRequest(new Request(
      `https://reader.test/?cycle_id=${CYCLE_ID}&leg_id=${LEG_ID}&tx_hash=${encodeURIComponent(changedCase)}`,
      { headers: { authorization: "Bearer test" } }
    ));
    const badBody = await bad.json();
    assert(bad.status === 409 && badBody.error === "TX_HASH_NOT_LINKED_TO_THIS_LEG", "changed-case Solana signature must not link");
    assert(rpcCalls === 1, "mismatched signature must be rejected before chain RPC");
  } finally { restore(); }
});

Deno.test("native gas POST uses the RPC and stores SOL in human units with original signature", async () => {
  let rpcPayload: any = null;
  const restore = withMockFetch(async (url, init) => {
    if (url.includes("/rest/v1/cycle_leg_accounting?")) return json([legRow()]);
    if (url === "https://api.mainnet-beta.solana.com") return json(solanaTransaction());
    if (url.includes("/rest/v1/cycle_leg_fee_evidence?")) return json([]);
    if (url.endsWith("/rest/v1/rpc/record_execution_fee_evidence")) {
      rpcPayload = JSON.parse(String(init?.body ?? "{}"));
      return json({ ok: true, id: FEE_ID, idempotent: false, verification_status: "pending" });
    }
    throw new Error("Unexpected fetch: " + url);
  });
  try {
    const response = await handleRequest(new Request("https://reader.test/", {
      method: "POST",
      headers: { authorization: "Bearer test", "x-admin-password": "test-admin", "content-type": "application/json" },
      body: JSON.stringify({ action: "record_receipt_fee", cycle_id: CYCLE_ID, leg_id: LEG_ID, tx_hash: SIGNATURE, chain: "solana" })
    }));
    const body = await response.json();
    assert(response.status === 200 && body.receipt_fee_evidence.fee_record_id === FEE_ID, "native gas RPC write should succeed");
    assert(rpcPayload?.p_row?.fee_amount === "0.000005000", "5000 lamports must be stored as 0.000005000 SOL");
    assert(rpcPayload?.p_row?.fee_asset === "SOL", "native fee asset should be SOL");
    const evidence = JSON.parse(rpcPayload.p_row.evidence_reference);
    assert(evidence.tx_hash === SIGNATURE, "stored evidence must preserve case-sensitive Solana signature");
    assert(rpcPayload.p_row.fee_value_usd === 0, "unvalued receipt must remain pending with zero USD valuation");
  } finally { restore(); }
});

Deno.test("native gas POST rejects a case-changed Solana signature before writing", async () => {
  let rpcWrites = 0;
  const restore = withMockFetch(async (url) => {
    if (url.includes("/rest/v1/cycle_leg_accounting?")) return json([legRow()]);
    if (url.includes("/rest/v1/rpc/record_execution_fee_evidence")) { rpcWrites++; return json({ ok: true, id: FEE_ID }); }
    throw new Error("Unexpected fetch: " + url);
  });
  try {
    const changedCase = "a" + SIGNATURE.slice(1);
    const response = await handleRequest(new Request("https://reader.test/", {
      method: "POST",
      headers: { authorization: "Bearer test", "x-admin-password": "test-admin", "content-type": "application/json" },
      body: JSON.stringify({ action: "record_receipt_fee", cycle_id: CYCLE_ID, leg_id: LEG_ID, tx_hash: changedCase, chain: "solana" })
    }));
    const body = await response.json();
    assert(response.status === 502 && body.error === "TX_HASH_NOT_LINKED_TO_THIS_LEG", "changed-case signature must fail closed");
    assert(rpcWrites === 0, "mismatched signature must not call the write RPC");
  } finally { restore(); }
});

Deno.test("historical ETH gas valuation finds lowercase RPC rows from mixed-case EVM input", async () => {
  const mixedHash = "0x" + "A".repeat(64);
  const blockTimestamp = 1700000000;
  const minute = Math.floor(blockTimestamp / 60) * 60;
  let feeLookupUrl = "";
  let finalizePayload: any = null;
  const restore = withMockFetch(async (url, init) => {
    if (url.includes("/rest/v1/cycle_leg_accounting?")) return json([legRow()]);
    if (url.includes("/rest/v1/cycle_leg_fee_evidence?")) {
      feeLookupUrl = url;
      return json([{
        id: FEE_ID, cycle_id: CYCLE_ID, leg_id: LEG_ID, fee_asset: "ETH",
        fee_amount: "0.000021000000000000", fee_value_usd: 0,
        transaction_hash: DESTINATION_HASH, evidence_digest: "d".repeat(64),
        evidence_reference: JSON.stringify({ chain: "robinhood", tx_hash: DESTINATION_HASH, fee_raw: "21000000000000" }),
        verification_status: "pending", evidence_source: "robinhood_receipt_and_logs",
        verification_method: "FINALIZED_CHAIN_RECEIPT_NATIVE_GAS_FEE_ONLY",
        valuation_source: "PENDING_INDEPENDENT_NATIVE_ASSET_USD_VALUATION"
      }]);
    }
    if (url === "https://rpc.mainnet.chain.robinhood.com") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const result: Record<string, unknown> = {
        eth_chainId: "0x1237",
        eth_getTransactionReceipt: {
          status: "0x1", blockNumber: "0x10", gasUsed: "0x5208",
          effectiveGasPrice: "0x3b9aca00"
        },
        eth_getBlockByNumber: { timestamp: "0x" + blockTimestamp.toString(16) },
        eth_blockNumber: "0x20"
      };
      return json({ jsonrpc: "2.0", id: body.id, result: result[String(body.method)] });
    }
    if (url.startsWith("https://api.exchange.coinbase.com/products/ETH-USD/candles?")) {
      return json([[minute, 99, 101, 98, 100, 1000]]);
    }
    if (url.endsWith("/rest/v1/rpc/finalize_execution_fee_evidence")) {
      finalizePayload = JSON.parse(String(init?.body ?? "{}"));
      return json({ ok: true, id: FEE_ID, idempotent: false, verification_status: "verified" });
    }
    throw new Error("Unexpected fetch: " + url);
  });
  try {
    const response = await handleRequest(new Request("https://reader.test/", {
      method: "POST",
      headers: { authorization: "Bearer test", "x-admin-password": "test-admin", "content-type": "application/json" },
      body: JSON.stringify({
        action: "value_historical_gas_fee", cycle_id: CYCLE_ID, leg_id: LEG_ID,
        tx_hash: mixedHash
      })
    }));
    const body = await response.json();
    assert(response.status === 200 && body.historical_fee_valuation.verification_status === "verified", "historical valuation should finalize through RPC");
    assert(feeLookupUrl.includes("transaction_hash=eq." + DESTINATION_HASH), "EVM evidence lookup must canonicalize mixed-case hash to lowercase");
    assert(finalizePayload?.p_id === FEE_ID, "finalization must target the matched fee row");
    assert(body.historical_fee_valuation.fee_asset === "ETH", "historical valuation must preserve ETH fee asset");
    assert(finalizePayload?.p_patch?.fee_amount === "0.000021000000000000", "21000 gas at 1 gwei must be 0.000021 ETH");
    assert(finalizePayload?.p_patch?.fee_value_usd === "0.0021000000", "historical candle close must value the ETH fee");
  } finally { restore(); }
});
