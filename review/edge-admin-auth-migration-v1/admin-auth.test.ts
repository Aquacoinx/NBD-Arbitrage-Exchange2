import {
  ADMIN_USER_IDS,
  authorizeAdminRequest,
  type UserVerifier,
} from "./admin-auth.ts";

const PROJECT_ADMIN = "c481696c-f50a-4f4b-b238-c1e3b3cb7fca";
const PERSONAL_REVIEWER = "f8c6b21c-c476-44b5-aad7-49b528d9c21d";
const OTHER_USER = "00000000-0000-4000-8000-000000000001";

function request(authorization?: string): Request {
  const headers = new Headers();
  if (authorization !== undefined) headers.set("authorization", authorization);
  return new Request("https://edge.example.test/admin", { headers });
}

Deno.test("allowlist contains exactly the two approved Auth user IDs", () => {
  if (ADMIN_USER_IDS.size !== 2) throw new Error("Unexpected admin allowlist size");
  if (!ADMIN_USER_IDS.has(PROJECT_ADMIN)) throw new Error("Project admin missing");
  if (!ADMIN_USER_IDS.has(PERSONAL_REVIEWER)) throw new Error("Reviewer missing");
  if (ADMIN_USER_IDS.has(OTHER_USER)) throw new Error("Unexpected user allowlisted");
});

Deno.test("rejects missing bearer token without calling Auth", async () => {
  let called = false;
  const verifier: UserVerifier = async () => {
    called = true;
    return { id: PROJECT_ADMIN };
  };
  const result = await authorizeAdminRequest(request(), verifier);
  if (result.ok || result.status !== 401 || result.error !== "AUTH_REQUIRED") {
    throw new Error("Missing token was not rejected");
  }
  if (called) throw new Error("Verifier must not run without a bearer token");
});

Deno.test("rejects malformed authorization header", async () => {
  const result = await authorizeAdminRequest(request("Basic abc"), async () => ({
    id: PROJECT_ADMIN,
  }));
  if (result.ok || result.status !== 401) throw new Error("Malformed header accepted");
});

Deno.test("accepts the confirmed project administrator after token verification", async () => {
  const result = await authorizeAdminRequest(
    request("Bearer valid-project-admin-token"),
    async (token) => token === "valid-project-admin-token" ? { id: PROJECT_ADMIN } : null,
  );
  if (!result.ok || result.userId !== PROJECT_ADMIN) {
    throw new Error("Confirmed project administrator was not accepted");
  }
});

Deno.test("accepts the confirmed personal reviewer after token verification", async () => {
  const result = await authorizeAdminRequest(
    request("Bearer valid-reviewer-token"),
    async (token) => token === "valid-reviewer-token" ? { id: PERSONAL_REVIEWER } : null,
  );
  if (!result.ok || result.userId !== PERSONAL_REVIEWER) {
    throw new Error("Confirmed personal reviewer was not accepted");
  }
});

Deno.test("rejects a valid Supabase user who is not on the allowlist", async () => {
  const result = await authorizeAdminRequest(
    request("Bearer valid-non-admin-token"),
    async () => ({ id: OTHER_USER }),
  );
  if (result.ok || result.status !== 403 || result.error !== "ADMIN_USER_NOT_ALLOWLISTED") {
    throw new Error("Non-admin user was not denied");
  }
});

Deno.test("rejects invalid or expired tokens", async () => {
  const result = await authorizeAdminRequest(
    request("Bearer expired-token"),
    async () => null,
  );
  if (result.ok || result.status !== 401) throw new Error("Invalid token was accepted");
});

Deno.test("fails closed when token verification throws", async () => {
  const result = await authorizeAdminRequest(
    request("Bearer unverifiable-token"),
    async () => { throw new Error("Auth service unavailable"); },
  );
  if (result.ok || result.status !== 503) throw new Error("Auth outage did not fail closed with 503");
});

Deno.test("does not accept the legacy x-admin-password header as authentication", async () => {
  const req = new Request("https://edge.example.test/admin", {
    headers: { "x-admin-password": "anything" },
  });
  const result = await authorizeAdminRequest(req, async () => ({ id: PROJECT_ADMIN }));
  if (result.ok || result.status !== 401) {
    throw new Error("Legacy password header unexpectedly authenticated a caller");
  }
});
