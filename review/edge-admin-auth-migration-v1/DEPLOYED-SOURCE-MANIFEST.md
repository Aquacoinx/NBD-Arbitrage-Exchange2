# Deployed Edge Function source baseline

Captured read-only from Supabase project `crcjqloicrucpygrzszb` on 2026-12-22. Each pristine file is stored under `supabase/functions/_deployed_originals/<function>/index.ts`. Hashes below are the Supabase Edge Function bundle SHA-256 returned by the source export API; they are recorded for provenance and are not represented as per-file SHA-256 values.

The machine-readable `supabase/functions/deployed-source-manifest.json` also stores `preserved_source_sha256` for every original file. CI recomputes each raw source hash and checks it against that field; `deployed_bundle_sha256` is checked separately against the live Supabase bundle metadata. The 28 original migration sources were compared byte-for-byte with their preserved originals. The additional Relay quote writer original has been exported and is undergoing the same hash verification.

| Function | Deployed version | Bundle SHA-256 |
|---|---:|---|
| `central-wallet-capital-refresh` | 2 | `8e406b443fa29ec71e775ae66acae60e7ee60041a2bea9c696b38cf938f70115` |
| `central-wallet-balance-snapshot` | 6 | `b6a8d38b11856195ebe950268fade916e5a9221bdeafa92e221eb1057c296cea` |
| `central-wallet-sell-valuation` | 26 | `3a182f016523f73c630dbbf0ad8646f429558b94f7fcada77b5b5ba6188001f3` |
| `central-wallet-capital-allocator` | 6 | `ecea23a070f29f9680a37ea6a7e228bc090dda4431da1587145c2622ea64127a` |
| `central-wallet-capital-plan` | 2 | `6b27bf9d5bdf9113e40e160a0a6a40fc3dd821a53d9797c94a6c87cca7858ce7` |
| `central-wallet-funding-admin` | 4 | `3bb5282e4992463dfdd7406e848ec0fb23fc091a65b0570557bf4ec63659d95c` |
| `central-wallet-nbd-balance-refresh` | 2 | `219422f024fe342c79d70aadaddb0b1a8f0bb84980f0eeecc80a327bbcd0eca9` |
| `central-wallet-nbd-valuation-pipeline` | 3 | `bd960483f713e1afed8a2ff6a4ce8d7e88e7757cef13223c8c92be4163b85904` |
| `capital-readiness-smoke-test` | 2 | `d353ef552725c6867de87492a1bd0a8f0f67f086b82c5d1330c1803a782bb7d4` |
| `startup-capital-dashboard` | 2 | `fdc468cc0e9c243d74640bc1b37c648b2391f1ce613301b3d4360957fe9a541c` |
| `startup-capital-recovery-verifier` | 3 | `f5c69342c4db1278970e1ffa860627a7043ac9a9e7e45bf66846c02e6ca733fd` |
| `queue-capital-coverage-gate` | 3 | `fea8c228450bf239764c1d29c0a78ab6d4da23a94edf1328f2dbb010dd840da0` |
| `outgoing-funds-recovery-gate` | 4 | `45b239be25196250f7465eeb3532e5915cd44d6d580d7c46ecce2e1d40889611` |
| `round-cycle-route-readiness-gate` | 2 | `6d8383e55c2293b76035a8fa6c0f512dd350d6bdaf9b81220a24df27134010fd` |
| `admin-creator-fee-funding-dashboard` | 4 | `1908b56d74c217e23228506dd97393b3fd6dcb3f21d2342c2367ed2786ef4a4a` |
| `creator-fee-admin-workflow` | 4 | `47146593588fef3d4ebc549673ad7783bedfb28e686b5118cc3723414b9da31e` |
| `creator-fee-central-wallet-deposit-verifier` | 5 | `59ca222f4f94209d8eee7072c18a6b8dcb4ca2a2fca1fc484c5f87e461ed190e` |
| `creator-fee-deposit-valuation` | 5 | `99cd2baabe539f3bb79771a151be78f3f17ab94acec1e70e629ab3f26021ef86` |
| `nbd-admin` | 10 | `013b93dd30a16016324ac76397d38346251172fede69956fe7c83def31a24af0` |
| `nbd-verify` | 10 | `e31e12f3bdd482d963d2b4fb88d89198226811832cc80cd2bd074c3b134afd2d` |
| `nbd-relay-sequential-cycle-evaluator` | 6 | `94d2c0bc43f7dffc770473fb2c668bebedbef901873dfb52560af1cda363b433` |
| `cross-chain-recovery-qualification-gate` | 3 | `3489c734a695bcdcad55a5c4b12623f8c0cbfb54e90c3a335e6fa5a3273de160` |
| `internal-cross-chain-route-feasibility-engine` | 2 | `ff8943efb9754eb03bd2e87dd1ad7515c05a4d4658f00be5ea605f913e5fbf3b` |
| `round-cycle-live-six-leg-preflight` | 37 | `46fc9bacefa53b3e20183d20ad434769f926f235fa068b4d7d7aea470849c5a3` |
| `relay-message-correlation-verifier` | 2 | `1e8b2227ac61e37e7e0c2f192bc7c8616ddf524a9afeec5de8427297e4b7b428` |
| `chain-settlement-reconciliation-writer` | 3 | `2de76a1e2899c9a6c4b1fd8eebdbe3cfc7c7eb3fc8660b11ad83a740bb7279cc` |
| `transaction-settlement-evidence-reader` | 15 | `7cdc26038448749164cb813e2a84e5257443460744c45e731f37a178464920c3` |
| `cross-chain-two-sided-settlement-reconciler` | 2 | `b939901af2bf58de1c286398e403d1bf6390402506c9f209ba2ee17eff7b9102` |
| `round-cycle-realized-pnl-audit` | 21 | `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc` |

Total: 29 functions; the 29th raw source hash is being added after the current rollback-integrity CI run. These are immutable review baselines; do not edit them. Candidate patches belong in `supabase/functions/<function>/index.ts`. No function was deployed or changed in Supabase by this export.

## Rollback procedure (documented, not executed)

The live Supabase function inventory was re-read after the candidate edits. All
29 deployed function versions still match this manifest, and their live
`verify_jwt` values remain unchanged. The candidate branch has not been
deployed.

If a future deployment is separately approved and a function must be restored:

1. Stop further rollout and identify the exact affected function slug.
2. Restore only that function's pristine source into its deployable path:
   `cp supabase/functions/_deployed_originals/<slug>/index.ts supabase/functions/<slug>/index.ts`.
3. If gateway configuration was changed, restore that function's original
   `verify_jwt` value from `supabase/functions/deployed-source-manifest.json`
   before pushing config. The manifest records the pre-migration value for
   every function.
4. Inspect the config diff, then deploy only the named function to the explicit
   project:
   `supabase functions deploy <slug> --remote=crcjqloicrucpygrzszb`.
5. Verify the deployed function version, `verify_jwt` value, and read-only
   health response before resuming any rollout.

For Supabase CLI v3, the current configuration command is
`supabase config push --remote=crcjqloicrucpygrzszb`; it changes remote project
configuration and must only be run after a reviewed diff and separate approval.
The deploy and config commands are intentionally shown without `--yes`, so
the CLI's confirmation prompt remains enabled. Never use `--prune` for this
rollback.

This is a documented recovery sequence, not a rehearsed rollback. No production
function, config, secret, or trading control has been changed.
