import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { inspectRelayQuoteSteps } from "./relay-readonly-step-inspection.ts";

Deno.test("inspects a valid Relay v3 EVM transaction without executing it", () => {
  const result = inspectRelayQuoteSteps([{
    id: "deposit", kind: "transaction", status: "incomplete",
    data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x1234", value: "0" },
    check: { endpoint: "/intents/status/v3?requestId=req-1", method: "GET" },
  }], "req-1");
  assert(result.valid);
  assertEquals(result.transaction_step_count, 1);
  assertEquals(result.steps[0].calldata_bytes, 2);
});

Deno.test("accepts a Relay v3 permit step only with a v2 permit endpoint", () => {
  const result = inspectRelayQuoteSteps([
    { id: "approve", kind: "transaction", status: "incomplete", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0xab", value: "0" }, check: { endpoint: "/intents/status/v3?requestId=req-2", method: "GET" } },
    { id: "authorize", kind: "signature", status: "incomplete", data: { sign: { signatureKind: "eip191", message: "sign this" }, post: { endpoint: "/execute/permits/v2", method: "POST", body: { kind: "permit2" } } } },
  ], "req-2");
  assert(result.valid);
  assertEquals(result.signature_step_count, 1);
  assertEquals(result.steps[1].permit_endpoint, "/execute/permits/v2");
});

Deno.test("rejects missing transaction calldata, unsupported chains and legacy permit endpoints", () => {
  assertFalse(inspectRelayQuoteSteps([], "req").valid);
  assertEquals(inspectRelayQuoteSteps([{ kind: "transaction", data: { chainId: 1, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" } }], "req").reason, "RELAY_TRANSACTION_CHAIN_UNSUPPORTED");
  assertEquals(inspectRelayQuoteSteps([
    { kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" }, check: { endpoint: "/intents/status/v3?requestId=req", method: "GET" } },
    { kind: "signature", data: { sign: {}, post: { endpoint: "/execute/permits", method: "POST", body: {} } } },
  ], "req").reason, "RELAY_PERMIT_STEP_INVALID");
});

Deno.test("accepts a Solana Relay transaction payload without EVM calldata fields", () => {
  const result = inspectRelayQuoteSteps([{
    kind: "transaction", data: { chainId: 792703809, transaction: "base64-serialized-transaction" },
    check: { endpoint: "/intents/status/v3?requestId=sol", method: "GET" },
  }], "sol");
  assert(result.valid);
  assertEquals(result.steps[0].payload_present, true);
});

Deno.test("rejects a mismatched Relay status request id", () => {
  const result = inspectRelayQuoteSteps([{
    kind: "transaction", data: { chainId: 4663, to: "0x1111111111111111111111111111111111111111", data: "0x", value: "0" },
    check: { endpoint: "/intents/status/v3?requestId=other", method: "GET" },
  }], "expected");
  assertFalse(result.valid);
  assertEquals(result.reason, "RELAY_STATUS_CHECK_MISSING_OR_MISMATCHED");
});
