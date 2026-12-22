"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const SESSION_KEY = "nbd_exchange_session";

export default function SignInPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function handleSignIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      setError("Sign-in is temporarily unavailable because the Supabase public configuration is missing.");
      return;
    }

    setLoading(true);
    try {
      const response = await fetch(
        `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: SUPABASE_KEY,
          },
          body: JSON.stringify({ email: email.trim(), password }),
          cache: "no-store",
        }
      );

      const data = await response.json();
      if (!response.ok) {
        throw new Error(
          data.msg ||
            data.message ||
            data.error_description ||
            data.error ||
            "Sign-in failed. Check your email and password."
        );
      }

      if (!data.access_token || !data.user?.id) {
        throw new Error("Supabase did not return a valid signed-in session. Verify your email and try again.");
      }

      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          token_type: data.token_type,
          expires_at: data.expires_at,
          user_id: data.user.id,
          email: data.user.email || email.trim(),
        })
      );

      window.location.assign("/?signed_in=1#account");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to sign in. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: 20,
        background: "#07111e",
        color: "#f4f7fb",
        fontFamily: "Arial, sans-serif",
      }}
    >
      <section
        style={{
          width: "100%",
          maxWidth: 430,
          boxSizing: "border-box",
          padding: 28,
          border: "1px solid #26384d",
          borderRadius: 16,
          background: "#101d2d",
          boxShadow: "0 18px 55px rgba(0,0,0,.28)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 28 }}>
          <div
            aria-hidden="true"
            style={{
              width: 42,
              height: 42,
              display: "grid",
              placeItems: "center",
              borderRadius: 10,
              background: "#2478d4",
              color: "white",
              fontSize: 23,
              fontWeight: 800,
            }}
          >
            N
          </div>
          <div>
            <strong style={{ display: "block", letterSpacing: 1 }}>NBD</strong>
            <span style={{ color: "#8fa4bb", fontSize: 10, letterSpacing: 1.5 }}>
              ARBITRAGE EXCHANGE
            </span>
          </div>
        </div>

        <p style={{ color: "#68aef5", fontSize: 11, fontWeight: 700, letterSpacing: 1.5 }}>
          ACCOUNT ACCESS
        </p>
        <h1 style={{ margin: "8px 0", fontSize: 27 }}>Sign in</h1>
        <p style={{ margin: "0 0 24px", color: "#a8b8c9", lineHeight: 1.6, fontSize: 14 }}>
          Use your existing NBD Exchange account. You do not need to create another account.
        </p>

        <form onSubmit={handleSignIn}>
          <label htmlFor="email" style={{ display: "block", marginBottom: 7, color: "#c5d2e1", fontSize: 13 }}>
            Email address
          </label>
          <input
            id="email"
            type="email"
            required
            autoComplete="username"
            inputMode="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@example.com"
            style={fieldStyle}
          />

          <label htmlFor="password" style={{ display: "block", margin: "17px 0 7px", color: "#c5d2e1", fontSize: 13 }}>
            Password
          </label>
          <input
            id="password"
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Enter your password"
            style={fieldStyle}
          />

          {error && (
            <p role="alert" style={{ color: "#ff8585", fontSize: 13, lineHeight: 1.5, margin: "14px 0 0" }}>
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={loading}
            style={{
              width: "100%",
              marginTop: 22,
              padding: "13px 16px",
              border: 0,
              borderRadius: 9,
              background: loading ? "#426b91" : "#2478d4",
              color: "white",
              fontSize: 15,
              fontWeight: 700,
              cursor: loading ? "wait" : "pointer",
            }}
          >
            {loading ? "Signing in..." : "Sign in securely"}
          </button>
        </form>

        <p style={{ margin: "22px 0 0", color: "#8fa4bb", fontSize: 12, lineHeight: 1.6 }}>
          Signing in only connects your account. Trading, wallet signing, transfers and payouts remain disabled.
        </p>
        <Link href="/" style={{ display: "inline-block", marginTop: 18, color: "#75b7fa", fontSize: 13, textDecoration: "none" }}>
          ← Back to dashboard
        </Link>
      </section>
    </main>
  );
}

const fieldStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "13px 14px",
  borderRadius: 8,
  border: "1px solid #354b64",
  background: "#0b1421",
  color: "#fff",
  fontSize: 15,
  outline: "none",
};
