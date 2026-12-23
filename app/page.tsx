 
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
  UserPlus,
  AlertTriangle
} from "lucide-react";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SESSION_KEY = "nbd_exchange_session";

const MINIMUM_NET_TARGET = 2;
const MAXIMUM_NET_TARGET = 5;

type Verdict =
  | "WAITING"
  | "BELOW TARGET"
  | "2–5% NET PROFIT"
  | "ABOVE TARGET";

type MarketDataState = {
  solana: any;
  robinhood: any;
  checkedAt: string;
};

function unwrap(data: any) {
  return data?.result ?? data?.data ?? data;
}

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
  const [marketData, setMarketData] =
    useState<MarketDataState | null>(null);

  useEffect(() => {
    let active = true;

    async function restoreSession() {
      try {
        const saved = localStorage.getItem(SESSION_KEY);
        const session = saved ? JSON.parse(saved) : null;

        if (!session?.access_token || !SUPABASE_URL || !SUPABASE_KEY) {
          localStorage.removeItem(SESSION_KEY);
          if (active) setSignedIn(false);
          return;
        }

        // Match the Edge Function contract: validate the bearer token
        // through Supabase Auth before treating the browser as signed in.
        const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
          method: "GET",
          headers: {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${session.access_token}`
          },
          cache: "no-store"
        });

        if (!response.ok) {
          localStorage.removeItem(SESSION_KEY);
          if (active) setSignedIn(false);
          return;
        }

        const user = await response.json();
        if (!user?.id) {
          localStorage.removeItem(SESSION_KEY);
          if (active) setSignedIn(false);
          return;
        }

        if (active) setSignedIn(true);
      } catch {
        localStorage.removeItem(SESSION_KEY);
        if (active) setSignedIn(false);
      }
    }

    void restoreSession();
    return () => {
      active = false;
    };
  }, []);

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError("");
    setAuthMessage("");

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      setAuthError("Account access is unavailable. Check Supabase configuration.");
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
      const endpoint =
        mode === "signup"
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
        setAuthMessage("Account created. Check your email to verify it.");
        return;
      }

      if (!data.access_token) {
        throw new Error("Verify your email, then sign in.");
      }

      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          token_type: data.token_type,
          expires_at: data.expires_at,
          user_id: data.user?.id,
          email: data.user?.email || email.trim()
        })
      );

      setSignedIn(true);
      setPassword("");
      setConfirmPassword("");
      setAuthMessage("Account connected successfully.");
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : "Sign-in failed."
      );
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
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      setMarketError("Supabase configuration is missing.");
      return;
    }

    setMarketLoading(true);
    setMarketError("");

    try {
      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;

      if (!session?.access_token) {
        throw new Error("Please sign in first.");
      }

      // Both independent markets are checked.
      // Neither market is treated as the other token.
      const [solanaResponse, robinhoodResponse] = await Promise.all([
        fetch(
          `${SUPABASE_URL}/functions/v1/nbd-arbitrage-market-feed`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              apikey: SUPABASE_KEY,
              Authorization: `Bearer ${session.access_token}`
            },
            body: JSON.stringify({}),
            cache: "no-store"
          }
        ),

        fetch(
          `${SUPABASE_URL}/functions/v1/robinhood-pons-token-check`,
          {
            method: "GET",
            headers: {
              apikey: SUPABASE_KEY
            },
            cache: "no-store"
          }
        )
      ]);

      const [solanaData, robinhoodData] = await Promise.all([
        solanaResponse.json(),
        robinhoodResponse.json()
      ]);

      if (!solanaResponse.ok) {
        throw new Error(
          solanaData.error ||
          solanaData.message ||
          "Solana market feed failed."
        );
      }

      if (!robinhoodResponse.ok || robinhoodData.ok !== true) {
        throw new Error(
          robinhoodData.error ||
          "Robinhood market diagnostic failed."
        );
      }

      setMarketData({
        solana: unwrap(solanaData),
        robinhood: unwrap(robinhoodData),
        checkedAt: new Date().toISOString()
      });
    } catch (error) {
      setMarketError(
        error instanceof Error
          ? error.message
          : "Unable to refresh market data."
      );
    } finally {
      setMarketLoading(false);
    }
  }

  const solana = marketData?.solana ?? null;
  const robinhood = marketData?.robinhood ?? null;

  const robinhoodMonitor =
    robinhood?.robinhood_route_monitor ?? null;

  const robinhoodQuotes =
    robinhood?.robinhood_curve_quotes ?? null;

  const robinhoodMetrics =
    robinhood?.curve_metrics ?? null;

  const solanaFeedReceived =
    solana?.ok === true;

  const robinhoodFeedReceived =
    robinhood?.ok === true;

  const solanaRouteVerified =
    solana?.solana_route_verified === true;

  const robinhoodRouteVerified =
    robinhood?.robinhood_route_verified === true ||
    robinhoodMonitor?.executable_route_verified === true;

  const settlementVerified =
    solana?.settlement_verified === true;

  // A feed response is not proof of an executable trade.
  // Require an explicit server-verified complete cycle.
  const completeCycleVerified =
    solana?.complete_six_leg_cycle_verified === true &&
    solana?.six_leg_settlement_verified === true &&
    solanaRouteVerified &&
    robinhoodRouteVerified &&
    settlementVerified &&
    typeof solana.complete_six_leg_net_return_pct === "number" &&
    Number.isFinite(solana.complete_six_leg_net_return_pct);

  const netReturn = completeCycleVerified
    ? solana.complete_six_leg_net_return_pct
    : null;

  const verdict: Verdict = !completeCycleVerified
    ? "WAITING"
    : netReturn! < MINIMUM_NET_TARGET
      ? "BELOW TARGET"
      : netReturn! <= MAXIMUM_NET_TARGET
        ? "2–5% NET PROFIT"
        : "ABOVE TARGET";

  const verdictColor: Record<Verdict, string> = {
    WAITING: "#e5bd70",
    "BELOW TARGET": "#ff8585",
    "2–5% NET PROFIT": "#36c98f",
    "ABOVE TARGET": "#e5bd70"
  };

  const verdictDescription: Record<Verdict, string> = {
    WAITING:
      "No verified complete arbitrage cycle is available. Do not trade on an estimated spread.",
    "BELOW TARGET":
      "The verified complete-cycle return is below the minimum target.",
    "2–5% NET PROFIT":
      "The verified complete-cycle return meets the target.",
    "ABOVE TARGET":
      "The opportunity exceeds the target and requires manual review."
  };

  const robinhoodLiquidityBlocked =
    robinhoodQuotes?.status ===
    "not_executable_real_usdg_reserve_too_low";

  const robinhoodStatus =
    !robinhoodFeedReceived
      ? "NOT CHECKED"
      : robinhoodLiquidityBlocked
        ? "LIQUIDITY BLOCKED"
        : robinhoodMonitor?.executable_route_verified
          ? "ROUTE VERIFIED"
          : robinhoodMonitor?.status || "WAITING";

  const robinhoodReason =
    robinhoodQuotes?.reason ||
    robinhoodMonitor?.reason ||
    "Waiting for verified real liquidity and an executable two-way route.";

  const solanaStatus =
    !solanaFeedReceived
      ? "NOT CHECKED"
      : solanaRouteVerified
        ? "ROUTE VERIFIED"
        : "FEED RECEIVED";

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
            aria-label="Close menu"
          >
            <X size={18} />
          </button>
        </div>

        <div className="nav-label">WORKSPACE</div>

        {nav.map(item => (
          <button
            key={item}
            className={
              active === item
                ? "nav-item selected"
                : "nav-item"
            }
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
          <button
            className="menu-btn"
            onClick={() => setMenuOpen(true)}
            aria-label="Open menu"
          >
            <Menu size={20} />
          </button>

          <div>
            <span className="eyebrow">NBD ECOSYSTEM / EXCHANGE</span>
            <h1>{active}</h1>
          </div>

          <div className="top-right">
            <span className="status-dot" />
            <a className="wallet-btn" href="/sign-in">
              <LogIn size={16} /> Sign in
            </a>
            {signedIn && (
              <button className="wallet-btn" onClick={signOut}>
                <LogOut size={16} /> Sign out
              </button>
            )}
          </div>
        </header>

        {active === "Overview" && (
          <>
            <section className="welcome">
              <div>
                <span className="eyebrow blue">
                  CROSS-CHAIN ARBITRAGE
                </span>
                <h2>
                  Find the spread.<br />
                  <em>Check the risk.</em>
                </h2>
                <p>
                  Monitor the complete six-leg round trip across
                  Solana and Robinhood Chain, with every conversion
                  and settlement independently verified.
                </p>
              </div>
              <div className="welcome-icon">
                <ArrowLeftRight size={52} />
              </div>
            </section>

            <SixLegRoute />
            <section id="account" className="account-card">
              {signedIn ? (
                <div className="account-connected">
                  <ShieldCheck color="#36c98f" size={23} />
                  <b>Account connected</b>
                  <a className="wallet-btn" href="/sign-in" style={{ marginLeft: 12 }}>
                    <LogIn size={16} /> Switch account
                  </a>
                </div>
              ) : (
                <div className="auth-panel">
                  <span className="eyebrow blue">ACCOUNT ACCESS</span>
                  <h3>
                    {mode === "signin"
                      ? "Sign in to NBD Exchange"
                      : "Create your account"}
                  </h3>

                  <div className="auth-tabs">
                    <button
                      className={
                        mode === "signin"
                          ? "primary-btn"
                          : "wallet-btn"
                      }
                      onClick={() => {
                        setMode("signin");
                        setAuthError("");
                        setAuthMessage("");
                      }}
                    >
                      <LogIn size={16} /> Sign in
                    </button>

                    <button
                      className={
                        mode === "signup"
                          ? "primary-btn"
                          : "wallet-btn"
                      }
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

                    <label
                      style={{
                        ...labelStyle,
                        marginTop: 14
                      }}
                    >
                      Password
                    </label>
                    <input
                      type="password"
                      required
                      minLength={8}
                      autoComplete={
                        mode === "signup"
                          ? "new-password"
                          : "current-password"
                      }
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      style={inputStyle}
                    />

                    {mode === "signup" && (
                      <>
                        <label
                          style={{
                            ...labelStyle,
                            marginTop: 14
                          }}
                        >
                          Confirm password
                        </label>
                        <input
                          type="password"
                          required
                          minLength={8}
                          value={confirmPassword}
                          onChange={e =>
                            setConfirmPassword(e.target.value)
                          }
                          placeholder="Confirm your password"
                          style={inputStyle}
                        />
                      </>
                    )}

                    {authError && (
                      <p role="alert" style={{ color: "#ff7777" }}>
                        {authError}
                      </p>
                    )}

                    {authMessage && (
                      <p role="status" style={{ color: "#36c98f" }}>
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
                        justifyContent: "center"
                      }}
                    >
                      {authLoading
                        ? "Please wait..."
                        : mode === "signup"
                          ? "Create account"
                          : "Sign in"}
                    </button>
                  </form>
                </div>
              )}
            </section>

            <section className="content-card">
              <span className="eyebrow blue">
                ARBITRAGE SIGNAL
              </span>
              <h3>Complete-cycle result</h3>

              <div
                className="signal-box"
                style={{ borderColor: verdictColor[verdict] }}
              >
                <div
                  style={{ color: verdictColor[verdict] }}
                  className="signal-value"
                >
                  {verdict}
                </div>
                <p>{verdictDescription[verdict]}</p>
                {completeCycleVerified && (
                  <strong>
                    Verified net return: {netReturn!.toFixed(2)}%
                  </strong>
                )}
              </div>

              <div className="refresh-row">
                <span>
                  {signedIn
                    ? "Check both markets and their diagnostics."
                    : "Sign in to refresh market data."}
                </span>
                <button
                  className="primary-btn"
                  onClick={refreshMarketFeed}
                  disabled={!signedIn || marketLoading}
                >
                  <RefreshCw size={16} />
                  {marketLoading ? "Checking..." : "Refresh markets"}
                </button>
              </div>

              {marketError && (
                <p role="alert" className="error-text">
                  {marketError}
                </p>
              )}

              <MarketDiagnostics
                solanaReceived={solanaFeedReceived}
                solanaStatus={solanaStatus}
                solanaRouteVerified={solanaRouteVerified}
                robinhoodReceived={robinhoodFeedReceived}
                robinhoodStatus={robinhoodStatus}
                robinhoodRouteVerified={robinhoodRouteVerified}
                robinhoodLiquidityBlocked={robinhoodLiquidityBlocked}
                robinhoodReason={robinhoodReason}
                realReserve={
                  robinhoodMetrics?.real_quote_reserve?.formatted
                }
                checkedAt={marketData?.checkedAt}
              />
            </section>

            <h2 className="section-heading">Connected markets</h2>
            <div className="market-grid">
              <MarketCard
                name="Solana"
                pair="NBD / USDC"
                status={solanaStatus}
                verified={solanaRouteVerified}
              />
              <MarketCard
                name="Robinhood Chain"
                pair="NBB / USDG"
                status={robinhoodStatus}
                verified={robinhoodRouteVerified}
              />
            </div>

            <div className="stats-grid">
              <Stat
                label="Markets monitored"
                value="2"
                sub="Two independent tokens and markets"
              />
              <Stat
                label="Net profit target"
                value="2–5%"
                sub="After transaction costs"
              />
            </div>

            <div className="notice">
              <ShieldCheck size={20} />
              <div>
                <b>Trading protection is active</b>
                <p>
                  Live orders, wallet signing and automated execution
                  remain disabled.
                </p>
              </div>
            </div>
          </>
        )}

        {active === "Markets" && (
          <>
            <div className="page-intro">
              <h2>Connected markets</h2>
              <p>
                Compare the separate NBD/USDC and NBB/USDG markets.
              </p>
            </div>

            <div className="market-grid">
              <MarketCard
                name="Solana"
                pair="NBD / USDC"
                status={solanaStatus}
                verified={solanaRouteVerified}
              />
              <MarketCard
                name="Robinhood Chain"
                pair="NBB / USDG"
                status={robinhoodStatus}
                verified={robinhoodRouteVerified}
              />
            </div>

            <section className="content-card">
              <span className="eyebrow blue">MARKET DIAGNOSTICS</span>
              <h3>Independent route verification</h3>

              <button
                className="primary-btn"
                onClick={refreshMarketFeed}
                disabled={!signedIn || marketLoading}
              >
                <RefreshCw size={16} />
                {marketLoading ? "Checking..." : "Refresh both markets"}
              </button>

              {marketError && (
                <p role="alert" className="error-text">
                  {marketError}
                </p>
              )}

              <MarketDiagnostics
                solanaReceived={solanaFeedReceived}
                solanaStatus={solanaStatus}
                solanaRouteVerified={solanaRouteVerified}
                robinhoodReceived={robinhoodFeedReceived}
                robinhoodStatus={robinhoodStatus}
                robinhoodRouteVerified={robinhoodRouteVerified}
                robinhoodLiquidityBlocked={robinhoodLiquidityBlocked}
                robinhoodReason={robinhoodReason}
                realReserve={
                  robinhoodMetrics?.real_quote_reserve?.formatted
                }
                checkedAt={marketData?.checkedAt}
              />
            </section>
          </>
        )}

        {active === "Trade" && (
          <>
            <div className="page-intro">
              <h2>Arbitrage signal</h2>
              <p>
                Review all six conversions and both settlement directions.
                The dashboard reports profit only after the complete round
                trip and every fee are independently verified.
              </p>
            </div>

            <SixLegRoute />
            <section className="content-card">
              <div
                className="signal-box"
                style={{ borderColor: verdictColor[verdict] }}
              >
                <div
                  style={{ color: verdictColor[verdict] }}
                  className="signal-value"
                >
                  {verdict}
                </div>
                <p>{verdictDescription[verdict]}</p>
                {completeCycleVerified && (
                  <strong>
                    Verified net return: {netReturn!.toFixed(2)}%
                  </strong>
                )}
              </div>

              <button
                className="primary-btn"
                onClick={refreshMarketFeed}
                disabled={!signedIn || marketLoading}
              >
                <RefreshCw size={16} />
                {marketLoading ? "Checking..." : "Refresh signal"}
              </button>

              {marketError && (
                <p role="alert" className="error-text">
                  {marketError}
                </p>
              )}

              <p className="muted-text">
                NBD and NBB are separate markets and are never treated
                as equal-value or matched-size assets. Quotes must use
                actual output amounts. Live trading is disabled; no orders
                or transfers are placed.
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
                  Bot execution, wallet permissions, approvals
                  and live order routing remain off.
                </p>
                <span className="pill warning">
                  OFF · Safety setting
                </span>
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


function SixLegRoute() {
  const legs = [
    { number: "01", title: "USDC → NBD", network: "Solana · Jupiter", detail: "Entry swap; actual NBD output required." },
    { number: "02", title: "NBD → NBB", network: "Cross-chain settlement", detail: "Relay or independently validated alternative; provider not pre-approved." },
    { number: "03", title: "NBB → USDG", network: "Robinhood Chain · Pons", detail: "Sell quote and actual USDG receipt required." },
    { number: "04", title: "USDG → NBB", network: "Robinhood Chain · Pons", detail: "Return buy quote and actual NBB receipt required." },
    { number: "05", title: "NBB → NBD", network: "Cross-chain settlement", detail: "Reverse settlement and destination receipt required." },
    { number: "06", title: "NBD → USDC", network: "Solana · Jupiter", detail: "Final swap; actual USDC output closes the round trip." }
  ];

  return (
    <section className="content-card six-leg-card" aria-labelledby="six-leg-heading">
      <span className="eyebrow blue">ROUND-TRIP ROUTE</span>
      <h3 id="six-leg-heading">Six-leg execution map</h3>
      <p className="muted-text">
        Every leg remains unverified until its quote, transaction receipt,
        destination amount and fees are reconciled. No equal-unit assumption
        is made between NBD and NBB.
      </p>
      <div className="six-leg-grid">
        {legs.map((leg) => (
          <article className="six-leg-item" key={leg.number}>
            <div className="six-leg-top">
              <span className="six-leg-number">{leg.number}</span>
              <span className="pill warning">NOT VERIFIED</span>
            </div>
            <b>{leg.title}</b>
            <span className="six-leg-network">{leg.network}</span>
            <p>{leg.detail}</p>
          </article>
        ))}
      </div>
      <p className="muted-text six-leg-foot">
        Execution, signing, approvals, swaps, transfers and payouts are disabled.
      </p>
    </section>
  );
}

function MarketDiagnostics({
  solanaReceived,
  solanaStatus,
  solanaRouteVerified,
  robinhoodReceived,
  robinhoodStatus,
  robinhoodRouteVerified,
  robinhoodLiquidityBlocked,
  robinhoodReason,
  realReserve,
  checkedAt
}: {
  solanaReceived: boolean;
  solanaStatus: string;
  solanaRouteVerified: boolean;
  robinhoodReceived: boolean;
  robinhoodStatus: string;
  robinhoodRouteVerified: boolean;
  robinhoodLiquidityBlocked: boolean;
  robinhoodReason: string;
  realReserve?: string;
  checkedAt?: string;
}) {
  return (
    <div style={{
      marginTop: 22,
      borderTop: "1px solid #26384d",
      paddingTop: 16
    }}>
      <span className="eyebrow blue">
        LIVE MARKET DIAGNOSTICS
      </span>

      <DiagnosticRow
        title="Solana · NBD / USDC"
        status={solanaStatus}
        received={solanaReceived}
        verified={solanaRouteVerified}
        description={
          solanaRouteVerified
            ? "Solana route explicitly verified by the market feed."
            : solanaReceived
              ? "Feed received. Executable route is not yet confirmed."
              : "No successful Solana market check yet."
        }
      />

      <DiagnosticRow
        title="Robinhood · NBB / USDG"
        status={robinhoodStatus}
        received={robinhoodReceived}
        verified={robinhoodRouteVerified}
        description={
          robinhoodLiquidityBlocked
            ? "Real USDG reserve is insufficient. Virtual reserves cannot be used as executable liquidity."
            : robinhoodReason
        }
      />

      {realReserve !== undefined && (
        <p className="muted-text" style={{ marginTop: 8 }}>
          Robinhood real USDG reserve: {realReserve}
        </p>
      )}

      <div
        className="signal-box"
        style={{
          borderColor:
            solanaRouteVerified && robinhoodRouteVerified
              ? "#36c98f"
              : "#e5bd70",
          marginTop: 14
        }}
      >
        <div
          className="signal-value"
          style={{
            color:
              solanaRouteVerified && robinhoodRouteVerified
                ? "#36c98f"
                : "#e5bd70"
          }}
        >
          {solanaRouteVerified && robinhoodRouteVerified
            ? "ROUTES VERIFIED"
            : "WAITING"}
        </div>
        <p>
          {solanaRouteVerified && robinhoodRouteVerified
            ? "Both individual routes report verification. Complete-cycle settlement must still be verified before a profit signal."
            : "No arbitrage signal until both markets have executable routes and verified settlement."}
        </p>
      </div>

      {checkedAt && (
        <small className="muted-text" style={{ display: "block", marginTop: 12 }}>
          Last check: {new Date(checkedAt).toLocaleString()}
        </small>
      )}
    </div>
  );
}

function DiagnosticRow({
  title,
  status,
  received,
  verified,
  description
}: {
  title: string;
  status: string;
  received: boolean;
  verified: boolean;
  description: string;
}) {
  return (
    <div style={{
      display: "flex",
      justifyContent: "space-between",
      alignItems: "flex-start",
      gap: 12,
      padding: "14px 0",
      borderBottom: "1px solid #26384d"
    }}>
      <div style={{ minWidth: 0 }}>
        <b>{title}</b>
        <p className="muted-text" style={{ marginTop: 5 }}>
          {description}
        </p>
      </div>
      <span
        className="pill"
        style={{
          flexShrink: 0,
          color: verified ? "#36c98f" : "#e5bd70",
          borderColor: verified ? "#36c98f" : "#e5bd70"
        }}
      >
        {verified ? "Verified" : received ? status : "Not checked"}
      </span>
    </div>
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
  name,
  pair,
  status,
  verified
}: {
  name: string;
  pair: string;
  status: string;
  verified: boolean;
}) {
  return (
    <article className="market-card">
      <div className="market-top">
        <div className="coin-icon">
          {name === "Solana" ? "S" : "R"}
        </div>
        <span
          className="pill"
          style={{
            color: verified ? "#36c98f" : "#e5bd70",
            borderColor: verified ? "#36c98f" : "#e5bd70"
          }}
        >
          {status}
        </span>
      </div>

      <h3>{pair}</h3>
      <p>{name}</p>

      <div className="market-note">
        {verified
          ? <ShieldCheck size={15} />
          : <AlertTriangle size={15} />}
        {verified
          ? "Route verification reported."
          : "Awaiting executable route verification."}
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
