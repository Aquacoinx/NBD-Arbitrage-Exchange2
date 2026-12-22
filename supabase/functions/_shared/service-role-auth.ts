/// <reference lib="deno.ns" />

/**
 * This endpoint is a machine-to-machine evidence worker. Its only current
 * caller is the realized-P&L audit, which forwards SUPABASE_SERVICE_ROLE_KEY.
 * Human administrator JWTs and arbitrary authenticated-user JWTs are not
 * accepted here. Keep the gateway verify_jwt setting enabled as a second gate.
 */
export function isServiceRoleRequest(
  request: Request,
  expectedKey: string = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
): boolean {
  if (!expectedKey) return false;
  const match = /^Bearer\\s+([^\\s]+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) return false;
  const actual = new TextEncoder().encode(match[1]);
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
