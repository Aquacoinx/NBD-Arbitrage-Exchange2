
"use client";

import { useEffect, useState } from "react";

const SESSION_KEY = "nbd_exchange_session";

export default function WalletsPage() {
  const [token, setToken] = useState("");
  const [solana, setSolana] = useState("");
  const [robinhood, setRobinhood] = useState("");
  const [wallets, setWallets] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    try {
      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;
      if (session?.access_token) setToken(session.access_token);
    } catch {}
  }, []);

  async function loadWallets(currentToken = token) {
    if (!currentToken) return;
    setLoading(true);
    setError("");

    try {
      const response = await fetch("/api/wallets", {
        headers: { Authorization: `Bearer ${currentToken}` },
        cache: "no-store"
      });
      const data = await response.json();

      if (!response.ok) throw new Error(data.error || "Unable to load wallets.");

      setWallets(data.wallets || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to load wallets.");
    } finally {
      setLoading(false);
    }
  }

  async function register(chain: "solana" | "robinhood") {
    setLoading(true);
    setError("");
    setMessage("");

    try {
      const walletAddress = chain === "solana" ? solana.trim() : robinhood.trim();

      const response = await fetch("/api/wallets", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ chain, walletAddress })
      });

      const data = await response.json();

      if (!response.ok) throw new Error(data.error || "Registration failed.");

      setMessage(`${chain === "solana" ? "Solana" : "Robinhood Chain"} wallet registered.`);
      if (chain === "solana") setSolana("");
      else setRobinhood("");

      await loadWallets();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Registration failed.");
    } finally {
      setLoading(false);
    }
  }

  const input: React.CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    padding: 14,
    marginTop: 8,
    borderRadius: 8,
    border: "1px solid #354b64",
    background: "#0b1421",
    color: "white",
    fontSize: 15
  };

  const button: React.CSSProperties = {
    padding: "13px 16px",
    marginTop: 12,
    border: 0,
    borderRadius: 8,
    background: "#2785e8",
    color: "white",
    fontWeight: 700,
    cursor: "pointer"
  };

  return (
    <main style={{
      minHeight: "100vh",
      background: "#091321",
      color: "white",
      padding: 20,
      fontFamily: "Arial, sans-serif"
    }}>
      <div style={{ maxWidth: 650, margin: "30px auto" }}>
        <a href="/" style={{ color: "#70b6ff" }}>← Back to NBD Exchange</a>

        <h1 style={{ marginTop: 25 }}>Wallet Registration</h1>
        <p style={{ color: "#9eafc3", lineHeight: 1.6 }}>
          Register your Solana and Robinhood Chain public wallet addresses
          before submitting an arbitrage request.
        </p>

        {!token ? (
          <section style={{ background: "#111c2c", padding: 20, borderRadius: 12, marginTop: 22 }}>
            <h3>Sign in required</h3>
            <p style={{ color: "#9eafc3" }}>
              Sign in on the NBD Exchange homepage first, then return here.
            </p>
            <a href="/#account" style={{ color: "#70b6ff" }}>Go to sign in</a>
          </section>
        ) : (
          <section style={{ background: "#111c2c", padding: 20, borderRadius: 12, marginTop: 22 }}>
            <h3>Solana wallet</h3>
            <input
              style={input}
              value={solana}
              onChange={e => setSolana(e.target.value)}
              placeholder="Paste Solana public address"
            />
            <button style={button} disabled={loading || !solana.trim()} onClick={() => register("solana")}>
              Register Solana wallet
            </button>

            <h3 style={{ marginTop: 30 }}>Robinhood Chain wallet</h3>
            <input
              style={input}
              value={robinhood}
              onChange={e => setRobinhood(e.target.value)}
              placeholder="0x..."
            />
            <button style={button} disabled={loading || !robinhood.trim()} onClick={() => register("robinhood")}>
              Register Robinhood wallet
            </button>

            {loading && <p style={{ color: "#9eafc3" }}>Please wait...</p>}
            {error && <p role="alert" style={{ color: "#ff8585" }}>{error}</p>}
            {message && <p role="status" style={{ color: "#36c98f" }}>{message}</p>}

            <hr style={{ borderColor: "#354b64", margin: "28px 0" }} />
            <h3>Your registered wallets</h3>

            <button style={button} onClick={() => loadWallets()} disabled={loading}>
              Refresh wallet list
            </button>

            {wallets.length === 0 && !loading && (
              <p style={{ color: "#9eafc3" }}>No wallets registered yet.</p>
            )}

            {wallets.map(wallet => (
              <div key={wallet.id} style={{
                background: "#091321",
                padding: 14,
                borderRadius: 8,
                marginTop: 12,
                overflowWrap: "anywhere"
              }}>
                <b>{wallet.chain === "solana" ? "Solana" : "Robinhood Chain"}</b>
                <p style={{ color: "#c5d2e1" }}>{wallet.wallet_address}</p>
              </div>
            ))}
          </section>
        )}

        <p style={{ color: "#8295aa", fontSize: 12, lineHeight: 1.6, marginTop: 20 }}>
          Register only wallets you control. Never enter a seed phrase or private key.
          Address registration does not yet prove wallet ownership. Live trading remains disabled.
        </p>
      </div>
    </main>
  );
}
