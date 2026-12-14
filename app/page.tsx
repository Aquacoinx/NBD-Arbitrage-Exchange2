
"use client";

import { useMemo, useState } from "react";
import { Activity, ArrowLeftRight, ArrowDownUp, ShieldCheck, Wallet, TrendingUp, RefreshCw, LockKeyhole, Menu, X } from "lucide-react";

const markets = [
  { name: "Solana", pair: "NBD / USDC", network: "Solana", note: "Liquidity and Jupiter swap route require verification." },
  { name: "Robinhood Chain", pair: "NBD / USDG", network: "Chain ID 4663", note: "Liquidity and EVM swap route require verification." }
];

export default function Home() {
  const [active, setActive] = useState("Overview");
  const [amount, setAmount] = useState("100");
  const [buyPrice, setBuyPrice] = useState("0.010");
  const [sellPrice, setSellPrice] = useState("0.011");
  const [menuOpen, setMenuOpen] = useState(false);

  const estimate = useMemo(() => {
    const a = Number(amount), b = Number(buyPrice), s = Number(sellPrice);
    if (!a || !b || !s || a <= 0 || b <= 0 || s <= 0) return null;
    const gross = ((s - b) / b) * 100;
    return { gross, net: gross - 0.5, value: a * ((s-b)/b) - a*0.005 };
  }, [amount, buyPrice, sellPrice]);

  const nav = ["Overview", "Markets", "Trade", "Automation"];

  return (
    <main className="shell">
      <aside className={menuOpen ? "sidebar open" : "sidebar"}>
        <div className="brand">
          <div className="brand-mark">N</div>
          <div><b>NBD</b><span>ARBITRAGE EXCHANGE</span></div>
          <button className="close-menu" onClick={() => setMenuOpen(false)}><X size={18}/></button>
        </div>
        <div className="nav-label">WORKSPACE</div>
        {nav.map(item => (
          <button key={item} className={active === item ? "nav-item selected" : "nav-item"}
            onClick={() => { setActive(item); setMenuOpen(false); }}>
            {item === "Overview" ? <Activity size={17}/> : item === "Markets" ? <ArrowLeftRight size={17}/> : item === "Trade" ? <ArrowDownUp size={17}/> : <RefreshCw size={17}/>}
            {item}
          </button>
        ))}
        <div className="sidebar-bottom">
          <div className="secure"><ShieldCheck size={17}/><span><b>Safety mode</b><small>Live trading disabled</small></span></div>
          <small className="version">NBD Exchange · Development</small>
        </div>
      </aside>

      <section className="main">
        <header className="topbar">
          <button className="menu-btn" onClick={() => setMenuOpen(true)}><Menu size={20}/></button>
          <div><span className="eyebrow">NBD ECOSYSTEM / EXCHANGE</span><h1>{active}</h1></div>
          <div className="top-right"><span className="status-dot"/> DEVELOPMENT MODE <button className="wallet-btn" disabled><Wallet size={16}/> Connect wallet</button></div>
        </header>

        {active === "Overview" && <>
          <section className="welcome">
            <div><span className="eyebrow blue">CROSS-CHAIN MARKETPLACE</span>
              <h2>Find the spread.<br/><em>Check the risk.</em></h2>
              <p>Monitor potential price differences between NBD markets on Solana and Robinhood Chain.</p>
            </div>
            <div className="welcome-icon"><ArrowLeftRight size={52}/></div>
          </section>
          <div className="stats-grid">
            <Stat label="Markets monitored" value="2" sub="Both awaiting verification"/>
            <Stat label="Platform fee" value="0.25%" sub="Per executed trade"/>
            <Stat label="Target net spread" value="1.5%" sub="Minimum pre-trade target"/>
            <Stat label="Automated trading" value="OFF" sub="Disabled by default"/>
          </div>
          <div className="section-head"><div><span className="eyebrow">MARKET STATUS</span><h3>Supported markets</h3></div>
            <button className="text-btn" onClick={() => setActive("Markets")}>View markets →</button>
          </div>
          <div className="market-grid">{markets.map(m => <MarketCard key={m.name} market={m}/>)}</div>
          <div className="notice"><ShieldCheck size={20}/><div><b>Trading protection is active</b><p>No live orders can be submitted. Markets must pass liquidity, route, pricing and settlement checks before trading is enabled.</p></div></div>
        </>}

        {active === "Markets" && <>
          <div className="page-intro"><h2>Market monitor</h2><p>Markets remain disabled until live liquidity and executable swap routes are confirmed.</p></div>
          <div className="market-grid">{markets.map(m => <MarketCard key={m.name} market={m}/>)}</div>
        </>}

        {active === "Trade" && <>
          <div className="page-intro"><h2>Profit estimator</h2><p>Estimate a hypothetical spread. This does not fetch live prices or place orders.</p></div>
          <div className="calculator">
            <div className="calc-title"><TrendingUp size={20}/><b>Manual trade calculator</b><span className="pill warning">Simulation only</span></div>
            <div className="fields">
              <label>Trade size (USD)<input value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal"/></label>
              <label>Buy price<input value={buyPrice} onChange={e => setBuyPrice(e.target.value)} inputMode="decimal"/></label>
              <label>Sell price<input value={sellPrice} onChange={e => setSellPrice(e.target.value)} inputMode="decimal"/></label>
            </div>
            <div className="estimate">
              <div><span>Estimated gross spread</span><b>{estimate ? estimate.gross.toFixed(2)+"%" : "—"}</b></div>
              <div><span>Estimated net spread*</span><b>{estimate ? estimate.net.toFixed(2)+"%" : "—"}</b></div>
              <div><span>Estimated net amount*</span><b>{estimate ? "$"+estimate.value.toFixed(2) : "—"}</b></div>
            </div>
            <p className="fine-print">*Assumes 0.25% fee on each side. Excludes network fees, slippage, price impact and failed transactions. Actual profit may be lower or negative.</p>
            <button className="primary-btn" disabled><LockKeyhole size={16}/> Live trading unavailable</button>
          </div>
        </>}

        {active === "Automation" && <>
          <div className="page-intro"><h2>Automation controls</h2><p>Automated execution is not available until integrations and safeguards are tested.</p></div>
          <div className="automation-card">
            <div className="automation-icon"><LockKeyhole size={26}/></div>
            <div><h3>Automated trading is disabled</h3><p>Bot execution, wallet permissions and live order routing are not connected. This control will remain off until risk limits and settlement recovery are implemented and verified.</p><span className="pill warning">OFF · Default safety setting</span></div>
          </div>
        </>}
        <footer>© 2026 NBD Arbitrage Exchange <span>Trading involves risk. Returns are not guaranteed.</span></footer>
      </section>
    </main>
  );
}

function Stat({label, value, sub}: {label:string; value:string; sub:string}) {
  return <div className="stat-card"><span>{label}</span><strong>{value}</strong><small>{sub}</small></div>;
}

function MarketCard({market}: {market: typeof markets[number]}) {
  return <article className="market-card">
    <div className="market-top"><div className="coin-icon">{market.name === "Solana" ? "S" : "R"}</div><span className="pill warning">Not verified</span></div>
    <h3>{market.pair}</h3><p>{market.name} · {market.network}</p>
    <div className="market-note"><LockKeyhole size={15}/>{market.note}</div>
    <div className="market-foot"><span>Market status</span><b>Disabled</b></div>
  </article>;
}
