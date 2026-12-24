# Tomato Live

Food order dispatch and live tracking system built for one city (50,000 orders/day).

## Status (Phase 3 Verified — Waiting for Phase 4)

| Area | Status |
| --- | --- |
| Project setup, Docker Compose (Postgres, Redis `noeviction`, Caddy HTTPS) | Done & verified (Phase 1 + 3) |
| Production Compose port lockdown (no public Postgres/Redis ports) | Done & verified (Phase 1 + 3) |
| Migrations & seed (demo riders kept offline; no hard-coded secrets) | Done & verified (Phase 1) |
| Auth, JWT roles, ownership checks, standard error envelope | Done & verified (Phase 1) |
| Swagger OpenAPI docs at `/docs` | Done & verified (Phase 1) |
| Eval actors bulk creation (`EVAL_ENABLED=true`, exact contract fields) | Done & verified (Phase 1 + `ca4bec7`) |
| Order creation with concurrent idempotency & server-side pricing | Done & verified (Phase 1) |
| Order state machine, conditional updates, `order_events`, cancel lock order | Done & verified (Phase 1) |
| Isolated test DB (`*_test`) & Redis DB (`/1`) with safety abort guards | Done & verified (Phase 1) |
| Locations (`GEOADD`/`ZADD`, speed smoothing, 60 s offline sweep, no DB write) | Done & verified (Phase 2) |
| Payments HMAC webhook (raw bytes, `timingSafeEqual`, rollback on error, mock `/pay`) | Done & verified (Phase 2) |
| BullMQ dispatch engine (`order -> offer -> rider`, offers/accept/reject, 30 s TTL, 5 s sweeper, cooldown, expanding radius) | Done & verified (Phase 2) |
| Load simulator (`npm run simulate` — 100 riders, 300 orders / 2 min) | Done & verified (Phase 3) |
| SSE live tracking (`GET /api/orders/:id/track`, Redis pub/sub, ETA, heartbeat) | Done & verified (Phase 3) |
| AI support (`POST /api/support/ask`, `get_order`, `get_order_timeline`, `get_rider_eta`, template fallback) & delay classifier | Done & verified (Phase 3) |
| Batching & Redis rate limiting | Pending (Not started) |
| React + Vite + Leaflet mission-control frontend | Pending (Not started) |
| `ARCHITECTURE.md` | Pending (Not started) |

## Quick Start (Local Development)

`docker-compose.yml` exposes only Caddy ports `80` and `443` (Postgres and Redis are internal-only in deployment). For local development, `docker-compose.override.yml` binds Postgres and Redis strictly to loopback (`127.0.0.1`) using ports from `.env`.

```bash
cp .env.example .env
# Fill in strong secrets for POSTGRES_PASSWORD, JWT_SECRET, PAYMENT_WEBHOOK_SECRET, DEMO_PASSWORD
# Use free host ports in POSTGRES_PORT / REDIS_PORT (defaults: 5434 / 6380)

docker compose up -d --wait postgres redis
npm install
npm run migrate
npm run seed
npm run dev
```

Swagger UI: `http://localhost:3000/docs`

### Running Tests (Isolated DB + Redis DB)

Tests read `TEST_DATABASE_URL` (must end with `_test`, auto-created if missing) and `TEST_REDIS_URL` (must use a non-0 DB index such as `/1`). `resetTestData()` aborts if pointed at a non-test database or Redis DB `0`.

```bash
npm test
```

### Production Deployment (Docker Compose + Caddy HTTPS)

Uses `docker-compose.yml` only — Postgres, Redis, and the Node app are internal-only (no public ports); only Caddy binds `80` and `443`.

Steps you must perform on your server:
1. Provision a Linux VM (e.g. Ubuntu 24.04, 2 vCPU / 4 GB RAM) with Docker + Docker Compose plugin installed.
2. Open firewall ports **22** (SSH), **80** (HTTP ACME challenge), and **443** (HTTPS). Do **not** open `5432`, `6379`, or `3000`.
3. Point a domain's DNS **A** record (e.g. `tomato.example.com`) to the server's public IP.
4. Clone the repo and create `.env` (never commit `.env`):
   - `DOMAIN=tomato.example.com`
   - `POSTGRES_DB=tomato_live`, `POSTGRES_USER=tomato`, `POSTGRES_PASSWORD=<strong-random>`
   - `JWT_SECRET=<32+-char-random>`
   - `PAYMENT_WEBHOOK_SECRET=<strong-random>`
   - `DEMO_PASSWORD=<strong-random>` (only if you run `seed`)
   - `EVAL_ENABLED=false` (set `true` temporarily only during automated grading)
   - `DEMO_RUSH_ENABLED=false`
   - Optional: `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` (falls back to template if unset)
