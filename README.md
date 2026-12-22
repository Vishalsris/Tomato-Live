# Tomato Live

Food order dispatch and live tracking system built for one city (50,000 orders/day).

## Status (Phase 1 Verified — Waiting for Phase 2)

| Area | Status |
| --- | --- |
| Project setup, Docker Compose (Postgres, Redis `noeviction`, Caddy HTTPS) | Done & verified (Phase 1) |
| Production Compose port lockdown (no public Postgres/Redis ports) | Done & verified (Phase 1) |
| Migrations & seed (demo riders kept offline; no hard-coded secrets) | Done & verified (Phase 1) |
| Auth, JWT roles, ownership checks, standard error envelope | Done & verified (Phase 1) |
| Swagger OpenAPI docs at `/docs` | Done & verified (Phase 1) |
| Eval actors bulk creation (`EVAL_ENABLED=true`) | Done & verified (Phase 1) |
| Order creation with concurrent idempotency & server-side pricing | Done & verified (Phase 1) |
| Order state machine, conditional updates, `order_events`, cancel lock order | Done & verified (Phase 1) |
| Isolated test DB (`*_test`) & Redis DB (`/1`) with safety abort guards | Done & verified (Phase 1) |
| Locations (`GEOADD`/`ZADD`), payments HMAC webhook, mock provider | Pending (Phase 2) |
| BullMQ dispatch engine, offer expiry, sweeper, batching | Pending (Phase 2–3) |
| SSE live tracking, ETA, AI support, delay classifier, rate limiting | Pending (Phase 3–4) |
| React + Vite + Leaflet mission-control frontend | Pending (Phase 5) |
| Load simulator (`npm run simulate`) & `ARCHITECTURE.md` | Pending (Phase 5–6) |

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
