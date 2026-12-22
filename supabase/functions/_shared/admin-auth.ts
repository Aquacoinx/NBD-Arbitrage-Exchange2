/// <reference lib="deno.ns" />
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

/**
 * Only these two already-registered Supabase Auth users may access admin
 * endpoints. Authorization is based on the immutable Auth user UUID, never
 * on an email address, request body, user metadata, or a custom header.
 */
export const ADMIN_USER_IDS = new Set([
  "c481696c-f50a-4f4b-b238-c1e3b3cb7fca",
  "f8c6b21c-c476-44b5-aad7-49b528d9c21d",
]);

export const ADMIN_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export type VerifiedUser = { id: string };
export type UserVerifier = (accessToken: string) => Promise<VerifiedUser | null>;

export type AdminAuthorization =
  | { ok: true; userId: string }
  | { ok: false; status: 401 | 403 | 503; error: string };

class AuthConfigurationError extends Error {}

async function verifySupabaseUser(accessToken: string): Promise<VerifiedUser | null> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!supabaseUrl || !anonKey) {
    throw new AuthConfigurationError("SUPABASE_AUTH_CONFIGURATION_MISSING");
  }

  // getUser(token) verifies the token with Supabase Auth; do not decode JWT
  // claims locally and do not treat a service-role key as an admin user.
  const supabase = createClient(supabaseUrl, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
  const { data, error } = await supabase.auth.getUser(accessToken);
  if (error || !data.user?.id) return null;
  return { id: data.user.id };
}

/**
 * Call this at the start of every externally reachable administrator route.
 * verifyUser is injectable solely to make the authorization contract
 * deterministic and network-free in unit tests.
 */
export async function authorizeAdminRequest(
  request: Request,
  verifyUser: UserVerifier = verifySupabaseUser,
): Promise<AdminAuthorization> {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
  if (!match) {
    return { ok: false, status: 401, error: "AUTH_REQUIRED" };
  }

  try {
    const user = await verifyUser(match[1]);
    if (!user?.id) {
      return { ok: false, status: 401, error: "INVALID_OR_EXPIRED_USER_TOKEN" };
    }
    if (!ADMIN_USER_IDS.has(user.id)) {
      return { ok: false, status: 403, error: "ADMIN_USER_NOT_ALLOWLISTED" };
    }
    return { ok: true, userId: user.id };
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return { ok: false, status: 503, error: error.message };
    }
    return { ok: false, status: 503, error: "AUTH_VERIFICATION_UNAVAILABLE" };
  }
}

/**
 * Forward the original human administrator's JWT to a protected child
 * function. Never substitute the service-role key for the user identity.
 */
export function forwardedAdminHeaders(
  request: Request,
  anonKey: string = Deno.env.get("SUPABASE_ANON_KEY") ?? "",
): Record<string, string> {
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer\\s+[^\\s]+$/i.test(authorization)) {
    throw new Error("AUTH_REQUIRED");
  }
  if (!anonKey) {
    throw new Error("SUPABASE_AUTH_CONFIGURATION_MISSING");
  }
  return {
    authorization,
    apikey: anonKey,
    "content-type": "application/json",
  };
}

/** Uniform fail-closed response used by every migrated Edge Function. */
export async function adminAuthFailure(
  request: Request,
  verifyUser: UserVerifier = verifySupabaseUser,
): Promise<Response | null> {
  const result = await authorizeAdminRequest(request, verifyUser);
  if (result.ok) return null;
  return new Response(JSON.stringify({ ok: false, error: result.error, read_only: true }), {
    status: result.status,
    headers: {
      ...ADMIN_CORS_HEADERS,
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}
