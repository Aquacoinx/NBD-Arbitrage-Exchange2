export type RoundTripAdmin = {
  user_id: string;
  reviewer_role: string;
  is_active: boolean;
};

export type ParticipantQueue = {
  user_id: string;
  cycle_direction: string;
  status: string;
  cycle_stage: string;
  expires_at?: string | null;
};

export function canCreateCentralWalletRoundTrip(userId: string | null, admins: RoundTripAdmin[]) {
  if (!userId) return false;
  return Array.isArray(admins) && admins.some((admin) =>
    admin.user_id === userId &&
    admin.is_active === true &&
    admin.reviewer_role === "project_admin"
  );
}

export function canCreateParticipantRoundTrip(
  userId: string | null,
  queue: ParticipantQueue | null,
  nowMs = Date.now(),
) {
  if (!userId || !queue || queue.user_id !== userId) return false;
  if (queue.cycle_direction !== "return") return false;
  if (!["queued", "checking", "awaiting_signature", "executing", "partial", "awaiting_review"].includes(queue.status)) return false;
  if (!["waiting_inventory", "queued", "quoting", "ready_for_confirmation", "processing"].includes(queue.cycle_stage)) return false;
  if (queue.expires_at) {
    const expiresAt = Date.parse(queue.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return false;
  }
  return true;
}
