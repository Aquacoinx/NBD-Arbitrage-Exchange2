import { assertEquals } from "jsr:@std/assert@1";
import { solanaEvidence } from "./index.ts";

Deno.test("receipt reader attributes Solana token deltas to the transaction fee payer", async () => {
  const feePayer = "FeePayer111";
  const unrelatedOwner = "UnrelatedOwner222";
  const inputMint = "InputMint111";
  const outputMint = "OutputMint222";
  let requestedUrl = "";

  const rpcResult = {
    result: {
      slot: 123,
      blockTime: 1_800_000_000,
      meta: {
        err: null,
        fee: 5000,
        preTokenBalances: [
          { owner: feePayer, mint: inputMint, uiTokenAmount: { amount: "1000", decimals: 2 } },
          { owner: feePayer, mint: outputMint, uiTokenAmount: { amount: "0", decimals: 2 } },
          { owner: unrelatedOwner, mint: inputMint, uiTokenAmount: { amount: "900000", decimals: 2 } },
          { owner: unrelatedOwner, mint: outputMint, uiTokenAmount: { amount: "800000", decimals: 2 } },
        ],
        postTokenBalances: [
          { owner: feePayer, mint: inputMint, uiTokenAmount: { amount: "600", decimals: 2 } },
          { owner: feePayer, mint: outputMint, uiTokenAmount: { amount: "350", decimals: 2 } },
          { owner: unrelatedOwner, mint: inputMint, uiTokenAmount: { amount: "100000", decimals: 2 } },
          { owner: unrelatedOwner, mint: outputMint, uiTokenAmount: { amount: "1600000", decimals: 2 } },
        ],
      },
      transaction: {
        message: {
          accountKeys: [
            { pubkey: feePayer, signer: true },
            { pubkey: unrelatedOwner, signer: true },
          ],
        },
      },
    },
  };

  const result = await solanaEvidence(
    "mock-signature",
    { from_token_address: inputMint, to_token_address: outputMint },
    async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify(rpcResult), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );

  assertEquals(requestedUrl, "https://api.mainnet-beta.solana.com");
  assertEquals(result.fee_payer, feePayer);
  assertEquals(result.actual_input_raw, "400");
  assertEquals(result.actual_input, "4");
  assertEquals(result.actual_output_raw, "350");
  assertEquals(result.actual_output, "3.5");
  assertEquals(result.transaction_success, true);
});
