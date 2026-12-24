export type ExpectedRelayLeg = {
  originChainId: number;
  destinationChainId: number;
  inputToken: string;
  outputToken: string;
  user: string;
  recipient: string;
};

export type RelayQuoteDirectionCheck = {
  valid: boolean;
  mismatches: string[];
  input_amount_raw: string | null;
  output_amount_raw: string | null;
};

const isRecord = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function sameAddress(chainId: number, actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  return chainId === 4663
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected;
}

export function checkRelayQuoteDirection(
  provider: unknown,
  expected: ExpectedRelayLeg,
  expectedInputAmountRaw: string,
): RelayQuoteDirectionCheck {
  const mismatches: string[] = [];
  const root = isRecord(provider) ? provider : {};
  const details = isRecord(root.details) ? root.details : {};
  const input = isRecord(details.currencyIn) ? details.currencyIn : {};
  const output = isRecord(details.currencyOut) ? details.currencyOut : {};
  const inputCurrency = isRecord(input.currency) ? input.currency : {};
  const outputCurrency = isRecord(output.currency) ? output.currency : {};
  const inputAmount = input.amount == null ? null : String(input.amount);
  const outputAmount = output.amount == null ? null : String(output.amount);

  if (Number(inputCurrency.chainId) !== expected.originChainId) mismatches.push("INPUT_CHAIN_MISMATCH");
  if (!sameAddress(expected.originChainId, inputCurrency.address, expected.inputToken)) mismatches.push("INPUT_TOKEN_MISMATCH");
  if (Number(outputCurrency.chainId) !== expected.destinationChainId) mismatches.push("OUTPUT_CHAIN_MISMATCH");
  if (!sameAddress(expected.destinationChainId, outputCurrency.address, expected.outputToken)) mismatches.push("OUTPUT_TOKEN_MISMATCH");
  if (inputAmount !== expectedInputAmountRaw) mismatches.push("INPUT_AMOUNT_MISMATCH");
  if (!sameAddress(expected.originChainId, details.sender, expected.user)) mismatches.push("SENDER_MISMATCH");
  if (!sameAddress(expected.destinationChainId, details.recipient, expected.recipient)) mismatches.push("RECIPIENT_MISMATCH");

  return { valid: mismatches.length === 0, mismatches, input_amount_raw: inputAmount, output_amount_raw: outputAmount };
}
