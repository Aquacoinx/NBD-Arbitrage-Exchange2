
# NBD Arbitrage Exchange

A cross-chain arbitrage platform designed to identify and execute potential price differences between supported crypto markets.

## Supported Markets

### Solana
- NBD / USDC
- Network: Solana
- NBD Mint: `Cc6a9KAdt4Q4c8bj2NPXBKVPaJ55RUrNAqgrGKqSjupx`

### Robinhood Chain
- NBD / USDG
- Network: Robinhood Chain
- Chain ID: `4663`
- NBD Contract: `0x161e021885512519572b62a596c5c8b02f6ca6b6`
- NBB Contract: `0xfc786a3d29753aea901020c628e57354a1361690`

## Platform Fees and Incentives

- Platform trading fee: 0.25%
- Minimum target net profit: 1.5%
- Marketing reward allocation: 5% of the approved marketing reward budget
- Reward funding source: Marketing budget
- Traders retain their arbitrage profits after applicable fees.

Rewards are subject to approval, eligibility and available funding. Profits are not guaranteed.

## Core Features

- Cross-chain market monitoring
- Arbitrage opportunity scanner
- Estimated profit calculator
- Manual trade interface
- Optional automated trading
- Trade history and execution records
- Marketing reward tracking
- Inventory and risk monitoring

## Security

- No seed phrase or private key storage in the frontend.
- Wallet signing must happen through secure wallet connections.
- Automated trading is disabled by default.
- Markets remain disabled until liquidity, routing, pricing and settlement are verified.
- Risk controls and transaction monitoring are required before live trading.

## Technology

- Next.js
- TypeScript
- Supabase
- Jupiter Swap API for Solana
- Verified EVM routing for Robinhood Chain
- Vercel deployment

## Development Status

**Development in progress.**

Live trading is not yet enabled. Market integrations, liquidity verification, execution handling and security testing are still required.

## Project Goal

Build a transparent cross-chain arbitrage platform that helps users identify genuine market opportunities while maintaining clear fees, risk controls and execution records.

---

NBD Arbitrage Exchange  
Built by the NBD ecosystem.
