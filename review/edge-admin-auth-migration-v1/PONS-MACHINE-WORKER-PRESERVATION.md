# Pons V2 machine-worker source preservation

- Deployed function: `pons-v2-fee-verification-pipeline`
- Deployed version: 67
- Deployed runtime SHA-256: `a2f0985a39742e9e93abfce26b2cc8683e18f1929e8c075ab81bcf1a178828ad`
- Preserved original source: `supabase/functions/_deployed_originals/pons-v2-fee-verification-pipeline/index.ts`
- Preserved source blob SHA: `a2946b8de4e9a053e4c5ee33004dd2edb5bea2cd`
- Candidate source: `supabase/functions/pons-v2-fee-verification-pipeline/index.ts`
- Candidate blob SHA: `083eeddfc4c495594c114f2d09dd0e221157a373`
- Shared machine-auth helper blob SHA: `2a37c53b53e8da021cc295d246d6990db53a494b`

The candidate preserves the deployed v67 pipeline behavior and replaces the bearer-presence-only check with exact service-role bearer verification. The P&L audit calls this worker using the configured service-role bearer. Human administrator and ordinary authenticated-user JWTs are rejected. Gateway JWT verification remains enabled in `supabase/config.toml`.

No production Edge Function was deployed or changed. The preserved original is immutable rollback evidence; the candidate is review-only pending CI and caller-graph verification.

## Type-check qualification

The deployed v67 source produces 29 existing TypeScript diagnostics under the current Deno 2 CI checker, including union inference, unknown collection element types, and ethers Fragment typing. These are not introduced by the machine-auth patch. The CI therefore type-checks the new shared helper and executes its unit/static contract tests, but does not claim that the legacy 162 KB Pons worker is Deno-2 type-clean. The deployed source remains preserved exactly for rollback comparison. A separate typed refactor is required before claiming full source type-check coverage.

## Persistence behavior

The deployed worker is not a zero-write endpoint despite returning `read_only: true`: it persists FeeEscrow scan checkpoints and Pons fee-credit event evidence through service-role database requests. Those are internal evidence writes, not wallet transfers or swaps. This is why a bearer-presence-only gate was insufficient. Caller discovery remains part of the required review; the known realized-P&L audit caller forwards the configured service-role bearer.
