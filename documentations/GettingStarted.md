# Wallet-Lite — Part 1 of 3: Assignment Notes and Getting Started

> Part 1 covers the overview, setup, assignment-specific notes, authentication and environment variables.
> Part 2 covers business rules, data models, lifecycles and permissions. Part 3 covers the API reference.

## This project has some intentional(!) issues or incomplete features.

## What It Is

Wallet-Lite is a lightweight mobile-wallet REST API (bKash/Nagad style) built with Node.js and Express, designed as a backend for the STQA Gateway (see the gateway's own README for provisioning and routing). It models the core workflow of a mobile financial service: customers send money, pay merchants and cash out at agents; agents cash in and receive commission; merchants accept payments and issue refunds; admins verify identities, resolve disputes and reverse transactions.

Four roles interact through **three lifecycles** and one money ledger:

```
Payment request:  pending ──► accepted | declined | expired
Dispute:          opened ──► under_review ──► refunded | rejected
KYC:              unverified ──► submitted ──► verified | rejected   (rejected ──► submitted again)
```

The KYC state decides the customer's **tier** (`BASIC` or `FULL`), and the tier decides the limits. Every taka that moves is recorded in a double-entry ledger, so **total money in the system is always conserved** (see Money Conservation in Part 2).

All data is stored in **Postgres**, in a team-specific database selected via the signed gateway context (`X-STQA-Context`). Wallet-Lite does not manage its own database credentials or team routing — see the gateway README, section 6, for how the backend receives `databaseName` and connects.

---

## Tech Stack

| Piece | Detail |
|---|---|
| Runtime | Node.js |
| Framework | Express 5 |
| Database | PostgreSQL (per-team database, provided by the gateway) |
| App Auth | JWT (jsonwebtoken), 24h expiry |
| Gateway Auth | Signed `X-STQA-Context` header, verified with `CONTEXT_SIGNING_SECRET` |
| Passwords and PINs | bcryptjs (10 salt rounds) |
| IDs | `crypto.randomUUID()` — UUIDs everywhere |
| Money | Integer **poisha** (1 BDT = 100 poisha). `amount: 150000` is 1,500.00 BDT |
| Time zone | Asia/Dhaka (UTC+6) for every "day" and "month" boundary |
| Port | `4000` (override with `PORT` env var) |
| App JWT Secret | `dev_app_jwt_secret_change_me` (override with `APP_JWT_SECRET` env var) |

---

## How to Run

This service is not meant to be run standalone against the public internet — it is designed to sit behind the STQA Gateway, which handles student identity, team isolation, and routing. See the gateway README for how to start the full stack (`docker compose up`) and how requests reach this service.

### 1. Install dependencies

```bash
npm install
```

### 2. Start the server

```bash
# Production
npm start

# Development (auto-restarts on file changes — requires nodemon)
npm run dev
```

The server will print:
```
Server running on port 4000
```

### 3. Health check

```
GET /_internal/health
```
```json
{ "status": "healthy", "version": "wallet-lite-v1" }
```

### 4. Reset database

Wipes **everything** for the team database selected by the `X-STQA-Context` header, then re-creates the three system accounts (see Money Conservation in Part 2) with their initial balances and the seeded admin user. Intended for test setup/teardown, not for use against real data.

```
POST /_internal/reset-database
```
```json
{ "status": "reset" }
```

Seeded admin (the only way to obtain an `admin` account — `POST /auth/register` rejects `role: "admin"`):

| Field | Value |
|---|---|
| email | `admin@wallet.lab` |
| password | `admin123` |

The admin has no wallet and no PIN.

---

### 5. Inspect database state

Returns a full snapshot of the team database selected by the `X-STQA-Context` header. Intended for test verification/debugging, not part of the app-facing API (no `Authorization` bearer token required).

```
GET /_internal/db-state
```
```json
{
  "users": [ /* User objects, see Data Models */ ],
  "wallets": [ /* Wallet objects: userId, balance */ ],
  "systemAccounts": [
    { "name": "FLOAT_POOL", "balance": 1000000000 },
    { "name": "COMMISSION_POOL", "balance": 100000000 },
    { "name": "FEE_POOL", "balance": 0 }
  ],
  "transactions": [ /* Transaction objects, each including nested ledgerEntries and timeline */ ],
  "paymentRequests": [ /* PaymentRequest objects */ ],
  "disputes": [ /* Dispute objects */ ],
  "kycSubmissions": [ /* KycSubmission objects */ ],
  "totals": {
    "totalMoney": 1100000000,
    "expectedTotal": 1100000000
  }
}
```
> `totalMoney` = sum of all wallet balances + all system account balances. `expectedTotal` = `INITIAL_FLOAT_POOL + INITIAL_COMMISSION_POOL`. **They must always be equal.**

### 6. Control the clock

Time-based rules (midnight limit reset, request expiry, 24h/7d/30d windows, PIN lock expiry) read the server clock. You can set a fake "now" so you do not have to wait.

```
POST /_internal/clock
```
```json
{ "now": "2026-03-01T23:59:30+06:00" }
```
Send `{ "now": null }` to go back to the real clock. The fake clock **does not tick** — it stays frozen at the value you set until you change it or reset it. `POST /_internal/reset-database` also clears it. Response: `{ "now": "<ISO string>", "frozen": true }`.

---

### 7. Assignment-Specific Notes

#### X-STQA-Key
- You should have received a secret key via email.
- Include this key in the header of all your requests (`X-STQA-Key`).
- Keep this key private; do not share it or send requests using another student's key.

#### `_lab` Field
- Each response will include a `_lab` field containing a unique request ID. Please include these IDs in your report for reference.

```json
{
    "other fields": "...",
    "_lab": {
        "requestId": "uuid"
    }
}
```

> **Idempotent replays** (see Idempotency in Part 2) return the original body, but with a **fresh** `_lab.requestId`.

---

## Authentication

Wallet-Lite has **two independent auth layers**:

1. **Gateway layer** — every request arrives with a signed `X-STQA-Context` header, verified against `CONTEXT_SIGNING_SECRET`. This identifies the student/team and selects the Postgres database. This happens before any route logic runs and is not part of the API surface described in Part 3.
2. **App layer** — Wallet-Lite's own login system, separate from the gateway. Every endpoint except `POST /auth/register` and `POST /auth/login` requires a Bearer token issued by `POST /auth/login`.

```
Authorization: Bearer <token>
```

Tokens are valid for **24 hours**. A missing, invalid, or expired token returns `401`.

A second secret, the **PIN**, guards every action that moves money out of a wallet. The token proves who you are; the PIN proves you meant it.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4000` | Port the server listens on |
| `APP_JWT_SECRET` | `dev_app_jwt_secret_change_me` | Secret used to sign app-level JWTs. **Change this in production.** |
| `CONTEXT_SIGNING_SECRET` | *(shared with gateway)* | Used to verify the signed `X-STQA-Context` header from the gateway |
| `TEAM_DATABASE_ADMIN_URL` | *(provided by gateway deployment)* | Admin connection string used to select each team's database |
| `INITIAL_FLOAT_POOL` | `1000000000` | Starting balance of `FLOAT_POOL` (poisha) |
| `INITIAL_COMMISSION_POOL` | `100000000` | Starting balance of `COMMISSION_POOL` (poisha) |
| `MIN_TXN_AMOUNT` | `1000` | Minimum `amount` for send, cash-in, cash-out, merchant payment, payment request |
| `MIN_REFUND_AMOUNT` | `100` | Minimum refund `amount` |
| `SEND_FEE_BPS` / `SEND_FEE_MIN` / `SEND_FEE_CAP` | `100` / `500` / `2500` | Send fee: 1%, min 5.00, cap 25.00 |
| `CASHOUT_FEE_BPS` / `CASHOUT_FEE_MIN` / `CASHOUT_FEE_CAP` | `150` / `1000` / `5000` | Cash-out fee: 1.5%, min 10.00, cap 50.00 |
| `AGENT_SHARE_PERCENT` | `70` | Agent's share of the cash-out fee (floored) |
| `CASHIN_COMMISSION_BPS` | `50` | Agent commission on cash-in: 0.5% |
| `MERCHANT_FEE_BPS` / `MERCHANT_FEE_CAP` | `100` / `10000` | Merchant fee: 1%, cap 100.00 |
| `BASIC_PER_TXN_LIMIT` / `BASIC_DAILY_LIMIT` / `BASIC_MONTHLY_LIMIT` / `BASIC_MAX_BALANCE` | `500000` / `1000000` / `3000000` / `2500000` | BASIC tier limits |
| `FULL_PER_TXN_LIMIT` / `FULL_DAILY_LIMIT` / `FULL_MONTHLY_LIMIT` / `FULL_MAX_BALANCE` | `2500000` / `5000000` / `20000000` / `50000000` | FULL tier limits |
| `PIN_MAX_ATTEMPTS` | `3` | Consecutive wrong PINs before lock |
| `PIN_LOCK_MINUTES` | `30` | Lock duration |
| `REQUEST_DEFAULT_EXPIRY_MINUTES` | `60` | Default payment request lifetime |
| `MAX_PENDING_REQUESTS` | `10` | Pending requests per requester |
| `DISPUTE_WINDOW_DAYS` | `7` | Time after a payment during which it can be disputed |
| `REFUND_WINDOW_DAYS` | `30` | Time after a payment during which the merchant may refund it |
| `REVERSAL_WINDOW_HOURS` | `24` | Time after a transaction during which admin may reverse it |
| `IDEMPOTENCY_TTL_HOURS` | `24` | How long idempotency keys are remembered |
