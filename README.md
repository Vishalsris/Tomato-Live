# Tomato Live

Food order dispatch and live tracking system built for one city (50,000 orders/day).

## Status (Phase 2 Verified — Waiting for Phase 3)

| Area | Status |
| --- | --- |
| Project setup, Docker Compose (Postgres, Redis `noeviction`, Caddy HTTPS) | Done & verified (Phase 1) |
| Production Compose port lockdown (no public Postgres/Redis ports) | Done & verified (Phase 1) |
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
| SSE live tracking, ETA, AI support, delay classifier, batching, rate limiting | Pending (Phase 3) |
| React + Vite + Leaflet mission-control frontend | Pending (Phase 4) |
| Load simulator (`npm run simulate`) & `ARCHITECTURE.md` | Pending (Phase 5) |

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

### Production Deployment

```bash
# Uses docker-compose.yml only (Postgres and Redis ports are NOT exposed publicly)
docker compose -f docker-compose.yml up -d --build
```

## AI Usage Log

| Phase | Tool / Assistant | Summary of AI-Assisted Work | Verification & Bugs Caught |
| --- | --- | --- | --- |
| Phase 1 | Antigravity (Gemini) | Planned architecture/file tree; incorporated user overrides (lock order `order -> offer -> rider`, currency-unit money, inline eval items rule, Caddy HTTPS, Redis `noeviction`, demo rider isolation); scaffolded config, Compose (`docker-compose.yml` + loopback-only `docker-compose.override.yml`), schema, migrations, seed, auth, Swagger `/docs`, eval actors, orders/idempotency/state machine, isolated test harness, and integration tests. | Diagnosed host port collision (`5433` belonged to `grievance_db`, causing `28P01`; moved Tomato Live dev ports to loopback `5434`/`6380`). Fixed real Postgres migration bug (`riders_capacity_check` collided with Postgres auto-named `CHECK (capacity > 0)` — renamed table constraint to `riders_total_load_check`). Removed all hard-coded passwords/fallbacks and locked down prod Compose ports. Verified `typecheck`, `build`, `migrate`, `seed`, Redis `noeviction`, `/docs`, `POST /api/eval/actors` (redacted), intact demo DB, and **3 consecutive test runs passing 12/12 each**. |
| Phase 2 | Antigravity (Gemini) | Audited uncommitted work after restart; committed `eval/actors` exact contract cleanup separately (`ca4bec7`). Implemented locations (`GEOADD`/`ZADD`, speed smoothing, 60 s offline sweep, zero DB write), payments (raw-body HMAC webhook with `timingSafeEqual`, rollback on unknown order/wrong amount, duplicate `{duplicate:true}`, `REFUND_PENDING` on cancelled order, mock `/api/orders/:id/pay`), BullMQ dispatch worker (`dispatch-order`, `expire-offer`, never dispatching in HTTP request), `GET offers`, `accept`, `reject`, 30 s default TTL, 5 s default sweeper, cooldown + expanding radius, strict `order -> offer -> rider` lock order, and `PROGRESS.md`. Added missing `rejectOffer` test and live accept-vs-expire boundary race test. | Verified `npm run typecheck`, `npm run build`, Redis `maxmemory-policy noeviction`, and **20/20 consecutive runs passing (4 files, 27/27 tests each)** against real PostgreSQL, Redis, and BullMQ. |
