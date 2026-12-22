import {
  ADMIN_USER_IDS,
  authorizeAdminRequest,
  adminAuthFailure,
  forwardedAdminHeaders,
  type UserVerifier,
} from "../../supabase/functions/_shared/admin-auth.ts";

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

Deno.test("forwarding preserves the original user Bearer JWT and uses only the anon key", () => {
  const req = request("Bearer original-user-access-token");
  const headers = forwardedAdminHeaders(req, "anon-public-key");
  if (headers.authorization !== "Bearer original-user-access-token") {
    throw new Error("Original user JWT was not forwarded unchanged");
  }
  if (headers.apikey !== "anon-public-key") throw new Error("Anon API key not used");
  if ("x-admin-password" in headers) throw new Error("Legacy password header was forwarded");
});

Deno.test("forwarding rejects missing user identity and missing anon key", () => {
  let missingBearer = false;
  try { forwardedAdminHeaders(request(), "anon-public-key"); } catch { missingBearer = true; }
  if (!missingBearer) throw new Error("Forwarder accepted a missing user JWT");
  let missingAnon = false;
  try { forwardedAdminHeaders(request("Bearer user-token"), ""); } catch { missingAnon = true; }
  if (!missingAnon) throw new Error("Forwarder accepted missing anon key");
});

Deno.test("shared HTTP gate returns 403 for verified non-admin users", async () => {
  const response = await adminAuthFailure(request("Bearer valid-token"), async () => ({ id: OTHER_USER }));
  if (!response || response.status !== 403) throw new Error("HTTP gate did not deny non-admin user");
  const body = await response.json();
  if (body.error !== "ADMIN_USER_NOT_ALLOWLISTED") throw new Error("Unexpected denial response");
});

Deno.test("shared HTTP gate returns 401 for missing user JWT", async () => {
  const response = await adminAuthFailure(request(), async () => ({ id: PROJECT_ADMIN }));
  if (!response || response.status !== 401) throw new Error("HTTP gate accepted missing JWT");
});


Deno.test("complete parent-to-child request chain re-verifies the forwarded user JWT", async () => {
  const cases = [
    { token: "valid-project-admin-token", user: PROJECT_ADMIN, expected: 200 },
    { token: "valid-non-admin-token", user: OTHER_USER, expected: 403 },
    { token: "expired-token", user: null, expected: 401 },
  ];
  for (const item of cases) {
    const parentRequest = request("Bearer " + item.token);
    const verifyUser: UserVerifier = async (token) =>
      token === item.token && item.user ? { id: item.user } : null;

    const parentFailure = await adminAuthFailure(parentRequest, verifyUser);
    if (item.expected !== 200) {
      if (!parentFailure || parentFailure.status !== item.expected) {
        throw new Error("Parent gate returned the wrong authorization status");
      }
      continue;
    }
    if (parentFailure) throw new Error("Authorized parent request was rejected");

    const childHeaders = forwardedAdminHeaders(parentRequest, "anon-public-key");
    if (childHeaders.authorization !== "Bearer " + item.token) {
      throw new Error("Parent did not forward the exact original user JWT");
    }
    const childRequest = new Request("https://edge.example.test/child", {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({ action: "read_only_probe" }),
    });
    const childFailure = await adminAuthFailure(childRequest, verifyUser);
    if (childFailure) throw new Error("Child function rejected the verified administrator JWT");
  }
});
