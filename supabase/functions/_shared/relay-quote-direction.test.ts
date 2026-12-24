import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { checkRelayQuoteDirection } from "./relay-quote-direction.ts";

const NBD = "Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
const NBB = "0xfc786a3d29753aea901020c628e57354a1361690";
const SOL_WALLET = "6P9oq2LBcY47gE2mZ71RzHdC2QgyW8MWAvrNDpMmiGEY";
const RH_WALLET = "0x7d2fdbd9d99287c866f97fa161469ce828f52dfa";

Deno.test("accepts captured NBD to NBB Relay v3 response with exact Solana identity", () => {
  const result = checkRelayQuoteDirection({
    details: {
      sender: SOL_WALLET, recipient: RH_WALLET,
      currencyIn: { currency: { chainId: 792703809, address: NBD }, amount: "5200000000" },
      currencyOut: { currency: { chainId: 4663, address: NBB }, amount: "876084750555092372710" },
    },
  }, { originChainId: 792703809, destinationChainId: 4663, inputToken: NBD, outputToken: NBB, user: SOL_WALLET, recipient: RH_WALLET }, "5200000000");
  assert(result.valid);
  assertEquals(result.output_amount_raw, "876084750555092372710");
});

Deno.test("accepts captured NBB to NBD Relay v3 response", () => {
  const result = checkRelayQuoteDirection({
    details: {
      sender: RH_WALLET, recipient: SOL_WALLET,
      currencyIn: { currency: { chainId: 4663, address: NBB }, amount: "10000000000000000000000" },
      currencyOut: { currency: { chainId: 792703809, address: NBD }, amount: "750102440" },
    },
  }, { originChainId: 4663, destinationChainId: 792703809, inputToken: NBB, outputToken: NBD, user: RH_WALLET, recipient: SOL_WALLET }, "10000000000000000000000");
  assert(result.valid);
});

Deno.test("rejects wrong Solana mint casing, party identity, direction or input amount", () => {
  const wrongCase = checkRelayQuoteDirection({
    details: {
      sender: SOL_WALLET, recipient: RH_WALLET,
      currencyIn: { currency: { chainId: 792703809, address: "cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx" }, amount: "5200000000" },
      currencyOut: { currency: { chainId: 4663, address: NBB }, amount: "1" },
    },
  }, { originChainId: 792703809, destinationChainId: 4663, inputToken: NBD, outputToken: NBB, user: SOL_WALLET, recipient: RH_WALLET }, "5200000000");
  assertFalse(wrongCase.valid);
  assert(wrongCase.mismatches.includes("INPUT_TOKEN_MISMATCH"));
  const wrongAmount = checkRelayQuoteDirection({
    details: {
      sender: RH_WALLET, recipient: SOL_WALLET,
      currencyIn: { currency: { chainId: 4663, address: NBB }, amount: "10" },
      currencyOut: { currency: { chainId: 792703809, address: NBD }, amount: "1" },
    },
  }, { originChainId: 4663, destinationChainId: 792703809, inputToken: NBB, outputToken: NBD, user: RH_WALLET, recipient: SOL_WALLET }, "11");
  assertFalse(wrongAmount.valid);
  assertEquals(wrongAmount.mismatches, ["INPUT_AMOUNT_MISMATCH"]);
  const wrongRecipient = checkRelayQuoteDirection({
    details: {
      sender: RH_WALLET, recipient: RH_WALLET,
      currencyIn: { currency: { chainId: 4663, address: NBB }, amount: "10" },
      currencyOut: { currency: { chainId: 792703809, address: NBD }, amount: "1" },
    },
  }, { originChainId: 4663, destinationChainId: 792703809, inputToken: NBB, outputToken: NBD, user: RH_WALLET, recipient: SOL_WALLET }, "10");
  assertFalse(wrongRecipient.valid);
  assert(wrongRecipient.mismatches.includes("RECIPIENT_MISMATCH"));
});
