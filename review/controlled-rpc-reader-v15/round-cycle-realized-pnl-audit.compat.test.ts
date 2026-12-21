/// <reference lib="deno.ns" />
import { sameChainHash, roundTripBoundaryAmountsMatch } from "./round-cycle-realized-pnl-audit.compat.ts";
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }

Deno.test("Solana signatures are exact and case-sensitive", () => {
  const signature = "AbCd" + "1".repeat(60);
  assert(sameChainHash("solana", signature, signature), "identical signature should match");
  assert(!sameChainHash("solana", signature, signature.toLowerCase()), "changed case must not match");
  assert(!sameChainHash("solana", signature, " " + signature), "changed whitespace must not match");
});

Deno.test("Robinhood/EVM hashes are case-insensitive but identity-sensitive", () => {
  const hash = "0x" + "aB".repeat(32);
  assert(sameChainHash("robinhood", hash, hash.toLowerCase()), "mixed/lowercase should match");
  assert(sameChainHash("ethereum", hash, hash.toUpperCase()), "EVM casing should not change identity");
  assert(!sameChainHash("robinhood", hash, "0x" + "c".repeat(64)), "different hash must fail");
});

Deno.test("missing and non-string hashes fail closed", () => {
  assert(!sameChainHash("solana", null, null), "null hashes must fail");
  assert(!sameChainHash("robinhood", undefined, undefined), "undefined hashes must fail");
  assert(!sameChainHash("robinhood", 123, "123"), "non-string hashes must fail");
});

Deno.test("round-trip USDC boundaries must match Cycle 1 start and Cycle 2 end", () => {
  assert(roundTripBoundaryAmountsMatch("12.5", "11.9", 12.5, "11.9"), "matching numeric values should pass");
  assert(!roundTripBoundaryAmountsMatch("12.5", "11.9", 12.5001, "11.9"), "Cycle 1 mismatch must fail");
  assert(!roundTripBoundaryAmountsMatch("12.5", "11.9", 12.5, 11.8999), "Cycle 2 mismatch must fail");
  assert(!roundTripBoundaryAmountsMatch(null, "11.9", 12.5, 11.9), "missing boundary must fail");
  assert(!roundTripBoundaryAmountsMatch("NaN", "11.9", 12.5, 11.9), "non-finite boundary must fail");
});
