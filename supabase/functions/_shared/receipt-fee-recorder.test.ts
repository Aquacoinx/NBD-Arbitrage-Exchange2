import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { recordReceiptFeeWithDependencies, type ReceiptRecordingDependencies } from "./receipt-fee-recorder.ts";

const cycleId = "11111111-1111-4111-8111-111111111111";
const legId = "22222222-2222-4222-8222-222222222222";
const solHash = "5".repeat(64);
const evmHash = "0x" + "a".repeat(64);
const solLeg = { source_tx_hash: solHash, from_chain: "solana", to_chain: "robinhood" };
const solReceipt = { found: true, finalized: true, transaction_success: true, slot: 123, network_fee_lamports: "5000" };

function makeDeps(overrides: Partial<ReceiptRecordingDependencies> = {}) {
  const inserts: Array<{ path: string; init: RequestInit }> = [];
  const deps: ReceiptRecordingDependencies = {
    dbLeg: async () => solLeg,
    dbSelect: async () => [],
    dbInsert: async (path, init) => {
      inserts.push({ path, init });
      return [{ id: "fee-row-1" }];
    },
    solanaReceipt: async () => solReceipt,
    robinhoodReceipt: async () => ({
      found: true, finalized: true, transaction_success: true, block_number: "456",
      gas_used: "0x5208", effective_gas_price_wei: "0x3b9aca00",
    }),
    now: () => new Date("2026-12-23T00:00:00.000Z"),
    ...overrides,
  };
  return { deps, inserts };
}

Deno.test("mocked receipt recording: successful Solana receipt inserts pending native fee evidence", async () => {
  const { deps, inserts } = makeDeps();
  const result = await recordReceiptFeeWithDependencies(cycleId, legId, solHash, "", deps);
  assertEquals(result.idempotent, false);
  assertEquals(result.verification_status, "pending");
  assertEquals(result.native_fee_raw, "5000");
  assertEquals(result.native_fee_asset, "SOL");
  assertEquals(inserts.length, 1);
  const row = JSON.parse(String(inserts[0].init.body));
  assertEquals(row.fee_amount, "5000");
  assertEquals(row.fee_value_usd, 0);
  assertEquals(row.verification_status, "pending");
  assertEquals(row.evidence_source, "solana_rpc_transaction_meta");
});

Deno.test("mocked receipt recording: successful Robinhood receipt converts gas used times effective price", async () => {
  const { deps, inserts } = makeDeps({
    dbLeg: async () => ({ source_tx_hash: "0x" + "b".repeat(64), from_chain: "robinhood", to_chain: "solana" }),
  });
  const hash = "0x" + "b".repeat(64);
  const result = await recordReceiptFeeWithDependencies(cycleId, legId, hash, "", deps);
  assertEquals(result.native_fee_asset, "ETH");
  assertEquals(result.native_fee_raw, (21000n * 1_000_000_000n).toString());
  assertEquals(inserts.length, 1);
});

Deno.test("mocked receipt recording: failed or unfinalized receipt never inserts evidence", async () => {
  for (const receipt of [
    { ...solReceipt, transaction_success: false },
    { ...solReceipt, finalized: false },
  ]) {
    const { deps, inserts } = makeDeps({ solanaReceipt: async () => receipt });
    await assertRejects(
      () => recordReceiptFeeWithDependencies(cycleId, legId, solHash, "", deps),
      Error, "SOLANA_FINALIZED_SUCCESS_RECEIPT_REQUIRED",
    );
    assertEquals(inserts.length, 0);
  }
});

Deno.test("mocked receipt recording: duplicate existing evidence rows fail closed", async () => {
  let insertCalls = 0;
  const { deps } = makeDeps({
    dbSelect: async () => [{ id: "a" }, { id: "b" }],
    dbInsert: async () => { insertCalls++; return []; },
  });
  await assertRejects(
    () => recordReceiptFeeWithDependencies(cycleId, legId, solHash, "", deps),
    Error, "DUPLICATE_RECEIPT_FEE_EVIDENCE_ROWS",
  );
  assertEquals(insertCalls, 0);
});

Deno.test("mocked receipt recording: existing evidence with matching digest is idempotent", async () => {
  const first = makeDeps();
  const firstResult = await recordReceiptFeeWithDependencies(cycleId, legId, solHash, "", first.deps);
  const row = JSON.parse(String(first.inserts[0].init.body));
  let insertCalls = 0;
  const { deps } = makeDeps({
    dbSelect: async () => [{ id: "fee-row-1", evidence_digest: row.evidence_digest, verification_status: "pending" }],
    dbInsert: async () => { insertCalls++; return []; },
  });
  const result = await recordReceiptFeeWithDependencies(cycleId, legId, solHash, "", deps);
  assertEquals(result.idempotent, true);
  assertEquals(insertCalls, 0);
  assertEquals(result.fee_record_id, "fee-row-1");
  assertEquals(firstResult.native_fee_raw, result.native_fee_raw);
});

Deno.test("mocked receipt recording: database insert conflict is not reported as success", async () => {
  const { deps } = makeDeps({ dbInsert: async () => [] });
  await assertRejects(
    () => recordReceiptFeeWithDependencies(cycleId, legId, solHash, "", deps),
    Error, "RECEIPT_FEE_INSERT_NOT_CONFIRMED",
  );
});

Deno.test("mocked receipt recording: unlinked hash is rejected before RPC or database insert", async () => {
  let rpcCalls = 0;
  const { deps, inserts } = makeDeps({
    solanaReceipt: async () => { rpcCalls++; return solReceipt; },
  });
  await assertRejects(
    () => recordReceiptFeeWithDependencies(cycleId, legId, "4".repeat(64), "", deps),
    Error, "TX_HASH_NOT_LINKED_TO_THIS_LEG",
  );
  assertEquals(rpcCalls, 0);
  assertEquals(inserts.length, 0);
});
