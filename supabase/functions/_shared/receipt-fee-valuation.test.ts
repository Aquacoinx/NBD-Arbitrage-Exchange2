import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { valueHistoricalGasFeeWithDependencies, type ReceiptFeeDependencies } from "./receipt-fee-valuation.ts";

const cycleId = "11111111-1111-4111-8111-111111111111";
const legId = "22222222-2222-4222-8222-222222222222";
const hash = "5".repeat(64);
const timestamp = 1_700_000_000;
const minute = Math.floor(timestamp / 60) * 60;
const pendingRow = {
  id: "fee-row-1", cycle_id: cycleId, leg_id: legId, fee_asset: "SOL",
  fee_amount: "5000", fee_value_usd: 0, transaction_hash: hash,
  evidence_digest: "a".repeat(64), verification_status: "pending",
};
const leg = { source_tx_hash: hash, from_chain: "solana", to_chain: "robinhood" };

function makeDeps(overrides: Partial<ReceiptFeeDependencies> = {}) {
  const writes: Array<{ path: string; init: RequestInit }> = [];
  const deps: ReceiptFeeDependencies = {
    dbSelect: async () => [pendingRow],
    dbLeg: async () => leg,
    rpc: async (_url, method) => {
      if (method === "getTransaction") return {
        slot: 123, blockTime: timestamp,
        meta: { err: null, fee: 5000 },
      };
      throw new Error("UNEXPECTED_RPC_METHOD:" + method);
    },
    historicalCandles: async (_asset, requestedMinute) => [[requestedMinute, 99, 102, 100, 101, 1]],
    dbUpdate: async (path, init) => {
      writes.push({ path, init });
      return [{ id: pendingRow.id }];
    },
    now: () => new Date("2026-12-23T00:00:00.000Z"),
    ...overrides,
  };
  return { deps, writes };
}

Deno.test("mocked integration: successful finalized receipt and exact historical candle persist verified fee", async () => {
  const { deps, writes } = makeDeps();
  const result = await valueHistoricalGasFeeWithDependencies(cycleId, legId, hash, deps);
  assertEquals(result.verification_status, "verified");
  assertEquals(result.fee_asset, "SOL");
  assertEquals(result.fee_amount, "0.000005000");
  assertEquals(result.price_usd, 101);
  assertEquals(writes.length, 1);
  assert(writes[0].path.includes("verification_status=eq.pending"));
  const patch = JSON.parse(String(writes[0].init.body));
  assertEquals(patch.verification_status, "verified");
  assertEquals(patch.fee_value_usd, "0.0005050000");
});

Deno.test("mocked integration: failed finalized receipt is rejected without database update", async () => {
  const { deps, writes } = makeDeps({
    rpc: async () => ({ slot: 123, blockTime: timestamp, meta: { err: { InstructionError: [0, "Failed"] }, fee: 5000 } }),
  });
  await assertRejects(
    () => valueHistoricalGasFeeWithDependencies(cycleId, legId, hash, deps),
    Error, "SOLANA_FINALIZED_SUCCESS_RECEIPT_WITH_BLOCK_TIME_REQUIRED",
  );
  assertEquals(writes.length, 0);
});

Deno.test("mocked integration: missing and stale historical candles are rejected", async () => {
  for (const candles of [[], [[minute - 60, 99, 102, 100, 101, 1]]]) {
    const { deps, writes } = makeDeps({ historicalCandles: async () => candles });
    await assertRejects(
      () => valueHistoricalGasFeeWithDependencies(cycleId, legId, hash, deps),
      Error, "NO_EXACT_TRANSACTION_MINUTE_COINBASE_CANDLE",
    );
    assertEquals(writes.length, 0);
  }
});

Deno.test("mocked integration: duplicate evidence rows are rejected before receipt or price calls", async () => {
  let rpcCalls = 0;
  const { deps, writes } = makeDeps({
    dbSelect: async () => [pendingRow, { ...pendingRow, id: "fee-row-2" }],
    rpc: async () => { rpcCalls++; return null; },
  });
  await assertRejects(
    () => valueHistoricalGasFeeWithDependencies(cycleId, legId, hash, deps),
    Error, "DUPLICATE_RECEIPT_FEE_EVIDENCE_ROWS",
  );
  assertEquals(rpcCalls, 0);
  assertEquals(writes.length, 0);
});

Deno.test("mocked integration: conditional database update conflict never reports verified", async () => {
  const writes: Array<{ path: string; init: RequestInit }> = [];
  const { deps } = makeDeps({ dbUpdate: async (path, init) => { writes.push({ path, init }); return []; } });
  await assertRejects(
    () => valueHistoricalGasFeeWithDependencies(cycleId, legId, hash, deps),
    Error, "FEE_EVIDENCE_UPDATE_CONFLICT_OR_NOT_PENDING",
  );
  assertEquals(writes.length, 1);
});