5. Start the stack:
   ```bash
   docker compose -f docker-compose.yml up -d --build --wait
   ```
6. Run the simulator against your live HTTPS URL (with `EVAL_ENABLED=true` temporarily and matching `PAYMENT_WEBHOOK_SECRET`):
   ```bash
   PAYMENT_WEBHOOK_SECRET=<secret> npm run simulate -- --url=https://tomato.example.com --skip-db-check
   ```

### SSE Tracking Endpoint

`GET /api/orders/:id/track` (customer owner or `admin` only)
- Auth: `Authorization: Bearer <jwt>` header **or** `?token=<jwt>` query param (redacted from server logs).
- Events emitted: `snapshot` (on connect), `status`, `rider_location`, `eta`, and `heartbeat` (every 15 s by default).
- Caddy disables compression and buffering on `/api/orders/*/track` (`flush_interval -1`).

## AI Usage Log

| Phase | Tool / Assistant | Summary of AI-Assisted Work | Verification & Bugs Caught |
| --- | --- | --- | --- |
| Phase 1 | Antigravity (Gemini) | Planned architecture/file tree; incorporated user overrides (lock order `order -> offer -> rider`, currency-unit money, inline eval items rule, Caddy HTTPS, Redis `noeviction`, demo rider isolation); scaffolded config, Compose (`docker-compose.yml` + loopback-only `docker-compose.override.yml`), schema, migrations, seed, auth, Swagger `/docs`, eval actors, orders/idempotency/state machine, isolated test harness, and integration tests. | Diagnosed host port collision (`5433` belonged to `grievance_db`, causing `28P01`; moved Tomato Live dev ports to loopback `5434`/`6380`). Fixed real Postgres migration bug (`riders_capacity_check` collided with Postgres auto-named `CHECK (capacity > 0)` — renamed table constraint to `riders_total_load_check`). Removed all hard-coded passwords/fallbacks and locked down prod Compose ports. Verified `typecheck`, `build`, `migrate`, `seed`, Redis `noeviction`, `/docs`, `POST /api/eval/actors` (redacted), intact demo DB, and **3 consecutive test runs passing 12/12 each**. |
| Phase 2 | Antigravity (Gemini) | Audited uncommitted work after restart; committed `eval/actors` exact contract cleanup separately (`ca4bec7`). Implemented locations (`GEOADD`/`ZADD`, speed smoothing, 60 s offline sweep, zero DB write), payments (raw-body HMAC webhook with `timingSafeEqual`, rollback on unknown order/wrong amount, duplicate `{duplicate:true}`, `REFUND_PENDING` on cancelled order, mock `/api/orders/:id/pay`), BullMQ dispatch worker (`dispatch-order`, `expire-offer`, never dispatching in HTTP request), `GET offers`, `accept`, `reject`, 30 s default TTL, 5 s default sweeper, cooldown + expanding radius, strict `order -> offer -> rider` lock order, and `PROGRESS.md`. Added missing `rejectOffer` test and live accept-vs-expire boundary race test. | Verified `npm run typecheck`, `npm run build`, Redis `maxmemory-policy noeviction`, and **20/20 consecutive runs passing (4 files, 27/27 tests each)** against real PostgreSQL, Redis, and BullMQ. |
| Phase 3 | Antigravity (Gemini) | Built public-API load simulator (`scripts/simulate.ts`, `b548eba`), Redis pub/sub multiplexer + dynamic ETA + SSE tracking (`d796519`), rule-based delay classifier + `POST /api/support/ask` with exact read-only user-scoped tools (`get_order`, `get_order_timeline`, `get_rider_eta`) and template fallback (`3209da4`). Fixed real Docker deployment bug (`Dockerfile` copied `schema.sql` to `./src/db/schema.sql` instead of `./dist/db/schema.sql`) and excluded SSE routes from Caddy gzip/zstd buffering. Added `app` healthcheck and deployment/SSE docs. | Local simulator (`100` riders, `300` orders / `120 s`): `300/300` offered, `p95 READY->offer = 70.2 ms`, `295` delivered, `47/47` late accepts `409`, `0` double assignments/capacity breaches/errors. Full test suite: **6/6 files, 34/34 tests passed**. Full 4-service Docker Compose + Caddy HTTPS (`https://localhost`) simulator: `300/300` offered, `p95 READY->offer = 43.8 ms`, `299` delivered, `53/53` late accepts `409`, `0` double assignments/capacity breaches/errors; eval rows cleaned from `tomato_live`. |
