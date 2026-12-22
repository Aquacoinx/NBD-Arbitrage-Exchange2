# Independent market reference collector preservation

- Deployed function version: 14
- Deployed bundle SHA-256: `5ead14df33af7e37adac3374db88982d1e1dc65e5dd03cce738e77a3d98da851`
- Exact original source SHA-256: `0c2c5b6ef8a426508776422edddc004efc800e8ca72f012400f7d24efdcded72`
- Preserved original: `supabase/functions/_deployed_originals/round-cycle-independent-market-reference-collector/index.ts`
- Candidate source blob: `5e696dc924199907633df22f4a880e07ae66f914`

The collector fetches market references and persists them through the service-role `record_route_token_usd_valuation` RPC. The deployed endpoint required a valid gateway JWT but did not check the human administrator allowlist. The candidate adds the shared verified-admin gate before any external fetch or database write.

The collector still reports `RECEIVED_NOT_VERIFIED`; its market feeds are references, not independent attestations or executable quotes. No production Edge Function was deployed or changed.
