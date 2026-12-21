import assert from "node:assert/strict"; import fs from "node:fs";
const s=fs.readFileSync(new URL("./index.ts",import.meta.url),"utf8"), q=fs.readFileSync(new URL("./controlled_execution_fee_rpc.sql",import.meta.url),"utf8");
assert.equal((s.match(/feeEvidenceRpc\("record_execution_fee_evidence"/g)||[]).length,2);
assert.equal((s.match(/feeEvidenceRpc\("finalize_execution_fee_evidence"/g)||[]).length,2);
assert.doesNotMatch(s,/dbWrite\("cycle_leg_fee_evidence",\s*\{\s*method:\s*"(POST|PATCH)"/);
assert.doesNotMatch(s,/verification_status:\s*"pending"[\s\S]{0,150}verified_at:\s*null/);
assert.match(s,/if \(!\/\^\\d\+\$\//);
assert.match(q,/service_role_required/); assert.match(q,/fee_evidence_status_regression_forbidden/); assert.match(q,/cycle_leg_fee_evidence_native_relay_idempotency/);
console.log("PASS static controlled fee RPC assertions");