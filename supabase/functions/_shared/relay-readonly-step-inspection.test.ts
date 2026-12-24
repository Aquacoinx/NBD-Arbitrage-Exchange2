import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { inspectRelayQuoteSteps } from "./relay-readonly-step-inspection.ts";

const FORWARD_ID = "0x1798118759dab672f9cf61cc0359b1d689d3625b55ce1b452e9ddfef3a7f4caa";
const REVERSE_ID = "0x1798118761d2f3a9998a09d2188da3cc4fc0773f25fe67aa1de83bc78b4d2642";
const statusCheck = (id: string) => ({ endpoint: "/intents/status/v3?requestId=" + id, method: "GET" });

Deno.test("accepts captured Relay Solana deposit shape with instructions and matching status check", () => {
  const result = inspectRelayQuoteSteps([{
    id: "deposit", kind: "transaction", status: "incomplete",
    data: { instructions: [{ programId: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", data: "01", keys: [] }] },
    check: statusCheck(FORWARD_ID),
  }], FORWARD_ID);
  assert(result.valid);
  assertEquals(result.steps[0].chain_id, 792703809);
  assertEquals(result.steps[0].payload_present, true);
  assertEquals(result.steps[0].status_endpoint, "/intents/status/v3?requestId=" + FORWARD_ID);
});

Deno.test("accepts captured Robinhood approval without check and deposit with check", () => {
  const result = inspectRelayQuoteSteps([
    { id: "approve", kind: "transaction", status: "incomplete", data: { from: "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa", to: "0xfc786a3d29753aea901020c628e57354a1361690", data: "0x095ea7b3", value: "0", chainId: 4663 } },
    { id: "deposit", kind: "transaction", status: "incomplete", data: { from: "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa", to: "0x5567954cd026cebfe486062cb75848e0f1c12e58", data: "0xf9e4bab4", value: "0", chainId: 4663 }, check: statusCheck(REVERSE_ID) },
  ], REVERSE_ID);
  assert(result.valid);
  assertEquals(result.transaction_step_count, 2);
  assertEquals(result.steps[0].chain_id, 4663);
  assertEquals(result.steps[0].status_endpoint, null);
  assertEquals(result.steps[1].status_endpoint, "/intents/status/v3?requestId=" + REVERSE_ID);
});

Deno.test("requires GET status checks for deposits and validates the root request id", () => {
  const valid = inspectRelayQuoteSteps([{
    kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x1234", value: "0" },
    check: statusCheck("req-1"),
  }], "req-1");
  assert(valid.valid);
  assertEquals(valid.steps[0].calldata_bytes, 2);
  const invalid = inspectRelayQuoteSteps([{
    kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" },
    check: statusCheck("other"),
  }], "expected");
  assertFalse(invalid.valid);
  assertEquals(invalid.reason, "RELAY_STATUS_CHECK_MISMATCHED");
  const missing = inspectRelayQuoteSteps([{
    id: "deposit", kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" },
  }], "req");
  assertEquals(missing.reason, "RELAY_STATUS_CHECK_MISSING");
  const wrongMethod = inspectRelayQuoteSteps([{
    kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" },
    check: { endpoint: "/intents/status/v3?requestId=req", method: "POST" },
  }], "req");
  assertEquals(wrongMethod.reason, "RELAY_STATUS_CHECK_MISMATCHED");
});

Deno.test("rejects missing request ids, unsupported chains, malformed payloads and legacy permit endpoints", () => {
  assertFalse(inspectRelayQuoteSteps([], "req").valid);
  assertEquals(inspectRelayQuoteSteps([{ kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" } }], null).reason, "RELAY_REQUEST_ID_MISSING");
  assertEquals(inspectRelayQuoteSteps([{ kind: "transaction", data: { chainId: 1, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" } }], "req").reason, "RELAY_TRANSACTION_CHAIN_UNSUPPORTED");
  assertEquals(inspectRelayQuoteSteps([{ kind: "transaction", data: { chainId: 792703809 } }], "req").reason, "RELAY_SOLANA_TRANSACTION_PAYLOAD_MISSING");
  assertEquals(inspectRelayQuoteSteps([
    { kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" }, check: statusCheck("req") },
    { kind: "signature", data: { sign: {}, post: { endpoint: "/execute/permits", method: "POST", body: {} } } },
  ], "req").reason, "RELAY_PERMIT_STEP_INVALID");
});

Deno.test("accepts a Relay v3 permit step only with a v2 permit endpoint", () => {
  const result = inspectRelayQuoteSteps([
    { id: "approve", kind: "transaction", status: "incomplete", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0xab", value: "0" } },
    { id: "authorize", kind: "signature", status: "incomplete", data: { sign: { signatureKind: "eip191", message: "sign this" }, post: { endpoint: "/execute/permits/v2", method: "POST", body: { kind: "permit2" } } } },
  ], "req-2");
  assert(result.valid);
  assertEquals(result.signature_step_count, 1);
  assertEquals(result.steps[1].permit_endpoint, "/execute/permits/v2");
});
