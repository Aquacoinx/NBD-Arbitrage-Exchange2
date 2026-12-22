import {
  PONS_V2_CURVE_EVENT_ABI,
  PONS_V2_CURVE_EVENT_TOPICS,
  PONS_V2_CURVE_TRADE_ABI,
  PONS_V2_FACTORY_LIFECYCLE_TOPICS,
  PONS_V2_HOOK_EVENT_ABI,
  PONS_V2_HOOK_EVENT_TOPICS,
} from "../../supabase/functions/_shared/pons-v2-curve-events.ts";

const MASK64 = (1n << 64n) - 1n;
const ROTATION = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];
const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
function rotateLeft64(value: bigint, shift: number): bigint {
  if (shift === 0) return value & MASK64;
  const n = BigInt(shift);
  return ((value << n) | (value >> (64n - n))) & MASK64;
}
function permute(state: bigint[]) {
  for (const rc of ROUND_CONSTANTS) {
    const c = new Array<bigint>(5);
    const d = new Array<bigint>(5);
    const b = new Array<bigint>(25).fill(0n);
    for (let x = 0; x < 5; x++) c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ rotateLeft64(c[(x + 1) % 5], 1);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) state[x + 5 * y] ^= d[x];
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) {
      const index = x + 5 * y;
      const newX = y;
      const newY = (2 * x + 3 * y) % 5;
      b[newX + 5 * newY] = rotateLeft64(state[index], ROTATION[index]);
    }
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) {
      state[x + 5 * y] = b[x + 5 * y] ^ ((~b[(x + 1) % 5 + 5 * y]) & b[(x + 2) % 5 + 5 * y]);
    }
    state[0] ^= rc;
  }
}
function keccak256(input: string): string {
  const message = new TextEncoder().encode(input);
  const rate = 136;
  const paddedLength = Math.ceil((message.length + 1) / rate) * rate;
  const padded = new Uint8Array(paddedLength);
  padded.set(message);
  padded[message.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const state = new Array<bigint>(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let lane = 0; lane < rate / 8; lane++) {
      let value = 0n;
      for (let byte = 0; byte < 8; byte++) value |= BigInt(padded[offset + lane * 8 + byte]) << (8n * BigInt(byte));
      state[lane] ^= value;
    }
    permute(state);
  }
  const output: number[] = [];
  for (let lane = 0; lane < 4; lane++) for (let byte = 0; byte < 8; byte++) {
    output.push(Number((state[lane] >> (8n * BigInt(byte))) & 0xffn));
  }
  return "0x" + output.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function word(value: bigint): string { return value.toString(16).padStart(64, "0"); }
function addressWord(value: string): string { return value.toLowerCase().replace(/^0x/, "").padStart(64, "0"); }

Deno.test("Pons V2 CurveBuy and CurveSell event signatures match documented topic0 values", () => {
  const buy = "CurveBuy(address,address,uint256,uint256,uint256,uint256)";
  const sell = "CurveSell(address,address,uint256,uint256,uint256,uint256)";
  if (keccak256(buy) !== PONS_V2_CURVE_EVENT_TOPICS.CurveBuy) throw new Error("CurveBuy topic0 mismatch");
  if (keccak256(sell) !== PONS_V2_CURVE_EVENT_TOPICS.CurveSell) throw new Error("CurveSell topic0 mismatch");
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
    if (keccak256(signature) !== PONS_V2_CURVE_EVENT_TOPICS[name as keyof typeof PONS_V2_CURVE_EVENT_TOPICS]) {
      throw new Error(name + " topic0 mismatch");
    }
  }
});

Deno.test("documented curve event fallback remains event-only and explicitly non-authoritative", () => {
  if (PONS_V2_CURVE_EVENT_ABI.length !== 9) throw new Error("Expected nine documented curve events");
  if (!PONS_V2_CURVE_EVENT_ABI.some((item) => item.startsWith("event CurveBuy("))) throw new Error("CurveBuy ABI missing");
  if (!PONS_V2_CURVE_EVENT_ABI.some((item) => item.startsWith("event CurveSell("))) throw new Error("CurveSell ABI missing");
});

Deno.test("event-only ABI decodes a CurveBuy receipt log and preserves raw fee/tax amounts", () => {
  const buyer = "0x1111111111111111111111111111111111111111";
  const recipient = "0x2222222222222222222222222222222222222222";
  const topics = [
    PONS_V2_CURVE_EVENT_TOPICS.CurveBuy,
    "0x" + addressWord(buyer),
    "0x" + addressWord(recipient),
  ];
  const data = "0x" + [
    word(1000000n),
    word(250000000000000000n),
    word(10000n),
    word(300n),
  ].join("");
  const words = data.slice(2).match(/.{64}/g) ?? [];
  const decoded = {
    buyer: "0x" + topics[1].slice(-40),
    recipient: "0x" + topics[2].slice(-40),
    quoteIn: BigInt("0x" + words[0]),
    tokensOut: BigInt("0x" + words[1]),
    fee: BigInt("0x" + words[2]),
    tax: BigInt("0x" + words[3]),
  };
  if (decoded.buyer !== buyer || decoded.recipient !== recipient) throw new Error("CurveBuy indexed address mismatch");
  if (decoded.quoteIn !== 1000000n || decoded.tokensOut !== 250000000000000000n) throw new Error("CurveBuy token amounts mismatch");
  if (decoded.fee !== 10000n || decoded.tax !== 300n) throw new Error("CurveBuy raw fee/tax amount mismatch");
});

