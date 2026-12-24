import { assertEquals } from "jsr:@std/assert@1";
import { validateJupiterWalletOrder } from "./jupiter-wallet-order-contract.ts";

const base = {
  quote: {
    inputMint: "USDC_MINT",
    outputMint: "NBD_MINT",
    inAmount: "300000",
    outAmount: "28000000",
    otherAmountThreshold: "27800000",
    quoteId: "quote-1",
    taker: "CentralWallet",
    router: "Jupiter",
    transaction: "base64-unsigned-transaction",
    slippageBps: 50,
    outUsdValue: 0.30,
    priceImpact: 0.2
  },
  expectedInputMint: "USDC_MINT",
  expectedOutputMint: "NBD_MINT",
  expectedInputAmount: "300000",
  takerWallet: "CentralWallet",
  expectedTakerWallet: "CentralWallet",
  simulationOk: true,
  independentMarketReferenceVerified: true
};

Deno.test("wallet-bound Jupiter order passes only with protected output and successful simulation", () => {
  assertEquals(validateJupiterWalletOrder(base).verified, true);
});

Deno.test("Jupiter order without a central-wallet taker is rejected", () => {
  assertEquals(validateJupiterWalletOrder({...base, takerWallet: ""}).failedChecks.includes("CENTRAL_WALLET_TAKER_MISMATCH"), true);
  const quote = {...base.quote, taker: "OtherWallet"};
  assertEquals(validateJupiterWalletOrder({...base, quote}).failedChecks.includes("CENTRAL_WALLET_TAKER_MISMATCH"), true);
});

Deno.test("Jupiter order accepts missing taker echo only when decoded fee payer matches", () => {
  const quote = {...base.quote};
  delete (quote as Record<string, unknown>).taker;
  assertEquals(validateJupiterWalletOrder({...base, quote}).verified, true);
});

Deno.test("Jupiter order without minimum-output buffer is rejected", () => {
  const quote = {...base.quote, otherAmountThreshold: "28000000"};
  assertEquals(validateJupiterWalletOrder({...base, quote}).failedChecks.includes("POSITIVE_MINIMUM_OUTPUT_BUFFER_REQUIRED"), true);
});

Deno.test("Jupiter order rejects slippage above the 50-bps policy", () => {
  const quote = {...base.quote, slippageBps: 51};
  assertEquals(validateJupiterWalletOrder({...base, quote}).failedChecks.includes("SLIPPAGE_EXCEEDS_50_BPS_POLICY"), true);
});

Deno.test("Jupiter order without output USD value or slippage is rejected", () => {
  const quote = {...base.quote, outUsdValue: null, slippageBps: 0};
  const failed = validateJupiterWalletOrder({...base, quote}).failedChecks;
  assertEquals(failed.includes("POSITIVE_OUTPUT_USD_VALUE_REQUIRED"), true);
  assertEquals(failed.includes("POSITIVE_SLIPPAGE_BPS_REQUIRED"), true);
});

Deno.test("Jupiter order is rejected when unsigned transaction simulation fails", () => {
  assertEquals(validateJupiterWalletOrder({...base, simulationOk: false}).failedChecks.includes("UNSIGNED_ORDER_SIMULATION_FAILED"), true);
});

Deno.test("Jupiter order is rejected without an independently verified NBD market reference", () => {
  const result = validateJupiterWalletOrder({...base, independentMarketReferenceVerified: false});
  assertEquals(result.failedChecks.includes("INDEPENDENT_MARKET_REFERENCE_REQUIRED"), true);
});

Deno.test("Jupiter order rejects the -100 percent price-impact sentinel", () => {
  const quote = {...base.quote, priceImpact: -100, priceImpactPct: "-1"};
  const result = validateJupiterWalletOrder({...base, quote});
  assertEquals(result.failedChecks.includes("USABLE_PRICE_IMPACT_REQUIRED"), true);
});
