# Wallet-Lite — Getting Started

## About

Wallet-Lite is a Node.js/Express mobile-wallet API for the STQA Gateway. It supports customer, agent, merchant, and admin workflows, including transfers, cash-in/out, merchant payments, payment requests, refunds, disputes, and KYC.

The project has intentional issues or incomplete features for testing.

## Run

Wallet-Lite is designed to run behind the STQA Gateway, which provides team-specific Postgres routing. Start the full stack using the gateway instructions.

```bash
docker compose -f deployments/docker-compose.yml up -d
```

The Compose stack builds Wallet-Lite, initializes the `stqa_template_wallet_lite` database, and keeps the backend on the private Compose network. In the gateway admin setup, add a backend version with:

- Backend URL: `http://wallet-lite:4000`
- Health check path: `/_internal/health`
- Database template: `stqa_template_wallet_lite`

Select that backend version when creating the offering. The default secrets in the local Compose file are for local development only; replace them with distinct strong values before any non-local deployment.

To run Wallet-Lite outside Compose, provide all required environment variables before starting:

```bash
cd backends/stqa-test-wallet-lite
npm install
export CONTEXT_SIGNING_SECRET=<same-secret-as-gateway>
export TEAM_DATABASE_ADMIN_URL=postgres://user:password@postgres-host:5432/postgres
export APP_JWT_SECRET=<unique-application-secret>
npm start
```

The service listens on port `4000` by default (`PORT` can override it).
Use `npm run dev` instead of `npm start` for development.

## Test setup

The health endpoint is available to the gateway. The database inspection, reset, and fake-clock endpoints are test-only and are disabled in production, even if `WALLET_ENABLE_TEST_ENDPOINTS=true` is set:

| Endpoint | Purpose |
|---|---|
| `GET /_internal/health` | Check service health |
| `POST /_internal/reset-database` | Reset test data and recreate system accounts and the seeded admin |
| `GET /_internal/db-state` | Inspect database state for test verification |
| `POST /_internal/clock` | Set or clear the fake clock for time-based tests |

The integration suites enable test endpoints explicitly. Never enable them in a student-facing or production deployment.

Seeded admin credentials: `admin@wallet.lab` / `admin123`.

## Authentication and assignment headers

The gateway validates `X-STQA-Context` and routes each team to its database. Application endpoints require a Bearer token except registration and login; internal test endpoints use the gateway context:

```http
Authorization: Bearer <token>
X-STQA-Key: <your-assigned-key>
```

Include your assigned `X-STQA-Key` on requests and keep it private. Responses include a `_lab.requestId`; include it when reporting a request. Tokens expire after 24 hours.

## Configuration

Required settings are `CONTEXT_SIGNING_SECRET`, `TEAM_DATABASE_ADMIN_URL`, and `APP_JWT_SECRET`. The context secret must match the gateway; the application JWT secret must be unique. `PORT` defaults to `4000`. Test endpoints are disabled by default and can only be enabled outside production with `WALLET_ENABLE_TEST_ENDPOINTS=true`. Fee, limit, PIN, and lifecycle defaults can also be configured with the corresponding environment variables.

## Run tests

Run the unit tests from this backend directory:

```bash
npm test
```

PostgreSQL-backed integration and regression tests are skipped unless all of these are set:

- `WALLET_TEST_DATABASE_NAME`: an existing, dedicated test database.
- `WALLET_TEST_ADMIN_URL`: a PostgreSQL connection URL whose database path may be replaced with the test database name.
- `WALLET_TEST_CONTEXT_SECRET`: a test-only signing secret.

Initialize the dedicated test database before running the suites. `npm run init-template` can create it when both `TEMPLATE_DATABASE_NAME` and `TEAM_DATABASE_ADMIN_URL` are set; `DATABASE_URL` must point to that same database. Do not point test or reset endpoints at a production or shared database. The suite runs serially because integration cases reset their team database.
