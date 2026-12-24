import { assert, assertFalse } from "jsr:@std/assert@1";
import { canCreateCentralWalletRoundTrip, canCreateParticipantRoundTrip } from "./round-trip-creation-authorization.ts";

const user = "11111111-1111-4111-8111-111111111111";
const projectAdmin = { user_id: user, reviewer_role: "project_admin", is_active: true };

Deno.test("central-wallet creation requires an active project_admin registry entry", () => {
  assert(canCreateCentralWalletRoundTrip(user, [projectAdmin]));
  assertFalse(canCreateCentralWalletRoundTrip(null, [projectAdmin]));
  assertFalse(canCreateCentralWalletRoundTrip(user, [{ ...projectAdmin, is_active: false }]));
  assertFalse(canCreateCentralWalletRoundTrip(user, [{ ...projectAdmin, reviewer_role: "independent_reviewer" }]));
  assertFalse(canCreateCentralWalletRoundTrip(user, [{ ...projectAdmin, user_id: "22222222-2222-4222-8222-222222222222" }]));
});

Deno.test("participant creation requires an owned, live return queue", () => {
  const queue = {
    user_id: user, cycle_direction: "return", status: "queued",
    cycle_stage: "queued", expires_at: "2027-01-01T00:00:00.000Z",
  };
  assert(canCreateParticipantRoundTrip(user, queue, Date.parse("2026-12-24T00:00:00.000Z")));
  assertFalse(canCreateParticipantRoundTrip(null, queue));
  assertFalse(canCreateParticipantRoundTrip("22222222-2222-4222-8222-222222222222", queue));
  assertFalse(canCreateParticipantRoundTrip(user, { ...queue, cycle_direction: "entry" }));
  assertFalse(canCreateParticipantRoundTrip(user, { ...queue, status: "expired" }));
  assertFalse(canCreateParticipantRoundTrip(user, { ...queue, status: "simulated" }));
  assertFalse(canCreateParticipantRoundTrip(user, { ...queue, cycle_stage: "expired" }));
  assertFalse(canCreateParticipantRoundTrip(user, { ...queue, expires_at: "2026-12-23T00:00:00.000Z" }, Date.parse("2026-12-24T00:00:00.000Z")));
});
