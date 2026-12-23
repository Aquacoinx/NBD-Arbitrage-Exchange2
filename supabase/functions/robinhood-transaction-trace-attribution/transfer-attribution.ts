export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
export const NBB_TOKEN = "0xfc786a3d29753aea901020c628e57354a1361690".toLowerCase();
export const USDG_TOKEN = "0x5fc5360d0400a0fd4f2af552add042d716f1d168".toLowerCase();
// This address is independently listed as pons_v2_fee_escrow by the deployed
// authoritative Pons V2 ABI registry. Matching it proves destination only.
export const VERIFIED_PONS_FEE_ESCROW = "0xd3afeb2a57f70ef218aa82451c51b2fb0416ac9e".toLowerCase();

export type RpcLog = { address?: string; topics?: string[]; data?: string; logIndex?: string | number };
export function decodeTransferLogs(logs: RpcLog[]) {
  return logs.flatMap((log) => {
    const token = String(log.address ?? "").toLowerCase();
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (token !== NBB_TOKEN && token !== USDG_TOKEN) return [];
    if (String(topics[0] ?? "").toLowerCase() !== TRANSFER_TOPIC) return [];
    if (topics.length !== 3 || !/^0x[0-9a-fA-F]{64}$/.test(String(topics[1])) ||
        !/^0x[0-9a-fA-F]{64}$/.test(String(topics[2])) ||
        !/^0x[0-9a-fA-F]{64}$/.test(String(log.data ?? ""))) return [];
    let amountRaw: string;
    try { amountRaw = BigInt(log.data!).toString(); } catch { return []; }
    return [{
      token: token === NBB_TOKEN ? "NBB" : "USDG",
      contract: token,
      from: "0x" + topics[1].slice(-40).toLowerCase(),
      to: "0x" + topics[2].slice(-40).toLowerCase(),
      amount_raw: amountRaw,
      log_index: log.logIndex ?? null,
    }];
  });
}
export function matchVerifiedRecipients(transfers: ReturnType<typeof decodeTransferLogs>) {
  return transfers.flatMap((transfer) => transfer.to.toLowerCase() === VERIFIED_PONS_FEE_ESCROW
    ? [{ ...transfer, configured_destination: "pons_v2_fee_escrow", attribution: "destination_match_only_not_fee_proof" }]
    : []);
}
