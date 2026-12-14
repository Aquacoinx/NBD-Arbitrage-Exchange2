
import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "NBD Arbitrage Exchange",
  description:
    "Cross-chain arbitrage opportunities for NBD on Solana and Robinhood Chain.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
