import { isServiceRoleRequest, serviceRoleFailure } from "../../supabase/functions/_shared/service-role-auth.ts";

const SERVICE_KEY = "service-role-test-secret";
const OTHER_USER_TOKEN = "authenticated-user-token";

function req(token?: string): Request {
  return new Request("https://edge.example.test/pons-fee-audit", {
    headers: token ? { authorization: "Bearer " + token } : {},
  });
}

Deno.test("machine evidence worker rejects missing bearer token", () => {
  if (isServiceRoleRequest(req(), SERVICE_KEY)) throw new Error("Missing token accepted");
  const response = serviceRoleFailure(req(), SERVICE_KEY);
  if (!response || response.status !== 403) throw new Error("Missing token did not fail closed");
});

Deno.test("machine evidence worker rejects authenticated non-service users", () => {
  if (isServiceRoleRequest(req(OTHER_USER_TOKEN), SERVICE_KEY)) throw new Error("User JWT accepted");
  const response = serviceRoleFailure(req(OTHER_USER_TOKEN), SERVICE_KEY);
  if (!response || response.status !== 403) throw new Error("User JWT did not fail closed");
});

Deno.test("machine evidence worker rejects wrong service credentials", () => {
  if (isServiceRoleRequest(req("wrong-service-key"), SERVICE_KEY)) throw new Error("Wrong key accepted");
});

Deno.test("machine evidence worker accepts only the exact configured service role bearer", () => {
  if (!isServiceRoleRequest(req(SERVICE_KEY), SERVICE_KEY)) throw new Error("Configured service role rejected");
  if (serviceRoleFailure(req(SERVICE_KEY), SERVICE_KEY) !== null) throw new Error("Valid service role received a failure");
});

Deno.test("machine evidence worker fails closed when service credentials are unavailable", () => {
  if (isServiceRoleRequest(req(SERVICE_KEY), "")) throw new Error("Accepted without configured secret");
});

Deno.test("Pons V2 pipeline enforces the machine-auth helper and gateway JWT", () => {
  const source = Deno.readTextFileSync(new URL("../../supabase/functions/pons-v2-fee-verification-pipeline/index.ts", import.meta.url));
  const config = Deno.readTextFileSync(new URL("../../supabase/config.toml", import.meta.url));
  if (!source.includes("serviceRoleFailure(req)")) throw new Error("Pons V2 pipeline is missing the strict service-role gate");
  if (source.includes('startsWith("Bearer ")')) throw new Error("Pons V2 pipeline still accepts bearer presence only");
  const section = config.split("[functions.pons-v2-fee-verification-pipeline]")[1]?.split("\n\n")[0] ?? "";
  if (!section.includes("verify_jwt = true")) throw new Error("Pons V2 gateway JWT verification must remain enabled");
});
