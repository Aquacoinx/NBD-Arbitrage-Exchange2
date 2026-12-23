import {
  NBD_NBB_ROUTE,
  canRequestForwardQuote,
  canRequestReturnQuote,
  fromRawAmount,
  routeLeg,
  targetReturnMet,
  toRawAmount,
  withinToleranceBps,
} from "./nbd-nbb-route-contract.ts";
import { assert, assertEquals, assertFalse, assertThrows } from "jsr:@std/assert@1";

Deno.test("forward route maps Solana NBD to Robinhood NBB with independent decimals", () => {
  const leg = routeLeg("forward");
  assertEquals(leg.direction, "NBD_TO_NBB");
  assertEquals(leg.originChainId, 792703809);
  assertEquals(leg.destinationChainId, 4663);
  assertEquals(leg.inputDecimals, 6);
  assertEquals(leg.outputDecimals, 18);
  assertEquals(leg.inputToken, NBD_NBB_ROUTE.forward.inputToken);
  assertEquals(leg.outputToken, NBD_NBB_ROUTE.return.inputToken);
});

Deno.test("return route maps Robinhood NBB back to Solana NBD", () => {
  const leg = routeLeg("return");
  assertEquals(leg.direction, "NBB_TO_NBD");
  assertEquals(leg.originChainId, 4663);
  assertEquals(leg.destinationChainId, 792703809);
  assertEquals(leg.inputDecimals, 18);
  assertEquals(leg.outputDecimals, 6);
  assertEquals(leg.sender, NBD_NBB_ROUTE.forward.recipient);
  assertEquals(leg.recipient, NBD_NBB_ROUTE.forward.sender);
});

Deno.test("exact raw conversion preserves token precision without assuming NBD and NBB parity", () => {
  assertEquals(toRawAmount("123.456789", 6), "123456789");
  assertEquals(fromRawAmount("123456789000000000000", 18), "123.456789");
  assertEquals(toRawAmount("123.456789012345678901", 18), "123456789012345678901");
  assertEquals(fromRawAmount("123456789", 6), "123.456789");
});

Deno.test("amount conversion rejects invalid and excess decimal precision", () => {
  assertThrows(() => toRawAmount("1.0000001", 6), Error, "AMOUNT_EXCEEDS_TOKEN_DECIMALS");
  assertThrows(() => toRawAmount("-1", 6), Error, "INVALID_DECIMAL_AMOUNT");
  assertThrows(() => toRawAmount("1e-6", 6), Error, "INVALID_DECIMAL_AMOUNT");
  assertThrows(() => fromRawAmount("1.2", 6), Error, "INVALID_RAW_AMOUNT");
});

Deno.test("settlement amount tolerance accepts exactly 50 bps but rejects values beyond it", () => {
  assert(withinToleranceBps(10050n, 10000n, 50));
  assert(withinToleranceBps(9950n, 10000n, 50));
  assertFalse(withinToleranceBps(10051n, 10000n, 50));
  assertFalse(withinToleranceBps(9949n, 10000n, 50));
  assertFalse(withinToleranceBps(10000n, 0n, 50));
});

Deno.test("forward quote requires a planned round trip and exact planned NBD amount", () => {
  const valid = { status: "planned", plannedNbdAmount: "12.345678", requestedNbdAmount: "12.345678" };
  assert(canRequestForwardQuote(valid));
  assertFalse(canRequestForwardQuote({ ...valid, status: "forward_quoted" }));
  assertFalse(canRequestForwardQuote({ ...valid, requestedNbdAmount: "12.345677" }));
  assertFalse(canRequestForwardQuote({ ...valid, requestedNbdAmount: "12.3456789" }));
  assertFalse(canRequestForwardQuote({ ...valid, plannedNbdAmount: "invalid" }));
});

Deno.test("return quote requires verified forward settlement and exact actual NBB received", () => {
  const valid = {
    status: "waiting_for_return",
    forwardSettledAt: "2026-12-23T08:00:00.000Z",
    forwardLinkageVerified: true,
    settledForwardNbbAmount: "125.000000000000000001",
    requestedNbbAmount: "125.000000000000000001",
  };
  assert(canRequestReturnQuote(valid));
  assertFalse(canRequestReturnQuote({ ...valid, forwardSettledAt: null }));
  assertFalse(canRequestReturnQuote({ ...valid, forwardLinkageVerified: false }));
  assertFalse(canRequestReturnQuote({ ...valid, requestedNbbAmount: "125" }));
  assertFalse(canRequestReturnQuote({ ...valid, status: "forward_quoted" }));
});

Deno.test("return quote retry is allowed only after the existing quote expires", () => {
  const base = {
    status: "return_quoted",
    forwardSettledAt: "2026-12-23T08:00:00.000Z",
    forwardLinkageVerified: true,
    settledForwardNbbAmount: "125",
    requestedNbbAmount: "125",
  };
  assertFalse(canRequestReturnQuote({ ...base, existingReturnQuoteExpired: false }));
  assert(canRequestReturnQuote({ ...base, existingReturnQuoteExpired: true }));
});

Deno.test("realized net return must meet both configured target and the 2-to-5 percent band", () => {
  assert(targetReturnMet(200, 200));
  assert(targetReturnMet(350, 300));
  assert(targetReturnMet(500, 200));
  assertFalse(targetReturnMet(199, 200));
  assertFalse(targetReturnMet(501, 200));
  assertFalse(targetReturnMet(250, 300));
  assertFalse(targetReturnMet(600, 200));
});

Deno.test("regression: legacy deployed v23 guard accepts a return quote without verified forward settlement", () => {
  // This reproduces the deployed v23 predicate: status + amount match + quote expiry.
  // The deployed source does not require forward_settled_at or forward_linkage_verified.
  const legacyDeployedV23GuardAllows = (state: {
    status: string;
    forwardNbbAmount: string | null;
    requestedNbbAmount: string;
    returnQuoteExpired: boolean;
  }) =>
    ["waiting_for_return", "return_quoted"].includes(state.status) &&
    state.forwardNbbAmount !== null &&
    toRawAmount(state.forwardNbbAmount, 18) === toRawAmount(state.requestedNbbAmount, 18) &&
    (state.status !== "return_quoted" || state.returnQuoteExpired);

  const unsafeLegacyState = {
    status: "waiting_for_return",
    forwardNbbAmount: "125",
    requestedNbbAmount: "125",
    returnQuoteExpired: false,
  };

  assert(legacyDeployedV23GuardAllows(unsafeLegacyState));
  assertFalse(canRequestReturnQuote({
    status: unsafeLegacyState.status,
    forwardSettledAt: null,
    forwardLinkageVerified: false,
    settledForwardNbbAmount: unsafeLegacyState.forwardNbbAmount,
    requestedNbbAmount: unsafeLegacyState.requestedNbbAmount,
  }));
});
