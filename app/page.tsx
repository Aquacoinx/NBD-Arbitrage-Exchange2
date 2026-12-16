 
"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  Activity,
  ArrowLeftRight,
  ArrowDownUp,
  ShieldCheck,
  RefreshCw,
  LockKeyhole,
  Menu,
  X,
  LogIn,
  LogOut,
  UserPlus
} from "lucide-react";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SESSION_KEY = "nbd_exchange_session";

type Verdict = "WAITING" | "BELOW TARGET" | "10–20% NET PROFIT" | "ABOVE TARGET";

export default function Home() {
  const [active, setActive] = useState("Overview");
  const [menuOpen, setMenuOpen] = useState(false);
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authMessage, setAuthMessage] = useState("");
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState("");
  const [marketData, setMarketData] = useState<any>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;
      setSignedIn(Boolean(session?.access_token));
    } catch {
      localStorage.removeItem(SESSION_KEY);
    }
  }, []);

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError("");
    setAuthMessage("");

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      setAuthError("Account access is unavailable.");
      return;
    }

    if (mode === "signup") {
      if (password.length < 8) {
        setAuthError("Password must contain at least 8 characters.");
        return;
      }
      if (password !== confirmPassword) {
        setAuthError("Passwords do not match.");
        return;
      }
    }

    setAuthLoading(true);

    try {
      const endpoint = mode === "signup"
        ? `${SUPABASE_URL}/auth/v1/signup`
        : `${SUPABASE_URL}/auth/v1/token?grant_type=password`;

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: SUPABASE_KEY
        },
        body: JSON.stringify({ email: email.trim(), password })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.msg || data.message || data.error_description ||
          data.error || "Account request failed."
        );
      }

      if (mode === "signup" && !data.access_token) {
        setMode("signin");
        setPassword("");
        setConfirmPassword("");
        setAuthMessage("Account created. Check your email to verify it.");
        return;
      }

      if (!data.access_token) {
        throw new Error("Verify your email, then sign in.");
      }

      localStorage.setItem(SESSION_KEY, JSON.stringify({
        access_token: data.access_token,
        email: data.user?.email || email.trim()
      }));

      setSignedIn(true);
      setPassword("");
      setConfirmPassword("");
      setAuthMessage("Account connected successfully.");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Sign-in failed.");
    } finally {
      setAuthLoading(false);
    }
  }

  function signOut() {
    localStorage.removeItem(SESSION_KEY);
    setSignedIn(false);
    setMarketData(null);
    setMarketError("");
    setAuthMessage("You have signed out.");
  }

  async function refreshMarketFeed() {
    setMarketLoading(true);
    setMarketError("");

    try {
      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;

      if (!session?.access_token) {
        throw new Error("Please sign in first.");
      }

      const response = await fetch(
        `${SUPABASE_URL}/functions/v1/nbd-arbitrage-market-feed`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: SUPABASE_KEY!,
            Authorization: `Bearer ${session.access_token}`
          },
          body: JSON.stringify({})
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || "Market refresh failed.");
      }

      setMarketData(data);
    } catch (error) {
      setMarketError(error instanceof Error ? error.message : "Unable to refresh.");
    } finally {
      setMarketLoading(false);
    }
  }

  const feed = marketData?.result ?? marketData;

  const completeCycleVerified =
    feed?.complete_cycle_verified === true &&
    feed?.solana_route_verified === true &&
    feed?.robinhood_route_verified === true &&
    feed?.settlement_verified === true &&
    typeof feed?.complete_cycle_net_return_pct === "number" &&
    Number.isFinite(feed.complete_cycle_net_return_pct);

  const netReturn = completeCycleVerified
    ? feed.complete_cycle_net_return_pct
    : null;

  const verdict: Verdict = !completeCycleVerified
    ? "WAITING"
    : netReturn! < 10
      ? "BELOW TARGET"
      : netReturn! <= 20
        ? "10–20% NET PROFIT"
        : "ABOVE TARGET";

  const verdictColor: Record<Verdict, string> = {
    "WAITING": "#e5bd70",
    "BELOW TARGET": "#ff8585",
    "10–20% NET PROFIT": "#36c98f",
    "ABOVE TARGET": "#e5bd70"
  };

  const verdictDescription: Record<Verdict, string> = {
    "WAITING": "No verified complete arbitrage opportunity yet.",
    "BELOW TARGET": "The verified opportunity is below the target.",
    "10–20% NET PROFIT": "The verified opportunity meets the net profit target.",
    "ABOVE TARGET": "Opportunity requires manual review."
  };

  const nav = ["Overview", "Markets", "Trade", "Automation"];

  return (
    <main className="shell">
      <aside className={menuOpen ? "sidebar open" : "sidebar"}>
        <div className="brand">
          <div className="brand-mark">N</div>
          <div>
            <b>NBD</b>
            <span>ARBITRAGE EXCHANGE</span>
          </div>
          <button className="close-menu" onClick={() => setMenuOpen(false)}>
            <X size={18} />
          </button>
        </div>

        <div className="nav-label">WORKSPACE</div>

        {nav.map(item => (
          <button
            key={item}
            className={active === item ? "nav-item selected" : "nav-item"}
            onClick={() => {
              setActive(item);
              setMenuOpen(false);
            }}
          >
            {item === "Overview" ? <Activity size={17} /> :
             item === "Markets" ? <ArrowLeftRight size={17} /> :
             item === "Trade" ? <ArrowDownUp size={17} /> :
             <RefreshCw size={17} />}
            {item}
          </button>
        ))}

        <div className="sidebar-bottom">
          <div className="secure">
            <ShieldCheck size={17} />
            <span>
              <b>Safety mode</b>
              <small>Live trading disabled</small>
            </span>
          </div>
        </div>
      </aside>

      <section className="main">
        <header className="topbar">
          <button className="menu-btn" onClick={() => setMenuOpen(true)}>
            <Menu size={20} />
          </button>

          <div>
            <span className="eyebrow">NBD ECOSYSTEM / EXCHANGE</span>
            <h1>{active}</h1>
          </div>

          <div className="top-right">
            <span className="status-dot" />
            {signedIn ? (
              <button className="wallet-btn" onClick={signOut}>
                <LogOut size={16} /> Sign out
              </button>
            ) : (
              <a className="wallet-btn" href="#account">
                <LogIn size={16} /> Sign in
              </a>
            )}
          </div>
        </header>

        {active === "Overview" && (
          <>
            <section className="welcome">
              <div>
                <span className="eyebrow blue">CROSS-CHAIN ARBITRAGE</span>
                <h2>
                  Find the spread.<br />
                  <em>Check the risk.</em>
                </h2>
                <p>
                  Monitor NBD markets across Solana and Robinhood Chain.
                </p>
              </div>
              <div className="welcome-icon">
                <ArrowLeftRight size={52} />
              </div>
            </section>

            <section id="account" className="account-card">
              {signedIn ? (
                <div className="account-connected">
                  <ShieldCheck color="#36c98f" size={23} />
                  <b>Account connected</b>
                </div>
              ) : (
                <div className="auth-panel">
                  <span className="eyebrow blue">ACCOUNT ACCESS</span>
                  <h3>{mode === "signin" ? "Sign in to NBD Exchange" : "Create your account"}</h3>

                  <div className="auth-tabs">
                    <button
                      className={mode === "signin" ? "primary-btn" : "wallet-btn"}
                      onClick={() => {
                        setMode("signin");
                        setAuthError("");
                        setAuthMessage("");
                      }}
                    >
                      <LogIn size={16} /> Sign in
                    </button>
                    <button
                      className={mode === "signup" ? "primary-btn" : "wallet-btn"}
                      onClick={() => {
                        setMode("signup");
                        setAuthError("");
                        setAuthMessage("");
                      }}
                    >
                      <UserPlus size={16} /> Create account
                    </button>
                  </div>

                  <form onSubmit={authenticate}>
                    <label style={labelStyle}>Email address</label>
                    <input
                      type="email"
                      required
                      autoComplete="email"
                      value={email}
                      onChange={e => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      style={inputStyle}
                    />

                    <label style={{ ...labelStyle, marginTop: 14 }}>Password</label>
                    <input
                      type="password"
                      required
                      minLength={8}
                      autoComplete={mode === "signup" ? "new-password" : "current-password"}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      style={inputStyle}
                    />

                    {mode === "signup" && (
                      <>
                        <label style={{ ...labelStyle, marginTop: 14 }}>Confirm password</label>
                        <input
                          type="password"
                          required
                          minLength={8}
                          value={confirmPassword}
                          onChange={e => setConfirmPassword(e.target.value)}
                          placeholder="Confirm password"
                          style={inputStyle}
                        />
                      </>
                    )}

                    {authError && <p role="alert" style={{ color: "#ff7777" }}>{authError}</p>}
                    {authMessage && <p role="status" style={{ color: "#36c98f" }}>{authMessage}</p>}

                    <button
                      className="primary-btn"
                      type="submit"
                      disabled={authLoading}
                      style={{ marginTop: 18, width: "100%", justifyContent: "center" }}
                    >
                      {authLoading ? "Please wait..." :
                        mode === "signup" ? "Create account" : "Sign in"}
                    </button>
                  </form>
                </div>
              )}
            </section>

            <section className="content-card">
              <span className="eyebrow blue">ARBITRAGE SIGNAL</span>
              <h3>Complete-cycle result</h3>

              <div className="signal-box" style={{ borderColor: verdictColor[verdict] }}>
                <div style={{ color: verdictColor[verdict] }} className="signal-value">
                  {verdict}
                </div>
                <p>{verdictDescription[verdict]}</p>
              </div>

              <div className="refresh-row">
                <span>
                  {signedIn ? "Check the latest market data." : "Sign in to refresh market data."}
                </span>
                <button
                  className="primary-btn"
                  onClick={refreshMarketFeed}
                  disabled={!signedIn || marketLoading}
                >
                  <RefreshCw size={16} />
                  {marketLoading ? "Checking..." : "Refresh signal"}
                </button>
              </div>

              {marketError && <p role="alert" className="error-text">{marketError}</p>}
            </section>

            <h2 className="section-heading">Connected markets</h2>
            <div className="market-grid">
              <MarketCard
                name="Solana"
                pair="NBD / USDC"
                status="Monitoring"
              />
              <MarketCard
                name="Robinhood Chain"
                pair="NBB / USDG"
                status="Monitoring"
              />
            </div>

            <div className="stats-grid">
              <Stat label="Markets monitored" value="2" sub="Solana and Robinhood Chain" />
              <Stat label="Net profit target" value="10–20%" sub="After all costs" />
            </div>

            <div className="notice">
              <ShieldCheck size={20} />
              <div>
                <b>Trading protection is active</b>
                <p>Live orders and automated execution remain disabled.</p>
              </div>
            </div>
          </>
        )}

        {active === "Markets" && (
          <>
            <div className="page-intro">
              <h2>Connected markets</h2>
              <p>Monitor both NBD trading pairs.</p>
            </div>
            <div className="market-grid">
              <MarketCard name="Solana" pair="NBD / USDC" status="Monitoring" />
              <MarketCard name="Robinhood Chain" pair="NBB / USDG" status="Monitoring" />
            </div>
            <button
              className="primary-btn"
              onClick={refreshMarketFeed}
              disabled={!signedIn || marketLoading}
            >
              <RefreshCw size={16} />
              {marketLoading ? "Checking..." : "Refresh market data"}
            </button>
            {marketError && <p className="error-text">{marketError}</p>}
          </>
        )}

        {active === "Trade" && (
          <>
            <div className="page-intro">
              <h2>Arbitrage signal</h2>
              <p>Only verified complete-cycle opportunities qualify.</p>
            </div>
            <section className="content-card">
              <div className="signal-box" style={{ borderColor: verdictColor[verdict] }}>
                <div style={{ color: verdictColor[verdict] }} className="signal-value">
                  {verdict}
                </div>
                <p>{verdictDescription[verdict]}</p>
              </div>
              <button
                className="primary-btn"
                onClick={refreshMarketFeed}
                disabled={!signedIn || marketLoading}
              >
                <RefreshCw size={16} />
                {marketLoading ? "Checking..." : "Refresh signal"}
              </button>
              <p className="muted-text">Live trading is disabled. No orders are placed.</p>
            </section>
          </>
        )}

        {active === "Automation" && (
          <>
            <div className="page-intro">
              <h2>Automation controls</h2>
              <p>Automated execution is disabled.</p>
            </div>
            <div className="automation-card">
              <div className="automation-icon">
                <LockKeyhole size={26} />
              </div>
              <div>
                <h3>Automated trading is disabled</h3>
                <p>Bot execution, wallet permissions and live order routing remain off.</p>
                <span className="pill warning">OFF · Safety setting</span>
              </div>
            </div>
          </>
        )}

        <footer>
          © 2026 NBD Arbitrage Exchange
          <span>Trading involves risk. Returns are not guaranteed.</span>
        </footer>
      </section>
    </main>
  );
}

function Stat({ label, value, sub }: {
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="stat-card">
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{sub}</small>
    </div>
  );
}

function MarketCard({ name, pair, status }: {
  name: string;
  pair: string;
  status: string;
}) {
  return (
    <article className="market-card">
      <div className="market-top">
        <div className="coin-icon">{name === "Solana" ? "S" : "R"}</div>
        <span className="pill warning">{status}</span>
      </div>
      <h3>{pair}</h3>
      <p>{name}</p>
      <div className="market-note">
        <LockKeyhole size={15} />
        Awaiting verified trading routes.
      </div>
      <div className="market-foot">
        <span>Trading</span>
        <b>Disabled</b>
      </div>
    </article>
  );
}

const labelStyle: React.CSSProperties = {
  display: "block",
  color: "#c5d2e1",
  fontSize: 13,
  marginBottom: 7
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "13px 14px",
  borderRadius: 8,
  border: "1px solid #354b64",
  background: "#0b1421",
  color: "#fff",
  fontSize: 15,
  outline: "none"
};