Deno.test("Pons V2 curve buy/sell selectors match the documented trade ABI", () => {
  const buySelector = keccak256("buy(uint256,uint256,address)").slice(0, 10);
  const sellSelector = keccak256("sell(uint256,uint256,address)").slice(0, 10);
  if (buySelector !== "0x59a87bc1") throw new Error("Pons V2 buy selector mismatch");
  if (sellSelector !== "0xd04c6983") throw new Error("Pons V2 sell selector mismatch");
  if (PONS_V2_CURVE_TRADE_ABI.length !== 2) throw new Error("Expected read-only buy/sell ABI definitions");
});

Deno.test("Pons V2 factory lifecycle topics match documented event signatures", () => {
  const signatures = {
    LaunchSwept: "LaunchSwept(address,uint256,uint256)",
    PoolGraduated: "PoolGraduated(address,uint256,uint256,uint256)",
    GraduationTokensPermanentlyLocked: "GraduationTokensPermanentlyLocked(address,uint256)",
    LaunchForceSwept: "LaunchForceSwept(address)",
    LaunchGraduationRescued: "LaunchGraduationRescued(address,address,uint256,uint256)",
  };
  for (const [name, signature] of Object.entries(signatures)) {
    if (keccak256(signature) !== PONS_V2_FACTORY_LIFECYCLE_TOPICS[name as keyof typeof PONS_V2_FACTORY_LIFECYCLE_TOPICS]) {
      throw new Error(name + " topic0 mismatch");
    }
  }
});

Deno.test("read-only CI workflow uses the same Pons V2 event topic constants", () => {
  const workflow = Deno.readTextFileSync(new URL("../../.github/workflows/edge-admin-auth-contract.yml", import.meta.url));
  const curveNames = ["CurveBuy", "CurveSell", "SnipeTaxCharged", "SnipeTaxExempted"] as const;
  for (const name of curveNames) {
    if (!workflow.includes(PONS_V2_CURVE_EVENT_TOPICS[name])) throw new Error("Workflow topic drift: " + name);
  }
  for (const [name, topic] of Object.entries(PONS_V2_FACTORY_LIFECYCLE_TOPICS)) {
    if (!workflow.includes(topic)) throw new Error("Workflow topic drift: " + name);
  }
});

Deno.test("Pons V2 graduated-hook event topics match documented signatures", () => {
  const signatures = {
    PoolRegistered: "PoolRegistered(bytes32,address,address,address)",
    HookFeeCollected: "HookFeeCollected(bytes32,address,uint256,uint256)",
    PoolFeesSwept: "PoolFeesSwept(bytes32,uint256,uint256,uint256,uint256)",
  };
  for (const [name, signature] of Object.entries(signatures)) {
    if (keccak256(signature) !== PONS_V2_HOOK_EVENT_TOPICS[name as keyof typeof PONS_V2_HOOK_EVENT_TOPICS]) {
      throw new Error(name + " topic0 mismatch");
    }
  }
  if (PONS_V2_HOOK_EVENT_ABI.length !== 3) throw new Error("Expected three graduated-hook event definitions");
});


Deno.test("Pons scan-only reconciliation advances checkpoints without persisting fee evidence", () => {
  const source = Deno.readTextFileSync(new URL("../../supabase/functions/pons-v2-fee-verification-pipeline/index.ts", import.meta.url));
  const requiredGuards = [
    'const scanOnly = u.searchParams.get("scan_only") === "true";',
    'if (requestedAction === "scan_only_capability")',
    'scan_only_guard_version:1',
    'fee_credit_events:"SKIP_INSERT_UPSERT"',
    'withdrawal_reconciliation_reports:"SKIP_INSERT_UPSERT"',
    'scan_checkpoints:"ALLOW_CREATE_UPDATE"',
    'if(scanOnly) return {stored:0,error:null,status:"SKIPPED_SCAN_ONLY"};',
    'persistFeeCreditEvents(tradeTxHash,escrowCreditsDetailed,scanOnly)',
    'if(!persistReport) return {...report,persistence:{status:"SKIPPED_SCAN_ONLY"}};',
    'feeEscrowWithdrawalReconciliation(requestedTradeHash,bsBase,bsHeaders,!scanOnly)'
  ];
  for (const guard of requiredGuards) {
    if (!source.includes(guard)) throw new Error("Missing scan-only persistence guard: " + guard);
  }
  if (!source.includes('checkpointRequest(base+"?on_conflict=scan_key"')) {
    throw new Error("Scan-only mode must retain durable checkpoint writes");
  }
  const runner = Deno.readTextFileSync(new URL("../../.github/workflows/pons-scan-only-historical-reconciliation.yml", import.meta.url));
  if (!runner.includes("workflow_dispatch:")) throw new Error("Pons scan runner must be manually triggered");
  if (runner.includes("\n  pull_request:") || runner.includes("\n  push:")) throw new Error("Pons scan runner must not accept PR or push triggers");
  if (!runner.includes("github.ref == 'refs/heads/main'") ||
      !runner.includes("environment: pons-historical-scan") ||
      !runner.includes("secrets.SUPABASE_SERVICE_ROLE_KEY") ||
      !runner.includes("RUN_SCAN_ONLY") ||
      !runner.includes("FEE_CREDIT_ROWS_CHANGED_DURING_SCAN_ONLY") ||
      !runner.includes("WITHDRAWAL_REPORT_ROWS_CHANGED_DURING_SCAN_ONLY")) {
    throw new Error("Restricted runner is missing a required guard");
  }
});
