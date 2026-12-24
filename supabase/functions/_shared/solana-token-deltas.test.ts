import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { ownerMintBalanceDeltas } from "./solana-token-deltas.ts";

const owner = "FeePayer111";
const nbd = "NbdMint111";
const other = "OtherMint111";

Deno.test("Solana fixture aggregates multiple owner token accounts before calculating outgoing NBD", () => {
  const result = ownerMintBalanceDeltas(
    [
      { owner, mint: nbd, uiTokenAmount: { amount: "1000000", decimals: 6 } },
      { owner, mint: nbd, uiTokenAmount: { amount: "2000000", decimals: 6 } },
      { owner: "DifferentOwner", mint: nbd, uiTokenAmount: { amount: "9000000", decimals: 6 } },
    ],
    [
      { owner, mint: nbd, uiTokenAmount: { amount: "500000", decimals: 6 } },
      { owner, mint: nbd, uiTokenAmount: { amount: "1500000", decimals: 6 } },
    ],
    owner,
  );
  assertEquals(result.deltaByMint.get(nbd), -1000000n);
  assertEquals(result.decimalsByMint.get(nbd), 6);
});

Deno.test("Solana fixture recognizes incoming NBD on the return destination receipt", () => {
  const result = ownerMintBalanceDeltas(
    [],
    [{ owner, mint: nbd, uiTokenAmount: { amount: "7654321", decimals: 6 } }],
    owner,
  );
  assertEquals(result.deltaByMint.get(nbd), 7654321n);
});

Deno.test("Solana fixture ignores token accounts not owned by the fee payer", () => {
  const result = ownerMintBalanceDeltas(
    [{ owner: "AnotherOwner", mint: nbd, uiTokenAmount: { amount: "100", decimals: 6 } }],
    [{ owner: "AnotherOwner", mint: nbd, uiTokenAmount: { amount: "200", decimals: 6 } }],
    owner,
  );
  assertEquals(result.deltaByMint.has(nbd), false);
});

Deno.test("Solana fixture rejects malformed raw amounts and inconsistent decimals", () => {
  assertThrows(() => ownerMintBalanceDeltas(
    [{ owner, mint: nbd, uiTokenAmount: { amount: "-1", decimals: 6 } }], [], owner,
  ), Error, "INVALID_SOLANA_TOKEN_BALANCE");
  assertThrows(() => ownerMintBalanceDeltas(
    [{ owner, mint: nbd, uiTokenAmount: { amount: "1", decimals: 6 } }],
    [{ owner, mint: nbd, uiTokenAmount: { amount: "1", decimals: 9 } }], owner,
  ), Error, "INCONSISTENT_MINT_DECIMALS_ACROSS_RECEIPT");
});

Deno.test("Solana fixture can carry unrelated mint deltas without inventing an NBB Solana mint", () => {
  const result = ownerMintBalanceDeltas(
    [{ owner, mint: other, uiTokenAmount: { amount: "0", decimals: 6 } }],
    [{ owner, mint: other, uiTokenAmount: { amount: "12", decimals: 6 } }],
    owner,
  );
  assertEquals(result.deltaByMint.get(nbd), undefined);
  assertEquals(result.deltaByMint.get(other), 12n);
});
