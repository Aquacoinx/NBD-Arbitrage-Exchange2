export type RelayStepInspection = {
  valid: boolean;
  reason: string | null;
  step_count: number;
  transaction_step_count: number;
  signature_step_count: number;
  steps: Array<{
    index: number;
    id: string;
    kind: string;
    status: string;
    chain_id: number | null;
    recipient_present: boolean;
    payload_present: boolean;
    calldata_bytes: number;
    value: string | null;
    permit_endpoint: string | null;
    status_endpoint: string | null;
  }>;
};

const SUPPORTED_CHAINS = new Set([792703809, 4663]);
const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function inspectRelayQuoteSteps(steps: unknown, requestId: unknown): RelayStepInspection {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { valid: false, reason: "RELAY_V3_STEPS_MISSING", step_count: 0, transaction_step_count: 0, signature_step_count: 0, steps: [] };
  }
  if (typeof requestId !== "string" || requestId.trim().length === 0) {
    return { valid: false, reason: "RELAY_REQUEST_ID_MISSING", step_count: steps.length, transaction_step_count: 0, signature_step_count: 0, steps: [] };
  }
  const inspected: RelayStepInspection["steps"] = [];
  let transactions = 0, signatures = 0, reason: string | null = null;
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    if (!isRecord(step) || typeof step.kind !== "string" || !isRecord(step.data)) {
      reason ??= "RELAY_STEP_SHAPE_INVALID";
      continue;
    }
    const kind = step.kind.toLowerCase();
    const data = step.data;
    // Relay's Solana quote response can omit data.chainId while supplying
    // transaction instructions. Infer only this unambiguous payload shape.
    const hasSolanaInstructions = Array.isArray(data.instructions) && data.instructions.length > 0;
    const chainId = data.chainId == null && hasSolanaInstructions ? 792703809 : Number(data.chainId);
    const chain_id = Number.isInteger(chainId) ? chainId : null;
    const recipient = typeof data.to === "string" && /^0x[a-fA-F0-9]{40}$/.test(data.to);
    const calldata = typeof data.data === "string" && data.data.length > 0;
    const solanaPayload = calldata || (typeof data.transaction === "string" && data.transaction.length > 0) ||
      isRecord(data.transaction) || (typeof data.serializedTransaction === "string" && data.serializedTransaction.length > 0) ||
      hasSolanaInstructions || isRecord(data.transactionConfig);
    const calldataBytes = calldata && /^0x(?:[a-fA-F0-9]{2})*$/.test(data.data) ? Math.max(0, (data.data.length - 2) / 2) : 0;
    let permitEndpoint: string | null = null;
    if (kind === "transaction") {
      transactions++;
      if (chain_id === null || !SUPPORTED_CHAINS.has(chain_id)) reason ??= "RELAY_TRANSACTION_CHAIN_UNSUPPORTED";
      if (chain_id === 4663 && (!recipient || !/^0x(?:[a-fA-F0-9]{2})*$/.test(String(data.data ?? "")) || typeof data.value !== "string" || !/^\d+$/.test(data.value))) {
        reason ??= "RELAY_EVM_TRANSACTION_PAYLOAD_INVALID";
      }
      if (chain_id === 792703809 && !solanaPayload) reason ??= "RELAY_SOLANA_TRANSACTION_PAYLOAD_MISSING";
    } else if (kind === "signature") {
      signatures++;
      const post = isRecord(data.post) ? data.post : null;
      if (!isRecord(data.sign) || !post || typeof post.endpoint !== "string" || !(post.endpoint === "/execute/permits/v2" || post.endpoint.startsWith("/execute/permits/v2?")) || String(post.method ?? "POST").toUpperCase() !== "POST" || !isRecord(post.body)) {
        reason ??= "RELAY_PERMIT_STEP_INVALID";
      } else {
        permitEndpoint = post.endpoint;
      }
    } else {
      reason ??= "RELAY_STEP_KIND_UNSUPPORTED";
    }
    // Captured Relay v3 quotes omit step.check for both Solana deposits and
    // Robinhood approve/deposit transactions. Validate it when supplied;
    // quote inspection does not substitute for settlement-time status polling.
    const checkObject = isRecord(step.check) ? step.check : null;
    const check = checkObject && typeof checkObject.endpoint === "string" ? checkObject.endpoint : null;
    const checkMethod = checkObject && typeof checkObject.method === "string" ? checkObject.method.toUpperCase() : null;
    const optionalApprovalCheck = chain_id === 4663 && String(step.id ?? "") === "approve" && step.check == null;
    if (kind === "transaction" && !check && !optionalApprovalCheck) {
      reason ??= "RELAY_STATUS_CHECK_MISSING";
    }
    if (kind === "transaction" && check && (!check.startsWith("/intents/status/v3?requestId=") || checkMethod !== "GET" || !check.includes(requestId))) {
      reason ??= "RELAY_STATUS_CHECK_MISMATCHED";
    }
    inspected.push({
      index, id: String(step.id ?? ""), kind, status: String(step.status ?? ""),
      chain_id, recipient_present: recipient, payload_present: chain_id === 792703809 ? solanaPayload : calldata,
      calldata_bytes: calldataBytes, value: typeof data.value === "string" ? data.value : null,
      permit_endpoint: permitEndpoint, status_endpoint: check,
    });
  }
  if (transactions === 0) reason ??= "RELAY_TRANSACTION_STEP_MISSING";
  return {
    valid: reason === null, reason, step_count: steps.length,
    transaction_step_count: transactions, signature_step_count: signatures, steps: inspected,
  };
}
