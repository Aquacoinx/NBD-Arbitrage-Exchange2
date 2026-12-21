import { createHmac } from "node:crypto";

const secret = "isolated-http-test-secret-at-least-32-bytes";
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const header = b64({ alg: "HS256", typ: "JWT" });
const payload = b64({ role: "service_role", exp: Math.floor(Date.now()/1000)+300 });
const signature = createHmac("sha256", secret).update(header+"."+payload).digest("base64url");
const token = header+"."+payload+"."+signature;
const base = "http://127.0.0.1:8000";
const cycle = "11111111-1111-4111-8111-111111111111";
const leg = "22222222-2222-4222-8222-222222222222";

const noAuth = await fetch(base+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash=wrong");
if (noAuth.status !== 401) throw new Error("reader auth boundary failed: "+noAuth.status);

const badId = await fetch(base+"/?cycle_id=bad&leg_id="+leg+"&tx_hash=wrong", {
  headers: { authorization: "Bearer "+token }
});
if (badId.status !== 400) throw new Error("reader request validation failed: "+badId.status);

const mismatch = await fetch(base+"/?cycle_id="+cycle+"&leg_id="+leg+"&tx_hash=not-linked", {
  headers: { authorization: "Bearer "+token }
});
const body = await mismatch.json();
if (mismatch.status !== 409 || body.error !== "TX_HASH_NOT_LINKED_TO_THIS_LEG") {
  throw new Error("reader did not retrieve fixture through real PostgREST before rejecting mismatched hash: "+mismatch.status+" "+JSON.stringify(body));
}
if (body.database_write !== undefined || body.funds_moved !== undefined) {
  throw new Error("mismatch response unexpectedly claims evidence write or fund movement");
}
console.log("PASS: live Deno HTTP handler -> local PostgREST -> isolated PostgreSQL; auth, validation and DB-backed hash-link rejection");
