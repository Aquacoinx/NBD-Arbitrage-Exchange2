# Authenticated isolated candidate validation setup

This setup is required once. Do not paste passwords, API keys, or connection strings into ChatGPT.

## 1. Create fresh finalized wallet evidence

In Supabase Dashboard for project `NBD`:

1. Open **Edge Functions** → `central-wallet-balance-snapshot` → **Test**.
2. Use method `POST`.
3. Add header `x-admin-password` with the existing project admin password.
4. Use body `{}`.
5. Run the request and confirm the response contains `ok: true` and `ledger_initialization`.

The deployed function reads Solana at finalized commitment and Robinhood at its finalized block, writes the observed wallet balances, and calls the restricted ledger bootstrap RPC. It creates no reservations and does not sign, broadcast, swap, transfer, or move funds. If the Robinhood RPC does not support the finalized block tag, the function fails closed and no ledger bootstrap is completed.

## 2. Set a password for the restricted reader

The database role `nbd_candidate_reader` already exists. It has no password configured yet.

In Supabase **SQL Editor**, execute the following after replacing the placeholder with a unique strong password. Keep the password in a password manager; do not send it in chat.

```sql
ALTER ROLE nbd_candidate_reader WITH PASSWORD '<YOUR_UNIQUE_STRONG_PASSWORD>';
```

The role has `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOBYPASSRLS`, no role/database creation rights, and SELECT-only grants on the five evidence tables. Table-specific SELECT RLS policies are in place.

## 3. Create the GitHub Actions secret

In the Supabase Dashboard, open **Connect** and copy the **Session pooler** connection string (port `5432`). Keep the pooler host exactly as shown in the dashboard.

For the shared pooler, the custom-role username format is:

`nbd_candidate_reader.crcjqloicrucpygrzszb`

Replace the username and password placeholders in the copied connection string, preserving its dashboard-provided host and port. Ensure SSL is required.

In GitHub repository `Aquacoinx/NBD-Arbitrage-Exchange2`:

1. Open **Settings** → **Secrets and variables** → **Actions**.
2. Create repository secret `SUPABASE_READONLY_DATABASE_URL`.
3. Paste the completed connection string as its value.

## 4. Run the isolated validation workflow

Open GitHub **Actions** → **NBD route comparison Deno tests** → **Run workflow**. Select branch `review/route-comparison-return-profit-v1`.

The manual workflow:
- starts the isolated candidate locally in the GitHub runner (not as a deployed Supabase function);
- checks the database connection is a restricted SELECT-only login;
- runs the candidate's GET-only read-only evaluator;
- assesses NBD→NBB and NBB→NBD using paired finalized inventory evidence and the persisted NBB reference;
- reports blockers as diagnostic results; missing costs or stale market evidence do not become a false eligibility pass;
- stops the local candidate process.

It does not invoke or replace the production inventory evaluator, create reservations, sign or broadcast transactions, trade, transfer, or move funds.
