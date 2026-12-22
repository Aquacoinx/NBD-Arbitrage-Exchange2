/// <reference lib="deno.ns" />

/**
 * This endpoint is a machine-to-machine evidence worker. Its known intended
 * caller is the realized-P&L audit, which forwards SUPABASE_SERVICE_ROLE_KEY.
 * Human administrator JWTs and arbitrary authenticated-user JWTs are not
 * accepted here. Keep the gateway verify_jwt setting enabled as a second gate.
 */
export function extractBearerToken(request: Request): string | null {
  return /^Bearer\s+([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
}

export function serviceRoleEnvDiagnostic(
  request: Request,
  runtimeKey: string,
  expectedProjectRef: string,
): Response {
  const bearer = extractBearerToken(request) ?? "";
  let verifiedProjectServiceRole = false;
  try {
    const payloadPart = bearer.split(".")[1];
    if (payloadPart) {
      const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
      const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
      verifiedProjectServiceRole = payload.role === "service_role" && payload.ref === expectedProjectRef;
    }
  } catch { /* Invalid payload remains unauthorized; never expose token data. */ }
  if (!verifiedProjectServiceRole) {
    return new Response(JSON.stringify({ok:false,error:"VERIFIED_PROJECT_SERVICE_ROLE_REQUIRED",read_only:true,funds_moved:false}), {
      status:403, headers:{"content-type":"application/json","cache-control":"no-store"}
    });
  }
  const runtimeVariablePresent = runtimeKey.length > 0;
  const incomingBearerPresent = bearer.length > 0;
  return new Response(JSON.stringify({
    ok:true,
    diagnostic:"SERVICE_ROLE_ENV_MATCH",
    runtime_variable_present:runtimeVariablePresent,
    incoming_bearer_present:incomingBearerPresent,
    lengths_match:runtimeVariablePresent && incomingBearerPresent && runtimeKey.length === bearer.length,
    exact_match:runtimeVariablePresent && incomingBearerPresent && runtimeKey === bearer,
    read_only:true,
    funds_moved:false
  }), {headers:{"content-type":"application/json","cache-control":"no-store"}});
}

export function isServiceRoleRequest(
  request: Request,
  expectedKey: string = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
): boolean {
  if (!expectedKey) return false;
  const bearer = extractBearerToken(request);
  if (!bearer) return false;
  const actual = new TextEncoder().encode(bearer);
  const expected = new TextEncoder().encode(expectedKey);
  if (actual.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual[i] ^ expected[i];
  return difference === 0;
}

export function serviceRoleFailure(
  request: Request,
  expectedKey: string = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
): Response | null {
  if (isServiceRoleRequest(request, expectedKey)) return null;
  return new Response(JSON.stringify({
    ok: false,
    error: "SERVICE_ROLE_REQUIRED",
    read_only: true,
    funds_moved: false,
  }), {
    status: 403,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, apikey, content-type",
      "access-control-allow-methods": "GET, OPTIONS",
    },
  });
}
