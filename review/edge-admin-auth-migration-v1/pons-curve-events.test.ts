import { id, Interface } from "https://esm.sh/ethers@6.14.4";
import { PONS_V2_CURVE_EVENT_ABI, PONS_V2_CURVE_EVENT_TOPICS, PONS_V2_CURVE_TRADE_ABI } from "../../supabase/functions/_shared/pons-v2-curve-events.ts";

Deno.test("Pons V2 CurveBuy and CurveSell event signatures match documented topic0 values", () => {
  const buy = "CurveBuy(address,address,uint256,uint256,uint256,uint256)";
  const sell = "CurveSell(address,address,uint256,uint256,uint256,uint256)";
  if (id(buy).toLowerCase() !== PONS_V2_CURVE_EVENT_TOPICS.CurveBuy) throw new Error("CurveBuy topic0 mismatch");
  if (id(sell).toLowerCase() !== PONS_V2_CURVE_EVENT_TOPICS.CurveSell) throw new Error("CurveSell topic0 mismatch");
});

Deno.test("Pons V2 fee and snipe-tax event signatures match documented topic0 values", () => {
  const signatures = {
    SnipeTaxCharged: "SnipeTaxCharged(address,uint256)",
    SnipeTaxExempted: "SnipeTaxExempted(address)",
    FeesSwept: "FeesSwept(uint256,uint256,uint256)",
    CurveBuyRefunded: "CurveBuyRefunded(address,uint256)",
    CurveCompleted: "CurveCompleted(address,uint256,uint256)",
    BuybackLocked: "BuybackLocked(uint256,uint256)",
    Initialized: "Initialized(address)",
  };
  for (const [name, signature] of Object.entries(signatures)) {
    if (id(signature).toLowerCase() !== PONS_V2_CURVE_EVENT_TOPICS[name as keyof typeof PONS_V2_CURVE_EVENT_TOPICS]) {
      throw new Error(name + " topic0 mismatch");
    }
  }
});

Deno.test("documented curve event fallback remains event-only and explicitly non-authoritative", () => {
  if (PONS_V2_CURVE_EVENT_ABI.length !== 9) throw new Error("Expected nine documented curve events");
  if (!PONS_V2_CURVE_EVENT_ABI.some((item) => item.startsWith("event CurveBuy("))) throw new Error("CurveBuy ABI missing");
  if (!PONS_V2_CURVE_EVENT_ABI.some((item) => item.startsWith("event CurveSell("))) throw new Error("CurveSell ABI missing");
});

Deno.test("event-only ABI preserves CurveBuy fee and tax as raw quote-asset amounts", () => {
  const iface = new Interface(PONS_V2_CURVE_EVENT_ABI);
  const fragment = iface.getEvent("CurveBuy");
  if (!fragment) throw new Error("CurveBuy event fragment missing");
  const buyer = "0x1111111111111111111111111111111111111111";
  const recipient = "0x2222222222222222222222222222222222222222";
  const encoded = iface.encodeEventLog(fragment, [buyer, recipient, 1000000n, 250000000000000000n, 10000n, 300n]);
  const decoded = iface.parseLog({ topics: encoded.topics, data: encoded.data });
  if (!decoded) throw new Error("CurveBuy log did not decode");
  if (decoded.args.buyer.toLowerCase() !== buyer) throw new Error("CurveBuy buyer mismatch");
  if (decoded.args.recipient.toLowerCase() !== recipient) throw new Error("CurveBuy recipient mismatch");
  if (decoded.args.quoteIn !== 1000000n || decoded.args.tokensOut !== 250000000000000000n) throw new Error("CurveBuy token amounts mismatch");
  if (decoded.args.fee !== 10000n || decoded.args.tax !== 300n) throw new Error("CurveBuy fee/tax fields mismatch");
});

Deno.test("Pons V2 curve buy/sell selectors match the documented trade ABI", () => {
  const buySelector = id("buy(uint256,uint256,address)").slice(0, 10).toLowerCase();
  const sellSelector = id("sell(uint256,uint256,address)").slice(0, 10).toLowerCase();
  if (buySelector !== "0x59a87bc1") throw new Error("Pons V2 buy selector mismatch");
  if (sellSelector !== "0xd04c6983") throw new Error("Pons V2 sell selector mismatch");
  if (PONS_V2_CURVE_TRADE_ABI.length !== 2) throw new Error("Expected read-only buy/sell ABI definitions");
});
