import { assertEquals } from "jsr:@std/assert@1";
import {
  SOLANA_USDC_MINT,
  MIN_NET_PROFIT_BPS,
  MAX_NET_PROFIT_BPS,
  isValidNetProfitTargetBps,
} from "./leg1-configuration.ts";

Deno.test("Leg 1 uses the canonical Solana USDC mint", () => {
  assertEquals(SOLANA_USDC_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkGZwyTDt1v");
});

Deno.test("configured return target accepts the agreed 2%-5% range", () => {
  assertEquals(MIN_NET_PROFIT_BPS, 200);
  assertEquals(MAX_NET_PROFIT_BPS, 500);
  assertEquals(isValidNetProfitTargetBps(200), true);
  assertEquals(isValidNetProfitTargetBps(300), true);
  assertEquals(isValidNetProfitTargetBps(500), true);
  assertEquals(isValidNetProfitTargetBps(199), false);
  assertEquals(isValidNetProfitTargetBps(501), false);
  assertEquals(isValidNetProfitTargetBps(1000), false);
});
