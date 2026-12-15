 
"use client";

import { useEffect, useMemo, useState, type FormEvent, type CSSProperties } from "react";
import {
  Activity,
  ArrowLeftRight,
  ArrowDownUp,
  ShieldCheck,
  TrendingUp,
  RefreshCw,
  LockKeyhole,
  Menu,
  X,
  LogIn,
  LogOut,
  UserPlus
} from "lucide-react";

const markets = [
  {
    name: "Solana",
    pair: "NBD / USDC",
    network: "Solana",
    note: "Liquidity and Jupiter swap route require verification."
  },
  {
    name: "Robinhood Chain",
    pair: "NBD / USDG",
    network: "Chain ID 4663",
    note: "Liquidity and EVM swap route require verification."
  }
];

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SESSION_KEY = "nbd_exchange_session";

const inputStyle: CSSProperties = {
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

const labelStyle: CSSProperties = {
  display: "block",
  color: "#c5d2e1",
  fontSize: 13,
  marginBottom: 7
};

export default function Home() {
  const [active, setActive] = useState("Overview");
  const [amount, setAmount] = useState("100");
  const [buyPrice, setBuyPrice] = useState("0.010");
  const [sellPrice, setSellPrice] = useState("0.011");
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
  const [queueData, setQueueData] = useState<unknown>(null);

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

  const estimate = useMemo(() => {
    const a = Number(amount);
    const b = Number(buyPrice);
    const s = Number(sellPrice);

    if (!a || !b || !s || a <= 0 || b <= 0 || s <= 0) {
      return null;
    }

    const gross = ((s - b) / b) * 100;

    return {
      gross,
      net: gross - 0.5,
      value: a * ((s - b) / b) - a * 0.005
    };
  }, [amount, buyPrice, sellPrice]);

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
      setAuthError("Account access is not configured. Check the Supabase environment variables in Vercel.");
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
          "Account request failed. Please try again."
        );
      }

      if (mode === "signup" && !data.access_token) {
        setPassword("");
        setConfirmPassword("");
        setMode("signin");
        setAuthMessage("Account created. Check your email and click the verification link before signing in.");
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

      setAuthMessage(
        mode === "signup"
          ? "Account created and signed in."
          : "You're signed in successfully."
      );
    } catch (error) {
      setAuthError(
        error instanceof Error
          ? error.message
          : "Unable to complete account access."
      );
    } finally {
      setAuthLoading(false);
    }
  }

  async function checkQueueStatus() {
    setQueueLoading(true);
    setQueueError("");
    setQueueData(null);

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

      setQueueData(data.queue ?? data);
    } catch (error) {
      setQueueError(
        error instanceof Error
          ? error.message
          : "Queue status request failed."
      );
    } finally {
      setQueueLoading(false);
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
        throw new Error(
          data.error ||
          data.message ||
          `Market feed request failed (${response.status}).`
        );
      }

      setMarketFeedData(data);
    } catch (error) {
      setMarketFeedError(
        error instanceof Error
          ? error.message
          : "Unable to retrieve market data."
      );
    } finally {
      setMarketFeedLoading(false);
    }
  }

  function signOut() {
    localStorage.removeItem(SESSION_KEY);
    setSignedInEmail("");
    setPassword("");
    setConfirmPassword("");
    setQueueData(null);
    setQueueError("");
    setMarketFeedData(null);
    setMarketFeedError("");
    setAuthError("");
    setAuthMessage("You have signed out.");
  }

  const feedResult = marketFeedData?.result ?? marketFeedData;

  const solanaQuotesPassed =
    feedResult?.pool_identity_verified === true &&
    feedResult?.market_registry_matches === true &&
    (
      feedResult?.jupiter?.two_way_quote_verified === true ||
      feedResult?.two_way_quote_verified === true
    ) &&
    Number(
      feedResult?.successful_two_way_test_sizes ??
      feedResult?.jupiter?.successful_two_way_test_sizes ??
      0
    ) > 0;

  const solanaVerificationNote = solanaQuotesPassed
    ? "Jupiter buy and sell quotes passed at tested sizes. Independent liquidity measurement is still pending."
    : "Pool identity, market registry and two-way quote checks are awaiting a successful verification run.";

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

          <button
            className="close-menu"
            onClick={() => setMenuOpen(false)}
          >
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
          <button
            className="menu-btn"
            onClick={() => setMenuOpen(true)}
          >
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

        {active === "Overview" && <>
          <section className="welcome">
            <div>
              <span className="eyebrow blue">CROSS-CHAIN MARKETPLACE</span>
              <h2>
                Find the spread.<br />
                <em>Check the risk.</em>
              </h2>
              <p>
                Monitor potential price differences between NBD markets
                on Solana and Robinhood Chain.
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
                <div style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  marginBottom: 12
                }}>
                  <ShieldCheck color="#36c98f" size={23} />
                  <h3 style={{ margin: 0 }}>You're signed in</h3>
                </div>

                <p style={{ color: "#b7c5d6", margin: "8px 0" }}>
                  {signedInEmail}
                </p>

                <p style={{ color: "#8fa2b9", fontSize: 13 }}>
                  Your email session is active on this device.
                </p>

                <button className="primary-btn" onClick={signOut}>
                  <LogOut size={16} /> Sign out
                </button>
              </div>
            ) : (
              <div style={{ maxWidth: 440, width: "100%" }}>
                <span className="eyebrow blue">ACCOUNT ACCESS</span>

                <h3 style={{ fontSize: 22, margin: "8px 0" }}>
                  {mode === "signin"
                    ? "Sign in to NBD Exchange"
                    : "Create your NBD account"}
                </h3>

                <p style={{
                  color: "#9eafc3",
                  fontSize: 14,
                  marginBottom: 18
                }}>
                  {mode === "signin"
                    ? "Welcome back. Sign in with your registered email and password."
                    : "Register with your email. We'll send a verification link before your first sign-in."}
                </p>

                <div style={{
                  display: "flex",
                  gap: 8,
                  marginBottom: 18,
                  width: "100%"
                }}>
                  <button
                    type="button"
                    onClick={() => changeMode("signin")}
                    className={mode === "signin" ? "primary-btn" : "wallet-btn"}
                    style={{
                      display: "flex",
                      flex: 1,
                      minWidth: 0,
                      justifyContent: "center",
                      alignItems: "center",
                      gap: 8,
                      margin: 0,
                      padding: "13px 8px",
                      cursor: "pointer"
                    }}
                  >
                    <LogIn size={16} /> Sign in
                  </button>

                  <button
                    type="button"
                    onClick={() => changeMode("signup")}
                    className={mode === "signup" ? "primary-btn" : "wallet-btn"}
                    style={{
                      display: "flex",
                      flex: 1,
                      minWidth: 0,
                      justifyContent: "center",
                      alignItems: "center",
                      gap: 8,
                      margin: 0,
                      padding: "13px 8px",
                      cursor: "pointer"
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

                  <label style={{ ...labelStyle, marginTop: 14 }}>
                    Password
                  </label>

                  <input
                    type="password"
                    required
                    minLength={8}
                    autoComplete={mode === "signup" ? "new-password" : "current-password"}
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder={
                      mode === "signup"
                        ? "Create a password (8+ characters)"
                        : "Enter your password"
                    }
                    style={inputStyle}
                  />

                  {mode === "signup" && <>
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
                  </>}

                  {authError && (
                    <p role="alert" style={{
                      color: "#ff7777",
                      fontSize: 13,
                      marginTop: 12
                    }}>
                      {authError}
                    </p>
                  )}

                  {authMessage && (
                    <p role="status" style={{
                      color: "#36c98f",
                      fontSize: 13,
                      marginTop: 12
                    }}>
                      {authMessage}
                    </p>
                  )}

                  <button
                    className="primary-btn"
                    type="submit"
                    disabled={authLoading}
                    style={{
                      marginTop: 18,
                      width: "100%",
                      justifyContent: "center",
                      opacity: authLoading ? 0.7 : 1
                    }}
                  >
                    {mode === "signup"
                      ? <UserPlus size={16} />
                      : <LogIn size={16} />}

                    {authLoading
                      ? "Please wait..."
                      : mode === "signup"
                        ? "Create account"
                        : "Sign in"}
                  </button>
                </form>

                <p style={{
                  color: "#8295aa",
                  fontSize: 12,
                  marginTop: 14
                }}>
                  Live trading is currently disabled.
                </p>
              </div>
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
              <div style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap"
              }}>
                <div>
                  <span className="eyebrow blue">YOUR ACTIVITY</span>
                  <h3 style={{ margin: "7px 0" }}>
                    Arbitrage queue status
                  </h3>
                  <p style={{
                    color: "#9eafc3",
                    fontSize: 13,
                    margin: 0
                  }}>
                    Check your submitted trade requests and their current status.
                  </p>
                </div>

                <button
                  className="primary-btn"
                  onClick={checkQueueStatus}
                  disabled={queueLoading}
                >
                  <RefreshCw size={16} />
                  {queueLoading ? "Checking..." : "Check my queue"}
                </button>
              </div>

              {queueError && (
                <p role="alert" style={{
                  color: "#ff8585",
                  marginTop: 14,
                  fontSize: 13
                }}>
                  {queueError}
                </p>
              )}

              {queueData !== null && (() => {
                const queue = queueData as any;
                const hasRequest = queue && typeof queue === "object" &&
                  (Array.isArray(queue)
                    ? queue.length > 0
                    : Object.keys(queue).length > 0);

                return hasRequest ? (
                  <pre style={{
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    background: "#091321",
                    borderRadius: 9,
                    padding: 14,
                    color: "#c9d8e8",
                    fontSize: 12,
                    marginTop: 14
                  }}>
                    {JSON.stringify(queue, null, 2)}
                  </pre>
                ) : (
                  <div role="status" style={{
                    background: "#091321",
                    border: "1px solid #263a53",
                    borderRadius: 9,
                    padding: 16,
                    marginTop: 14,
                    color: "#c9d8e8"
                  }}>
                    <b style={{ display: "block", marginBottom: 6 }}>
                      No queue requests yet
                    </b>
                    <span style={{ color: "#9eafc3", fontSize: 13 }}>
                      You have not submitted an arbitrage request. Both supported wallets must be registered before you can join the development queue.
                    </span>
                  </div>
                );
              })()}

              <p style={{
                color: "#8295aa",
                fontSize: 12,
                marginTop: 12
              }}>
                Queue requests are monitored in development mode.
                This does not execute trades.
              </p>
            </section>
          )}

          <div className="stats-grid">
            <Stat label="Markets monitored" value="2" sub="Both awaiting verification" />
            <Stat label="Platform fee" value="0.25%" sub="Per executed trade" />
            <Stat label="Target net spread" value="1.5%" sub="Minimum pre-trade target" />
            <Stat label="Automated trading" value="OFF" sub="Disabled by default" />
          </div>

          <div className="section-head">
            <div>
              <span className="eyebrow">MARKET STATUS</span>
              <h3>Supported markets</h3>
            </div>

            <button className="text-btn" onClick={() => setActive("Markets")}>
              View markets →
            </button>
          </div>

          <div className="market-grid">
            {markets.map(m => (
              <MarketCard
                key={m.name}
                market={m}
                verificationLabel={
                  m.name === "Solana" && solanaQuotesPassed
                    ? "Quotes verified · liquidity pending"
                    : "Not verified"
                }
                note={m.name === "Solana" ? solanaVerificationNote : m.note}
              />
            ))}
          </div>

          <div className="notice">
            <ShieldCheck size={20} />
            <div>
              <b>Trading protection is active</b>
              <p>
                No live orders can be submitted. Markets must pass liquidity,
                route, pricing and settlement checks before trading is enabled.
              </p>
            </div>
          </div>
        </>}

        {active === "Markets" && <>
          <div className="page-intro">
            <h2>Market monitor</h2>
            <p>
              Markets remain disabled until live liquidity and executable
              swap routes are confirmed.
            </p>
          </div>

          <section style={{
            background: "#111c2c",
            border: "1px solid #263a53",
            borderRadius: 14,
            padding: 20,
            margin: "20px 0"
          }}>
            <div style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap"
            }}>
              <div>
                <span className="eyebrow blue">LIVE DATA COLLECTION</span>
                <h3 style={{ margin: "7px 0" }}>Market feed</h3>
                <p style={{
                  color: "#9eafc3",
                  fontSize: 13,
                  margin: 0
                }}>
                  Retrieve available public market prices and liquidity data.
                </p>
              </div>

              <button
                className="primary-btn"
                onClick={refreshMarketFeed}
                disabled={marketFeedLoading}
              >
                <RefreshCw size={16} />
                {marketFeedLoading ? "Refreshing..." : "Refresh market data"}
              </button>
            </div>

            {!signedInEmail && (
              <p style={{
                color: "#e5bd70",
                fontSize: 13,
                marginTop: 14
              }}>
                Sign in on the Overview page before refreshing market data.
              </p>
            )}

            {marketFeedError && (
              <p role="alert" style={{
                color: "#ff8585",
                fontSize: 13,
                marginTop: 16
              }}>
                {marketFeedError}
              </p>
            )}

            {marketFeedData && (
              <div style={{ marginTop: 18 }}>
                <div style={{
                  background: "#091321",
                  borderRadius: 9,
                  padding: 14,
                  marginBottom: 12
                }}>
                  <b style={{ color: "#36c98f" }}>
                    Feed request completed
                  </b>

                  <p style={{
                    color: "#c9d8e8",
                    fontSize: 13,
                    margin: "8px 0 0"
                  }}>
                    Snapshots saved: {
                      marketFeedData.snapshots_saved ?? "Not reported"
                    }
                  </p>
                </div>

                <pre style={{
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  background: "#091321",
                  borderRadius: 9,
                  padding: 14,
                  color: "#c9d8e8",
                  fontSize: 12,
                  maxHeight: 350,
                  overflowY: "auto"
                }}>
                  {JSON.stringify(marketFeedData, null, 2)}
                </pre>
              </div>
            )}

            <p style={{
              color: "#8295aa",
              fontSize: 12,
              marginTop: 14
            }}>
              Market data collection only. This does not enable or execute trades.
            </p>
          </section>

          <div className="market-grid">
            {markets.map(m => (
              <MarketCard
                key={m.name}
                market={m}
                verificationLabel={
                  m.name === "Solana" && solanaQuotesPassed
                    ? "Quotes verified · liquidity pending"
                    : "Not verified"
                }
                note={m.name === "Solana" ? solanaVerificationNote : m.note}
              />
            ))}
          </div>
        </>}

        {active === "Trade" && <>
          <div className="page-intro">
            <h2>Profit estimator</h2>
            <p>
              Estimate a hypothetical spread. This does not fetch live prices
              or place orders.
            </p>
          </div>

          <div className="calculator">
            <div className="calc-title">
              <TrendingUp size={20} />
              <b>Manual trade calculator</b>
              <span className="pill warning">Simulation only</span>
            </div>

            <div className="fields">
              <label>
                Trade size (USD)
                <input
                  value={amount}
                  onChange={e => setAmount(e.target.value)}
                  inputMode="decimal"
                />
              </label>

              <label>
                Buy price
                <input
                  value={buyPrice}
                  onChange={e => setBuyPrice(e.target.value)}
                  inputMode="decimal"
                />
              </label>

              <label>
                Sell price
                <input
                  value={sellPrice}
                  onChange={e => setSellPrice(e.target.value)}
                  inputMode="decimal"
                />
              </label>
            </div>

            <div className="estimate">
              <div>
                <span>Estimated gross spread</span>
                <b>{estimate ? estimate.gross.toFixed(2) + "%" : "—"}</b>
              </div>

              <div>
                <span>Estimated net spread*</span>
                <b>{estimate ? estimate.net.toFixed(2) + "%" : "—"}</b>
              </div>

              <div>
                <span>Estimated net amount*</span>
                <b>{estimate ? "$" + estimate.value.toFixed(2) : "—"}</b>
              </div>
            </div>

            <p className="fine-print">
              *Assumes 0.25% fee on each side. Excludes network fees,
              slippage, price impact and failed transactions. Actual profit
              may be lower or negative.
            </p>

            <button className="primary-btn" disabled>
              <LockKeyhole size={16} /> Live trading unavailable
            </button>
          </div>
        </>}

        {active === "Automation" && <>
          <div className="page-intro">
            <h2>Automation controls</h2>
            <p>
              Automated execution is not available until integrations
              and safeguards are tested.
            </p>
          </div>

          <div className="automation-card">
            <div className="automation-icon">
              <LockKeyhole size={26} />
            </div>

            <div>
              <h3>Automated trading is disabled</h3>
              <p>
                Bot execution, wallet permissions and live order routing
                are not connected. This control will remain off until
                risk limits and settlement recovery are implemented
                and verified.
              </p>

              <span className="pill warning">
                OFF · Default safety setting
              </span>
            </div>
          </div>
        </>}

        <footer>
          © 2026 NBD Arbitrage Exchange
          <span>Trading involves risk. Returns are not guaranteed.</span>
        </footer>
      </section>
    </main>
  );
}

function Stat({
  label,
  value,
  sub
}: {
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

function MarketCard({
  market,
  verificationLabel,
  note
}: {
  market: typeof markets[number];
  verificationLabel: string;
  note: string;
}) {
  return (
    <article className="market-card">
      <div className="market-top">
        <div className="coin-icon">
          {market.name === "Solana" ? "S" : "R"}
        </div>

        <span className="pill warning">{verificationLabel}</span>
      </div>

      <h3>{market.pair}</h3>
      <p>{market.name} · {market.network}</p>

      <div className="market-note">
        <LockKeyhole size={15} />
        {note}
      </div>

      <div className="market-foot">
        <span>Market status</span>
        <b>Disabled</b>
      </div>
    </article>
  );
}
