import { assertEquals } from "jsr:@std/assert@1";
import { providerTokenIdMatches, tokenAddressMatches } from "./market-token-identity.ts";
Deno.test("Solana mint matching preserves base58 case", () => {
 const mint="Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx";
 assertEquals(tokenAddressMatches(mint,mint,"solana"),true);
 assertEquals(tokenAddressMatches(mint.toLowerCase(),mint,"solana"),false);
 assertEquals(providerTokenIdMatches("solana_"+mint,mint,"solana"),true);
 assertEquals(providerTokenIdMatches("solana_"+mint.toLowerCase(),mint,"solana"),false);
});
Deno.test("Robinhood EVM token matching is case-insensitive", () => {
 const token="0xfc786a3d29753aea901020c628e57354a1361690";
 assertEquals(tokenAddressMatches(token.toUpperCase(),token,"robinhood"),true);
 assertEquals(providerTokenIdMatches("robinhood_"+token.toUpperCase(),token,"robinhood"),true);
});
