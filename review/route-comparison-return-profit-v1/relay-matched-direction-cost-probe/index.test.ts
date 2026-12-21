import { assert, assertStringIncludes } from "jsr:@std/assert@1";

Deno.test("Relay matched-direction probe is quote-only and database-write-free", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertStringIncludes(source, 'quote("NBD_TO_NBB"');
  assertStringIncludes(source, 'quote("NBB_TO_NBD"');
  assertStringIncludes(source, 'tradeType: "EXACT_INPUT"');
  assertStringIncludes(source, "BigInt(value) > 0n");
  assertStringIncludes(source, "deno.ns");
  assertStringIncludes(source, 'database_writes: false');
  assertStringIncludes(source, "fee_sponsorship_quoted");
  assertStringIncludes(source, "fee_sponsorship_actual");
  assertStringIncludes(source, "origin_gas");
  assertStringIncludes(source, "request_id:");
  assertStringIncludes(source, "transaction_payloads_requested: false");
  if (source.includes("store_relay_quote_snapshot")) throw new Error("Probe must not persist quote snapshots.");
  if (source.includes("SUPABASE_SERVICE_ROLE_KEY")) throw new Error("Probe must not access database credentials.");
  if (source.includes("steps: body.steps") || source.includes("transactionData")) throw new Error("Probe must not return transaction payloads.");
});
