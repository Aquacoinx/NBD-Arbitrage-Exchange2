import { assertEquals } from "jsr:@std/assert@1";
import { APPROVAL_TOPIC, NBB_TOKEN, TRANSFER_TOPIC, USDG_TOKEN, VERIFIED_PONS_FEE_ESCROW, decodeTransferLogs, matchVerifiedRecipients } from "./transfer-attribution.ts";

const topicAddress = (address: string) => "0x" + address.slice(2).padStart(64, "0");
const wallet = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const amount = "0x" + (150000n).toString(16).padStart(64, "0");

Deno.test("Transfer decoder accepts canonical ERC-20 Transfer topic", () => {
  const result = decodeTransferLogs([{ address: USDG_TOKEN, topics: [TRANSFER_TOPIC, topicAddress(wallet), topicAddress(recipient)], data: amount, logIndex: "0x1" }]);
  assertEquals(result.length, 1);
  assertEquals(result[0].token, "USDG");
  assertEquals(result[0].amount_raw, "150000");
});

Deno.test("Transfer decoder rejects Approval events even from configured token contracts", () => {
  const result = decodeTransferLogs([{ address: USDG_TOKEN, topics: [APPROVAL_TOPIC, topicAddress(wallet), topicAddress(recipient)], data: amount, logIndex: "0x2" }]);
  assertEquals(result, []);
});

Deno.test("Transfer decoder rejects malformed topic, data and unrelated token contracts", () => {
  assertEquals(decodeTransferLogs([{ address: NBB_TOKEN, topics: ["0xdead", topicAddress(wallet), topicAddress(recipient)], data: amount }]), []);
  assertEquals(decodeTransferLogs([{ address: NBB_TOKEN, topics: [TRANSFER_TOPIC, topicAddress(wallet), topicAddress(recipient)], data: "0x01" }]), []);
  assertEquals(decodeTransferLogs([{ address: "0x3333333333333333333333333333333333333333", topics: [TRANSFER_TOPIC, topicAddress(wallet), topicAddress(recipient)], data: amount }]), []);
});

Deno.test("recipient matching only labels the independently registered Pons fee escrow destination", () => {
  const escrow = "0x" + VERIFIED_PONS_FEE_ESCROW.slice(2).padStart(64, "0");
  const transfers = decodeTransferLogs([
    { address: USDG_TOKEN, topics: [TRANSFER_TOPIC, topicAddress(wallet), escrow], data: amount },
    { address: USDG_TOKEN, topics: [TRANSFER_TOPIC, topicAddress(wallet), topicAddress(recipient)], data: amount },
  ]);
  const matches = matchVerifiedRecipients(transfers);
  assertEquals(matches.length, 1);
  assertEquals(matches[0].configured_destination, "pons_v2_fee_escrow");
  assertEquals(matches[0].attribution, "destination_match_only_not_fee_proof");
});
