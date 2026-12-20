import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
assert.match(source, /if\(category==="platform_fee"\) return false;/, 'Pons platform_fee must fail closed until its persisted contract exists');
assert.match(source, /PONS_PLATFORM_FEE_PERSISTED_CONTRACT_UNAVAILABLE/, 'explicit Pons blocker reason must be emitted');
assert.equal(source.includes('/functions/v1/pons-v2-fee-verification-pipeline'), false, 'unsafe Pons v66 endpoint remains excluded');
console.log('PASS: 3 Pons platform-fee fail-closed assertions.');
