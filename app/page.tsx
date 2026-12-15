 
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
  const [signedInEmail, setSignedInEmail] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState("");
  const [authMessage, setAuthMessage] = useState("");

  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [queueStatus, setQueueStatus] = useState("");

  const [marketFeedLoading, setMarketFeedLoading] = useState(false);
  const [marketFeedError, setMarketFeedError] = useState("");
  const [marketFeedData, setMarketFeedData] = useState<any>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(SESSION_KEY);
      if (saved) {
        const session = JSON.parse(saved);
        if (session.access_token && session.email) {
          setSignedInEmail(session.email);
        }
      }
    } catch {
      localStorage.removeItem(SESSION_KEY);
    }
  }, []);

  function changeMode(next: "signin" | "signup") {
    setMode(next);
    setAuthError("");
    setAuthMessage("");
    setPassword("");
    setConfirmPassword("");
  }

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError("");
    setAuthMessage("");

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      setAuthError("Account access is not configured.");
      return;
    }

    if (mode === "signup") {
      if (password.length < 8) {
        setAuthError("Use a password with at least 8 characters.");
        return;
      }
      if (password !== confirmPassword) {
        setAuthError("Your passwords do not match.");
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
        body: JSON.stringify({
          email: email.trim(),
          password
        })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.msg ||
          data.message ||
          data.error_description ||
          data.error ||
          "Account request failed."
        );
      }

      if (mode === "signup" && !data.access_token) {
        setMode("signin");
        setPassword("");
        setConfirmPassword("");
        setAuthMessage("Account created. Check your email to verify your account.");
        return;
      }

      if (!data.access_token) {
        throw new Error("Verify your email, then sign in.");
      }

      const session = {
        access_token: data.access_token,
        email: data.user?.email || email.trim()
      };

      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      setSignedInEmail(session.email);
      setPassword("");
      setConfirmPassword("");
      setAuthMessage("You're signed in successfully.");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Account access failed.");
    } finally {
      setAuthLoading(false);
    }
  }

  async function refreshMarketFeed() {
    setMarketFeedLoading(true);
    setMarketFeedError("");
    setMarketFeedData(null);

    try {
      if (!SUPABASE_URL || !SUPABASE_KEY) {
        throw new Error("Supabase connection is not configured.");
      }

      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;

      if (!session?.access_token) {
        throw new Error("Please sign in before refreshing market data.");
      }

      const response = await fetch(
        `${SUPABASE_URL}/functions/v1/nbd-arbitrage-market-feed`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${session.access_token}`
          },
          body: JSON.stringify({})
        }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.message || "Market feed request failed.");
      }

      setMarketFeedData(data);
    } catch (error) {
      setMarketFeedError(
        error instanceof Error ? error.message : "Unable to retrieve market data."
      );
    } finally {
      setMarketFeedLoading(false);
    }
  }

  async function checkQueueStatus() {
    setQueueLoading(true);
    setQueueError("");
    setQueueStatus("");

    try {
      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;

      if (!session?.access_token) {
        throw new Error("Please sign in again.");
      }

      const response = await fetch("/api/queue/status", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${session.access_token}`
        },
        cache: "no-store"
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Unable to retrieve queue status.");
      }

      const queue = data.queue ?? data;
      const item = Array.isArray(queue) ? queue[0] : queue;
      setQueueStatus(item?.status || "No pending requests");
    } catch (error) {
      setQueueError(error instanceof Error ? error.message : "Queue status failed.");
    } finally {
      setQueueLoading(false);
    }
  }

  function signOut() {
    localStorage.removeItem(SESSION_KEY);
    setSignedInEmail("");
    setPassword("");
    setConfirmPassword("");
    setQueueStatus("");
    setQueueError("");
    setMarketFeedData(null);
    setMarketFeedError("");
    setAuthError("");
    setAuthMessage("You have signed out.");
  }

  // Never show a profit signal from a single-chain quote.
  // The feed must explicitly confirm both routes, settlement,
  // and the complete-cycle result after all configured fees.
  const feed = marketFeedData?.result ?? marketFeedData;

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

  const verdictDescription: Record<Verdict, string> = {
    "WAITING": "A complete, verified route across both chains is not available yet.",
    "BELOW TARGET": "The verified complete-cycle return is below the required target.",
    "10–20% NET PROFIT": "The verified complete-cycle return is within the target range after configured fees.",
    "ABOVE TARGET": "The return is above the target range. Manual review is required."
  };

  const verdictColor: Record<Verdict, string> = {
    "WAITING": "#e5bd70",
    "BELOW TARGET": "#ff8585",
    "10–20% NET PROFIT": "#36c98f",
    "ABOVE TARGET": "#e5bd70"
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
          <small className="version">NBD Exchange · Development</small>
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
            DEVELOPMENT MODE
            {signedInEmail ? (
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
                  Monitor the complete NBD arbitrage cycle between Solana
                  and Robinhood Chain.
                </p>
              </div>
              <div className="welcome-icon">
                <ArrowLeftRight size={52} />
              </div>
            </section>

            <section
              id="account"
              style={{
                background: "#111c2c",
                border: "1px solid #263a53",
                borderRadius: 14,
                padding: 22,
                margin: "22px 0",
                scrollMarginTop: 20
              }}
            >
              {signedInEmail ? (
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <ShieldCheck color="#36c98f" size={23} />
                    <h3 style={{ margin: 0 }}>You're signed in</h3>
                  </div>
                  <p style={{ color: "#b7c5d6" }}>{signedInEmail}</p>
                  <button className="primary-btn" onClick={signOut}>
                    <LogOut size={16} /> Sign out
                  </button>
                </div>
              ) : (
                <div style={{ maxWidth: 440, width: "100%" }}>
                  <span className="eyebrow blue">ACCOUNT ACCESS</span>
                  <h3 style={{ fontSize: 22 }}>
                    {mode === "signin" ? "Sign in to NBD Exchange" : "Create your NBD account"}
                  </h3>

                  <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
                    <button
                      type="button"
                      className={mode === "signin" ? "primary-btn" : "wallet-btn"}
                      onClick={() => changeMode("signin")}
                    >
                      <LogIn size={16} /> Sign in
                    </button>
                    <button
                      type="button"
                      className={mode === "signup" ? "primary-btn" : "wallet-btn"}
                      onClick={() => changeMode("signup")}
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
                        <label style={{ ...labelStyle, marginTop: 14 }}>
                          Confirm password
                        </label>
                        <input
                          type="password"
                          required
                          minLength={8}
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={e => setConfirmPassword(e.target.value)}
                          placeholder="Enter your password again"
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
                  <p style={{ color: "#8295aa", fontSize: 12, marginTop: 14 }}>
                    Live trading is disabled.
                  </p>
                </div>
              )}
            </section>

            <section style={{
              background: "#111c2c",
              border: "1px solid #263a53",
              borderRadius: 14,
              padding: 22,
              margin: "22px 0"
            }}>
              <span className="eyebrow blue">ARBITRAGE SIGNAL</span>
              <h3 style={{ margin: "8px 0 18px" }}>Complete-cycle result</h3>

              <div style={{
                background: "#091321",
                border: `1px solid ${verdictColor[verdict]}`,
                borderRadius: 12,
                padding: "28px 18px",
                textAlign: "center"
              }}>
                <div style={{
                  color: verdictColor[verdict],
                  fontSize: 27,
                  fontWeight: 800,
                  letterSpacing: 0.3
                }}>
                  {verdict}
                </div>
                <p style={{ color: "#b7c5d6", margin: "12px 0 0", fontSize: 14 }}>
                  {verdictDescription[verdict]}
                </p>
              </div>

              <div style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
                marginTop: 18
              }}>
                <span style={{ color: "#9eafc3", fontSize: 13 }}>
                  {signedInEmail
                    ? "Refresh to check the latest market data."
                    : "Sign in to refresh market data."}
                </span>
                <button
                  className="primary-btn"
                  onClick={refreshMarketFeed}
                  disabled={!signedInEmail || marketFeedLoading}
                >
                  <RefreshCw size={16} />
                  {marketFeedLoading ? "Checking..." : "Refresh signal"}
                </button>
              </div>

              {marketFeedError && (
                <p role="alert" style={{ color: "#ff8585", fontSize: 13 }}>
                  {marketFeedError}
                </p>
              )}

              {marketFeedData && (
                <p role="status" style={{ color: "#9eafc3", fontSize: 12 }}>
                  Market feed refreshed. The signal is based only on verified
                  complete-cycle data.
                </p>
              )}
            </section>

            {signedInEmail && (
              <section style={{
                background: "#111c2c",
                border: "1px solid #263a53",
                borderRadius: 14,
                padding: 20,
                margin: "18px 0"
              }}>
                <span className="eyebrow blue">YOUR ACTIVITY</span>
                <h3 style={{ margin: "7px 0" }}>Arbitrage queue status</h3>
                <button
                  className="primary-btn"
                  onClick={checkQueueStatus}
                  disabled={queueLoading}
                >
                  <RefreshCw size={16} />
                  {queueLoading ? "Checking..." : "Check my queue"}
                </button>
                {queueError && <p role="alert" style={{ color: "#ff8585" }}>{queueError}</p>}
                {queueStatus && (
                  <p role="status" style={{ color: "#c9d8e8" }}>
                    Request status: {queueStatus}
                  </p>
                )}
                <p style={{ color: "#8295aa", fontSize: 12 }}>
                  Queue requests are monitored in development mode. This does not execute trades.
                </p>
              </section>
            )}

            <div className="stats-grid">
              <Stat label="Markets monitored" value="2" sub="Solana and Robinhood Chain" />
              <Stat label="Net profit target" value="10–20%" sub="After configured fees" />
              <Stat label="Solana fee assumption" value="2%" sub="Applied internally" />
              <Stat label="Robinhood fee assumption" value="4%" sub="Applied internally" />
            </div>

            <div className="notice">
              <ShieldCheck size={20} />
              <div>
                <b>Trading protection is active</b>
                <p>
                  Live orders, automated execution and wallet trading permissions
                  remain disabled. A complete cycle requires verified routes
                  and settlement on both chains.
                </p>
              </div>
            </div>
          </>
        )}

        {active === "Markets" && (
          <>
            <div className="page-intro">
              <h2>Market monitor</h2>
              <p>Both markets must be verified before a complete-cycle signal can appear.</p>
            </div>

            <section style={{
              background: "#111c2c",
              border: "1px solid #263a53",
              borderRadius: 14,
              padding: 20,
              margin: "20px 0"
            }}>
              <span className="eyebrow blue">MARKET DATA</span>
              <h3>Complete-cycle verification</h3>
              <div style={{
                background: "#091321",
                borderRadius: 9,
                padding: 18,
                margin: "14px 0"
              }}>
                <b style={{ color: verdictColor[verdict] }}>{verdict}</b>
                <p style={{ color: "#b7c5d6", fontSize: 13 }}>
                  {verdictDescription[verdict]}
                </p>
              </div>
              <button
                className="primary-btn"
                onClick={refreshMarketFeed}
                disabled={!signedInEmail || marketFeedLoading}
              >
                <RefreshCw size={16} />
                {marketFeedLoading ? "Refreshing..." : "Refresh market data"}
              </button>
              {!signedInEmail && (
                <p style={{ color: "#e5bd70", fontSize: 13 }}>
                  Sign in on the Overview page first.
                </p>
              )}
              {marketFeedError && (
                <p role="alert" style={{ color: "#ff8585" }}>{marketFeedError}</p>
              )}
            </section>

            <div className="market-grid">
              <MarketCard
                name="Solana"
                pair="NBD / USDC"
                status="Quotes verified · liquidity pending"
              />
              <MarketCard
                name="Robinhood Chain"
                pair="NBD / USDG"
                status="Not verified"
              />
            </div>
          </>
        )}

        {active === "Trade" && (
          <>
            <div className="page-intro">
              <h2>Arbitrage signal</h2>
              <p>Only a verified complete-cycle result can qualify for the target.</p>
            </div>
            <section style={{
              background: "#111c2c",
              border: "1px solid #263a53",
              borderRadius: 14,
              padding: 22,
              marginTop: 20
            }}>
              <div style={{
                background: "#091321",
                border: `1px solid ${verdictColor[verdict]}`,
                borderRadius: 12,
                padding: 28,
                textAlign: "center"
              }}>
                <h2 style={{ color: verdictColor[verdict] }}>{verdict}</h2>
                <p style={{ color: "#b7c5d6" }}>{verdictDescription[verdict]}</p>
              </div>
              <button
                className="primary-btn"
                onClick={refreshMarketFeed}
                disabled={!signedInEmail || marketFeedLoading}
                style={{ marginTop: 18 }}
              >
                <RefreshCw size={16} />
                {marketFeedLoading ? "Checking..." : "Refresh signal"}
              </button>
              {marketFeedError && <p role="alert">{marketFeedError}</p>}
              <p style={{ color: "#8295aa", fontSize: 12, marginTop: 14 }}>
                Live trading is unavailable. No orders are placed.
              </p>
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
                <p>
                  Bot execution, wallet permissions and live order routing
                  are not connected. This safety setting remains off.
                </p>
                <span className="pill warning">OFF · Default safety setting</span>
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
        Complete-cycle verification required.
      </div>
      <div className="market-foot">
        <span>Market status</span>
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
