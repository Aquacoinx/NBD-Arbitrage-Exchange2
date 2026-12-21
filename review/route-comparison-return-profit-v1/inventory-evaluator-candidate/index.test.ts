import { assert, assertStringIncludes } from "jsr:@std/assert@1";

const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));

Deno.test("isolated inventory evaluator uses the canonical Solana USDC mint", () => {
  assertStringIncludes(source, 'const USDC="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";');
  assert(!source.includes("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGZwyTDt1v"));
});

Deno.test("inventory evaluator remains GET-only and read-only with trading disabled", () => {
  assertStringIncludes(source, 'if(req.method!=="GET")');
  assertStringIncludes(source, "read_only:true");
  assertStringIncludes(source, "trading_enabled:false");
  assertStringIncludes(source, "no_transaction_signed:true");
  assertStringIncludes(source, "no_transaction_broadcast:true");
});
