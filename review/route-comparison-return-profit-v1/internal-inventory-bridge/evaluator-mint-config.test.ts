import { assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import { assertSolanaMintConfiguration, SOLANA_MINTS } from "./evaluator-mint-config.ts";

Deno.test("inventory evaluator candidate uses the canonical Solana USDC mint", () => {
  assertEquals(SOLANA_MINTS.USDC, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assertSolanaMintConfiguration();
});

Deno.test("NBD and USDC are distinct Solana mint identities", () => {
  assertNotEquals(SOLANA_MINTS.NBD, SOLANA_MINTS.USDC);
});
