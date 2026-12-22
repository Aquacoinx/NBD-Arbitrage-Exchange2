import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import {
  extractBearerToken,
  isServiceRoleRequest,
  serviceRoleEnvDiagnostic,
  serviceRoleFailure,
} from "./service-role-auth.ts";

const projectRef = "crcjqloicrucpygrzszb";
const serviceRoleToken = (ref = projectRef, role = "service_role") => {
  // Deliberately unsigned fixture: these unit tests exercise claim parsing only.
  // The deployed route still relies on Supabase verify_jwt=true for signature verification.
  const payload = btoa(JSON.stringify({ role, ref }))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return "fixture." + payload + ".fixture-signature";
};

Deno.test("bearer parser accepts standard case-insensitive Authorization header", () => {
  const token = serviceRoleToken();
  const req = new Request("https://example.test", { headers: { Authorization: "bEaReR " + token } });
  assertEquals(extractBearerToken(req), token);
});

Deno.test("diagnostic reports only booleans and exact match when runtime secret matches", async () => {
  const token = serviceRoleToken();
  const req = new Request("https://example.test?action=service_role_env_diagnostic", {
    headers: { Authorization: "Bearer " + token },
  });
  const response = serviceRoleEnvDiagnostic(req, token, projectRef);
  const body = await response.json();
  assertEquals(response.status, 200);
  assertEquals(body.runtime_variable_present, true);
  assertEquals(body.incoming_bearer_present, true);
  assertEquals(body.lengths_match, true);
  assertEquals(body.exact_match, true);
  assertEquals(body.read_only, true);
  assertEquals(body.funds_moved, false);
  assertFalse(JSON.stringify(body).includes(token));
  assertEquals(Object.keys(body).sort(), [
    "diagnostic", "exact_match", "funds_moved", "incoming_bearer_present",
    "lengths_match", "ok", "read_only", "runtime_variable_present",
  ].sort());
});

Deno.test("diagnostic distinguishes same-length mismatch from matching lengths", async () => {
  const token = serviceRoleToken();
  const req = new Request("https://example.test", { headers: { Authorization: "Bearer " + token } });
  const runtimeKey = "X" + token.slice(1);
  const body = await (await serviceRoleEnvDiagnostic(req, runtimeKey, projectRef)).json();
  assertEquals(body.runtime_variable_present, true);
  assertEquals(body.incoming_bearer_present, true);
  assertEquals(body.lengths_match, true);
  assertEquals(body.exact_match, false);
});

Deno.test("diagnostic rejects non-service-role or wrong-project claims", async () => {
  const wrongRole = serviceRoleToken(projectRef, "authenticated");
  const req = new Request("https://example.test", { headers: { Authorization: "Bearer " + wrongRole } });
  const response = serviceRoleEnvDiagnostic(req, wrongRole, projectRef);
  const body = await response.json();
  assertEquals(response.status, 403);
  assertEquals(body.error, "VERIFIED_PROJECT_SERVICE_ROLE_REQUIRED");
  assertEquals(body.funds_moved, false);
});

Deno.test("normal machine authentication remains exact-match only", () => {
  const token = serviceRoleToken();
  const matching = new Request("https://example.test", { headers: { Authorization: "Bearer " + token } });
  const mismatch = new Request("https://example.test", { headers: { Authorization: "Bearer " + token + "x" } });
  assert(isServiceRoleRequest(matching, token));
  assertFalse(isServiceRoleRequest(mismatch, token));
  assertEquals(serviceRoleFailure(matching, token), null);
  assertEquals(serviceRoleFailure(mismatch, token)?.status, 403);
});
