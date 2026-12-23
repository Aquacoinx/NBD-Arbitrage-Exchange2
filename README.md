# NBD Arbitrage Exchange

A read-only monitoring and accounting interface for evaluating a proposed six-leg round trip between the independent NBD and NBB markets.

## Six-leg route under evaluation

1. **USDC → NBD** — Solana swap via Jupiter.
2. **NBD → NBB** — cross-chain settlement. Relay and any independently validated alternative must be compared using executable quotes, source receipts, destination receipts, fees and security evidence.
3. **NBB → USDG** — Robinhood Chain sell route via Pons.
4. **USDG → NBB** — Robinhood Chain return buy route via Pons.
5. **NBB → NBD** — reverse cross-chain settlement with independently verified destination receipt.
6. **NBD → USDC** — final Solana swap via Jupiter.

The stablecoin bridge alternative (USDG ↔ USDC) may be evaluated as a separate route architecture. It must not be assumed cheaper or safer without comparable executable quotes and verified settlement evidence.

## Independent markets and assets

### Solana
- NBD / USDC
- Network: Solana
- NBD mint: `Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx`
- USDC mint: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`

### Robinhood Chain
- NBB / USDG
- Chain ID: `4663`
- NBB contract: `0xfc786a3d29753aea901020c628e57354a1361690`
- USDG contract: `0x5fc5360d0400a0fd4f2af552add042d716f1d168`

NBD and NBB are different assets in different markets. They must never be treated as equal-value units or matched by token quantity. Every leg must use actual quote output and independently verified received amounts.

## Profit and accounting rules

- Target net return: 2–5%, after all verified fees and network costs.
- No fixed or assumed fee percentages. Use actual transaction and provider fee evidence.
- Count each fee exactly once.
- Do not manufacture profit with platform subsidies.
- Do not label estimates, unverified transfers or participant principal as realized profit.
- Report a net-profit signal only after all six legs, both settlement directions, destination receipts and costs are reconciled.
- A quote or market-feed response alone is not proof of execution or settlement.

## Safety

- Read-only monitoring and diagnostics by default.
- Trading, signing, broadcasting, approvals, swaps, transfers and payouts remain disabled.
- No automatic or public trading.
- Do not move funds during development or testing.
- Provider selection remains unapproved until route quality, costs, settlement proof, security and recovery handling are validated.

## Technology

- Next.js and TypeScript
- Supabase Auth and Edge Functions
- Jupiter for Solana quote/swap integration
- Robinhood Chain and Pons diagnostics
- Relay and alternative cross-chain settlement adapters under evaluation
- Vercel deployment

## Development status

**Not production-ready.** The dashboard presents the six-leg route as an unverified execution map. A completed round trip and independently verified realized profit have not yet been demonstrated. Mocked tests do not establish live route readiness.

## Local development

```bash
npm install
npm run dev
npm run build
```

Required public browser configuration:
- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`

Never commit service-role keys, private keys, seed phrases, access tokens or RPC credentials.

---
NBD Arbitrage Exchange
