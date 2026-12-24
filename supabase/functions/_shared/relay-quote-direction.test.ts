import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { checkRelayQuoteDirection } from "./relay-quote-direction.ts";

const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";

Deno.test("accepts captured NBD to NBB Relay v3 response with exact Solana mint casing", () => {
  const result = checkRelayQuoteDirection({
    details: {
      currencyIn: { currency: { chainId: 792703809, address: NBD }, amount: "5200000000" },
      currencyOut: { currency: { chainId: 4663, address: NBB }, amount: "876084750555092372710" },
    },
  }, { originChainId: 792703809, destinationChainId: 4663, inputToken: NBD, outputToken: NBB }, "5200000000");
  assert(result.valid);
  assertEquals(result.output_amount_raw, "876084750555092372710");
});

Deno.test("accepts captured NBB to NBD Relay v3 response", () => {
  const result = checkRelayQuoteDirection({
    details: {
      currencyIn: { currency: { chainId: 4663, address: NBB }, amount: "10000000000000000000000" },
      currencyOut: { currency: { chainId: 792703809, address: NBD }, amount: "750102440" },
    },
  }, { originChainId: 4663, destinationChainId: 792703809, inputToken: NBB, outputToken: NBD }, "10000000000000000000000");
  assert(result.valid);
});

Deno.test("rejects wrong Solana mint casing and mismatched direction or input amount", () => {
  const wrongCase = checkRelayQuoteDirection({
    details: {
      currencyIn: { currency: { chainId: 792703809, address: "cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx" }, amount: "5200000000" },
      currencyOut: { currency: { chainId: 4663, address: NBB }, amount: "1" },
    },
  }, { originChainId: 792703809, destinationChainId: 4663, inputToken: NBD, outputToken: NBB }, "5200000000");
  assertFalse(wrongCase.valid);
  assert(wrongCase.mismatches.includes("INPUT_TOKEN_MISMATCH"));
  const wrongAmount = checkRelayQuoteDirection({
    details: {
      currencyIn: { currency: { chainId: 4663, address: NBB }, amount: "10" },
      currencyOut: { currency: { chainId: 792703809, address: NBD }, amount: "1" },
    },
  }, { originChainId: 4663, destinationChainId: 792703809, inputToken: NBB, outputToken: NBD }, "11");
  assertFalse(wrongAmount.valid);
  assertEquals(wrongAmount.mismatches, ["INPUT_AMOUNT_MISMATCH"]);
});
