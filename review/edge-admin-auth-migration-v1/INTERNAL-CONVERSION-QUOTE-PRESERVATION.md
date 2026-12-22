# Internal NBD/NBB conversion quote preservation

- Deployed function version: 2
- Deployed bundle SHA-256: `58c61361decf321aa77be4123c4137143a7d2145b4f0fa533b3d875a5128bd89`
- Exact original source SHA-256: `8a58f9267cb95c5ff00b67954fcdeceb65c92f4f12e2ca3adb1c4dd374667dc4`
- Preserved original: `supabase/functions/_deployed_originals/nbd-nbb-internal-conversion-quote/index.ts`
- Candidate source blob: `bf7f12ae6282fa41797ed898a75a657708cadbc7`

The review candidate adds the shared verified-admin gate and keeps the function read-only. It checks both source and destination free inventory, values NBD and NBB independently using their own market references, and explicitly refuses to mark the reference calculation executable while the 2%/4% fee assumptions remain unverified.

No production Edge Function was deployed or changed.
