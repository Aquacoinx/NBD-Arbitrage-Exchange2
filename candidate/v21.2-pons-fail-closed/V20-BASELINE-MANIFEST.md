# Deployed v20 baseline manifest

- Project ref: `crcjqloicrucpygrzszb`
- Function slug: `round-cycle-realized-pnl-audit`
- Deployed version at inspection: `20`
- Entrypoint: `source/index.ts`
- Source length: `45,078` characters
- SHA-256: `7e3520f82a3d21fff6600d41f45d75b002b322885840e9e8514f3caf56f4788d`

The full source was retrieved from the connected Supabase service and inspected. The live v20 function remains deployed. This manifest pins the source identity; it is not itself a copy of the rollback source. Before any separately approved deployment, retrieve the full v20 source again, verify this SHA-256, and save that exact file as the rollback artifact. Abort deployment if the deployed version or digest differs.

- Supabase ezbr_sha256 metadata: `98c9511c4ab8e2332be5ada1381487868c4006725f0efa96cc5c6831f1764ccc`
- This metadata digest is recorded separately and is not represented as the source-file SHA-256.
- The retrieved live v20 `index.ts` and preserved GitHub rollback source were compared character-for-character and matched.
