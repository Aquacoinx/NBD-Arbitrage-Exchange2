
"use client";

import { useState } from "react";

const SESSION_KEY = "nbd_exchange_session";

export default function TradeRequestPage() {
  const [direction, setDirection] = useState("solana_to_robinhood");
  const [amount, setAmount] = useState("10");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function submitRequest(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setMessage("");
    setError("");

    try {
      const saved = localStorage.getItem(SESSION_KEY);
      const session = saved ? JSON.parse(saved) : null;

      if (!session?.access_token) {
        throw new Error("Please sign in on the exchange homepage first.");
      }

      const value = Number(amount);

      if (!Number.isFinite(value) || value <= 0 || value > 10) {
        throw new Error("Enter an amount above $0 and not more than $10.");
      }

      const response = await fetch("/api/queue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          direction,
          amountUsd: value,
          idempotencyKey:
            "nbd-" + Date.now() + "-" +
            Math.random().toString(36).slice(2, 15)
        })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.error || "Unable to submit your queue request."
        );
      }

      setMessage(
        data.message || "Your request entered the development queue."
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Request failed."
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <main style={{
      minHeight: "100vh",
      background: "#091321",
      color: "#fff",
      padding: "28px 18px",
      fontFamily: "Arial, sans-serif"
    }}>
      <div style={{
        maxWidth: 540,
        margin: "0 auto"
      }}>
        <a href="/" style={{
          color: "#60a5fa",
          textDecoration: "none"
        }}>
          ← Back to NBD Exchange
        </a>

        <p style={{
          color: "#60a5fa",
          fontSize: 12,
          marginTop: 32,
          letterSpacing: 1
        }}>
          NBD ECOSYSTEM / DEVELOPMENT
        </p>

        <h1 style={{ fontSize: 28 }}>
          Submit arbitrage request
        </h1>

        <p style={{
          color: "#9eafc3",
          lineHeight: 1.6
        }}>
          Submit a request for review in the development queue.
          No trade will be executed.
        </p>

        <form onSubmit={submitRequest} style={{
          background: "#111c2c",
          border: "1px solid #263a53",
          borderRadius: 14,
          padding: 20,
          marginTop: 24
        }}>
          <label style={{
            display: "block",
            marginBottom: 9,
            color: "#c5d2e1"
          }}>
            Arbitrage direction
          </label>

          <select
            value={direction}
            onChange={e => setDirection(e.target.value)}
            style={{
              width: "100%",
              padding: 14,
              background: "#0b1421",
              color: "#fff",
              border: "1px solid #354b64",
              borderRadius: 8,
              marginBottom: 22
            }}
          >
            <option value="solana_to_robinhood">
              Solana → Robinhood Chain
            </option>
            <option value="robinhood_to_solana">
              Robinhood Chain → Solana
            </option>
          </select>

          <label style={{
            display: "block",
            marginBottom: 9,
            color: "#c5d2e1"
          }}>
            Request amount (USD)
          </label>

          <input
            type="number"
            min="0.01"
            max="10"
            step="0.01"
            required
            value={amount}
            onChange={e => setAmount(e.target.value)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: 14,
              background: "#0b1421",
              color: "#fff",
              border: "1px solid #354b64",
              borderRadius: 8,
              marginBottom: 20
            }}
          />

          <button
            type="submit"
            disabled={loading}
            style={{
              width: "100%",
              padding: 15,
              border: 0,
              borderRadius: 8,
              background: "#2563eb",
              color: "#fff",
              fontWeight: "bold",
              fontSize: 15,
              opacity: loading ? 0.6 : 1
            }}
          >
            {loading ? "Submitting..." : "Submit development request"}
          </button>

          {message && (
            <p role="status" style={{
              color: "#36c98f",
              marginTop: 18,
              lineHeight: 1.5
            }}>
              {message}
            </p>
          )}

          {error && (
            <p role="alert" style={{
              color: "#ff8585",
              marginTop: 18,
              lineHeight: 1.5
            }}>
              {error}
            </p>
          )}
        </form>

        <p style={{
          color: "#8295aa",
          fontSize: 12,
          lineHeight: 1.6,
          marginTop: 20
        }}>
          Both supported wallets must be registered. Maximum request:
          $10. This is a development queue only, not a live trade.
        </p>
      </div>
    </main>
  );
}
