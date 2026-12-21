import { assert, assertStringIncludes } from "jsr:@std/assert@1";

Deno.test("Relay matched-direction probe preserves v2 HTTP and CORS contract", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertStringIncludes(source, 'if (req.method === "OPTIONS")');
  assertStringIncludes(source, '"Access-Control-Allow-Origin": "*"');
  assertStringIncludes(source, '"Access-Control-Allow-Headers": "authorization, apikey, content-type"');
  assertStringIncludes(source, '"Access-Control-Allow-Methods": "GET, OPTIONS"');
  assertStringIncludes(source, 'if (req.method !== "GET")');
  assertStringIncludes(source, 'Deno.env.get("RELAY_API_KEY")');
});

Deno.test("Relay matched-direction probe requires two independent positive exact-input amounts", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertStringIncludes(source, 'url.searchParams.get("nbd_amount_raw")');
  assertStringIncludes(source, 'url.searchParams.get("nbb_amount_raw")');
  assertStringIncludes(source, "BigInt(value) > 0n");
  assertStringIncludes(source, 'tradeType: "EXACT_INPUT"');
  assertStringIncludes(source, 'quote("NBD_TO_NBB", nbdAmountRaw, key)');
  assertStringIncludes(source, 'quote("NBB_TO_NBD", nbbAmountRaw, key)');
  assertStringIncludes(source, "amounts_are_user_supplied: true");
  assertStringIncludes(source, "does not infer parity");
});

Deno.test("Relay quote is accepted only with request ID, expected destination identity and output", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assertStringIncludes(source, "findDestinationCurrency(body, destinationChainId, destinationCurrency)");
  assertStringIncludes(source, "typeof requestId === \"string\" && requestId.length > 0");
  assertStringIncludes(source, "destinationIdentity !== null");
  assertStringIncludes(source, "const quoteFound = response.ok && steps > 0 && output !== null");
  assertStringIncludes(source, "both_quotes_verified: bothQuotesVerified");
});

Deno.test("Relay fee evidence includes quoted/actual fees, sponsorship and origin gas", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  for (const field of [
    "fee_components", "quoted_fee_components", "actual_fee_components",
    "fee_sponsorship_quoted", "fee_sponsorship_actual", "origin_gas",
    "amountUsdCurrent", "payer", "price_impact"
  ]) assertStringIncludes(source, field);
});

Deno.test("Relay matched-direction probe remains read-only and never persists or executes", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  for (const field of [
    "read_only: true", "quote_only: true", "database_writes: false",
    "transaction_payloads_requested: false", "trading_enabled: false",
    "signing_enabled: false", "broadcasting_enabled: false",
    "approvals_enabled: false", "swaps_enabled: false",
    "transfers_enabled: false", "payouts_enabled: false", "funds_moved: false"
  ]) assertStringIncludes(source, field);
  for (const forbidden of ["store_relay_quote_snapshot", "SUPABASE_SERVICE_ROLE_KEY", "transactionData", "eth_sendRawTransaction"]) {
    assert(!source.includes(forbidden), `Forbidden execution or persistence marker: ${forbidden}`);
  }
});
