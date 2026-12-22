import { authorizeAdminRequest } from "../../supabase/functions/_shared/admin-auth.ts";

const missing = await authorizeAdminRequest(new Request("https://runtime-probe.invalid"));
if (missing.ok || missing.status !== 401 || missing.error !== "AUTH_REQUIRED") {
  throw new Error("Missing-token runtime contract failed");
}

const invalid = await authorizeAdminRequest(new Request("https://runtime-probe.invalid", {
  headers: { authorization: "Bearer invalid-runtime-probe-token" },
}));
if (invalid.ok || invalid.status !== 401 || invalid.error !== "INVALID_OR_EXPIRED_USER_TOKEN") {
  throw new Error("Live Supabase Auth getUser invalid-token rejection failed");
}

console.log(JSON.stringify({
  runtime_probe: "Supabase Auth getUser",
  missing_token: "401 AUTH_REQUIRED",
  invalid_token: "401 INVALID_OR_EXPIRED_USER_TOKEN",
  live_auth_service_reached: true,
  positive_admin_session_tested: false,
  production_deployment_performed: false,
}));
