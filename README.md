# Tomato Live

Food order dispatch and live tracking system built for one city (50,000 orders/day).

- **Architecture & trade-offs**: [ARCHITECTURE.md](ARCHITECTURE.md)
- **Progress tracker**: [PROGRESS.md](PROGRESS.md)
- **Live URL (Render free plan)**: https://tomato-live-46hz.onrender.com
- **API Docs**: https://tomato-live-46hz.onrender.com/docs (OpenAPI 3 JSON at `/docs/json`)
- **Health Check**: https://tomato-live-46hz.onrender.com/api/health

## Feature Status

| Area | Status |
| --- | --- |
| Project setup, Docker Compose (Postgres, Redis `noeviction`, Caddy HTTPS) | Done & verified |
| Production Compose port lockdown (no public Postgres/Redis/app ports) | Done & verified |
| Migrations & seed (demo riders kept offline; no hard-coded secrets) | Done & verified |
| Auth, JWT roles, ownership checks, standard error envelope | Done & verified |
| Swagger OpenAPI docs at `/docs` | Done & verified |
| Eval actors bulk creation (`EVAL_ENABLED=true`, exact contract fields) | Done & verified |
| Order creation with concurrent idempotency & server-side pricing | Done & verified |
| Order state machine, conditional updates, `order_events`, cancel lock order | Done & verified |
| Locations (`GEOADD`/`ZADD`, speed smoothing, 60 s offline sweep, no DB write) | Done & verified |
| Payments HMAC webhook (raw bytes, `timingSafeEqual`, rollback on error, mock `/pay`) | Done & verified |
| BullMQ dispatch engine (`order -> offer -> rider`, offers/accept/reject, 30 s TTL, 5 s sweeper, cooldown, expanding radius) | Done & verified |
| Load simulator (`npm run simulate` — 100 riders, 300 orders / 2 min) | Done & verified (`300/300` delivered, `0` errors) |
| SSE live tracking (`GET /api/orders/:id/track`, Redis pub/sub, ETA, heartbeat) | Done & verified |
| AI support (`POST /api/support/ask`, `get_order`, `get_order_timeline`, `get_rider_eta`, template fallback) & delay classifier | Done & verified |
| Bonus: Order batching (2 orders max, close pickup, `< 5 min` detour, ETA stops) | Done & verified |
| Bonus: Redis rate limiting (login/support/public; never blocks eval/riders/orders/webhooks) | Done & verified |
| React + Vite + Leaflet "mission control" frontend (`dist/public` served by Fastify) | Built & HTTP-verified; visual screenshots pending Chrome remote debugging |

## Demo / Test Logins

Use the **one-click demo login buttons** on the login page (`GET /api/demo/accounts` + `POST /api/auth/demo-login`, works strictly for `is_demo = true` accounts with zero passwords embedded in the frontend).

| Role | Account | Email |
| --- | --- | --- |
| Customer | Ananya Rao | `customer@tomatolive.demo` |
| Restaurant | Nonna Tomato Pizzeria | `nonna@tomatolive.demo` |
| Restaurant | Indiranagar Spice House | `masala@tomatolive.demo` |
| Rider | Karthik M / Priya S / Arjun V | `rider1@tomatolive.demo` .. `rider3@tomatolive.demo` |
| Admin (Ops) | City Ops Admin | `admin@tomatolive.demo` |

Password login uses the `DEMO_PASSWORD` you choose — set it in your local `.env` before running `npm run seed`, or enter it in the Render Dashboard when deploying via `render.yaml` (`sync: false`, min 8 characters; seeded idempotently on startup). Note: the one-click demo buttons sign in strictly for `is_demo = true` accounts without exposing `DEMO_PASSWORD` in the browser bundle, and demo riders stay offline unless an admin starts a capped demo rush with `DEMO_RUSH_ENABLED=true`.

## Quick Start (Local Development)

`docker-compose.yml` exposes only Caddy ports `80` and `443` (Postgres, Redis, and the app are internal-only). For local dev, `docker-compose.override.yml` binds Postgres and Redis strictly to loopback (`127.0.0.1`) using ports from `.env`.

```bash
cp .env.example .env
# Fill in strong secrets for POSTGRES_PASSWORD, JWT_SECRET, PAYMENT_WEBHOOK_SECRET, DEMO_PASSWORD
# Free loopback ports default to POSTGRES_PORT=5434, REDIS_PORT=6380

docker compose up -d --wait postgres redis
npm install
npm run migrate
npm run seed
npm run build
npm start
```

### Running Tests & Load Simulator

```bash
npm test              # Uses isolated TEST_DATABASE_URL (*_test) and TEST_REDIS_URL (DB /1)
npm run typecheck
npm run build
npm run simulate -- --url=http://127.0.0.1:3000 --riders=100 --orders=300 --duration-sec=120 --drain-sec=150
```

## Render Deployment (`render.yaml` — Free Plans)

`render.yaml` provisions all three services in `singapore` on Render's **Free** tier (Docker web service `tomato-live` with `/api/health` check and `RUN_WORKER=true`, Render Postgres `tomato-live-db`, and Render Key Value `tomato-live-redis` with `maxmemoryPolicy: noeviction` and `ipAllowList: []`).

1. Push this repo to GitHub/GitLab.
2. In Render, go to **New → Blueprint** and select the repo.
3. Enter the manual secrets prompted by `sync: false`: `PAYMENT_WEBHOOK_SECRET`, `DEMO_PASSWORD` (min 8 chars), and optional `LLM_API_KEY`. (`JWT_SECRET` is auto-generated; `DATABASE_URL` and `REDIS_URL` are wired automatically; `EVAL_ENABLED` and `DEMO_RUSH_ENABLED` stay `"true"` across Blueprint syncs.)

### Free-Plan Limits to Know
- **Web Service (`plan: free`)**: spins down after **15 minutes** of no inbound traffic (which pauses the in-process BullMQ worker and 5 s sweeper until the next request). Cold starts take ~1 minute. Includes 750 free instance hours/month and an ephemeral filesystem (no persistent disks).
- **Render Postgres (`plan: free`)**: expires **30 days** after creation (14-day grace period to upgrade before data deletion), 1 GB SSD storage, 100 connections, no automated backups.
- **Render Key Value (`plan: free`)**: **25 MB** memory, up to 50 connections, and **no disk persistence** (a restart clears BullMQ jobs and Redis GEO/lastseen state; the 5 s sweeper recovers stuck `READY` orders from Postgres once riders ping again). `maxmemoryPolicy: noeviction` is kept so BullMQ jobs are never silently evicted while running.

## Production Deployment (Docker Compose + Caddy HTTPS)

1. Provision a Linux VM (Ubuntu 24.04, 2 vCPU / 4 GB RAM) with Docker + Compose plugin.
2. Open firewall ports **22**, **80**, and **443** only (do **not** expose `5432`, `6379`, or `3000`).
3. Point a domain DNS **A** record (e.g. `tomato.example.com`) to the server IP.
4. Create `.env` on the server (never commit `.env`) with `DOMAIN`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `JWT_SECRET` (32+ chars), `PAYMENT_WEBHOOK_SECRET`, optional `DEMO_PASSWORD`, `EVAL_ENABLED=false` (`true` temporarily only during grading), `DEMO_RUSH_ENABLED=false`, and optional `LLM_API_KEY`/`LLM_BASE_URL`/`LLM_MODEL`.
5. Deploy:
   ```bash
   docker compose -f docker-compose.yml up -d --build --wait
   ```
6. Run the simulator against your live HTTPS URL (when `EVAL_ENABLED=true`):
   ```bash
   PAYMENT_WEBHOOK_SECRET=<secret> npm run simulate -- --url=https://tomato.example.com --skip-db-check
   ```

## SSE Tracking Endpoint

`GET /api/orders/:id/track` (customer owner or `admin` only)
- Auth: `Authorization: Bearer <jwt>` header **or** `?token=<jwt>` query param (redacted from logs).
- Events: `snapshot` (on connect), `status`, `rider_location`, `eta`, and `heartbeat` (every 15 s by default).
- Caddy excludes `/api/orders/*/track` and `/api/ops/stream` from compression/buffering (`flush_interval -1`).

## AI Usage Log

| Phase | Tool / Assistant | Summary of AI-Assisted Work | Verification & Bugs Caught |
| --- | --- | --- | --- |
| Phase 1 | Antigravity (Gemini) | Planned architecture/file tree; incorporated user overrides (lock order `order -> offer -> rider`, currency-unit money, inline eval items rule, Caddy HTTPS, Redis `noeviction`, demo rider isolation); scaffolded config, Compose (`docker-compose.yml` + loopback-only override), schema, migrations, seed, auth, Swagger `/docs`, eval actors, orders/idempotency/state machine, isolated test harness, and integration tests. | Diagnosed host port collision (`5433` belonged to `grievance_db`; moved dev ports to loopback `5434`/`6380`). Fixed Postgres constraint name collision (`riders_capacity_check` -> `riders_total_load_check`). Removed all hard-coded secrets and locked down prod Compose ports. Verified `typecheck`, `build`, `migrate`, `seed`, Redis `noeviction`, `/docs`, `POST /api/eval/actors` (redacted), intact demo DB, and **3/3 test runs (12/12 each)**. |
| Phase 2 | Antigravity (Gemini) | Audited uncommitted work after restart; committed `eval/actors` exact contract cleanup separately (`ca4bec7`). Implemented locations (`GEOADD`/`ZADD`, speed smoothing, 60 s offline sweep), payments (raw-body HMAC webhook, `timingSafeEqual`, rollback on unknown order/wrong amount, duplicate `{duplicate:true}`, `REFUND_PENDING`, mock `/pay`), BullMQ dispatch worker (`order -> offer -> rider`, offers/accept/reject, 30 s TTL, 5 s sweeper, cooldown, expanding radius), and `PROGRESS.md`. Added missing `rejectOffer` test and live accept-vs-expire boundary race loop. | Verified `typecheck`, `build`, Redis `noeviction`, and **20/20 consecutive runs (4 files, 27/27 tests each)** against real Postgres, Redis, and BullMQ. |
| Phase 3 | Antigravity (Gemini) | Built public-API load simulator (`scripts/simulate.ts`, `b548eba`), Redis pub/sub multiplexer + dynamic ETA + SSE tracking (`d796519`), rule-based delay classifier + `POST /api/support/ask` with exact read-only user-scoped tools (`get_order`, `get_order_timeline`, `get_rider_eta`) and template fallback (`3209da4`). Fixed `Dockerfile` `schema.sql` path (`./dist/db/schema.sql`) and Caddy SSE compression/buffering (`799fcc7`). | Local simulator: `300/300` offered, `p95 READY->offer = 70.2 ms`, `295` delivered, `47/47` late accepts `409`. Full test suite: **6/6 files, 34/34 tests**. Docker Compose + Caddy HTTPS (`https://localhost`) simulator: `300/300` offered, `p95 READY->offer = 43.8 ms`, `299` delivered, `53/53` late accepts `409`, `0` double assignments/capacity breaches/errors. |
| Phase 4 | Antigravity (Gemini) | Confirmed extended-drain simulator drains `300/300` assigned & delivered (`0` unassigned/stuck). Wrote `ARCHITECTURE.md`. Implemented order batching (`batching.ts`, 2 orders max, idle-first, `<= 1.5 km` pickup, `< 5 min` detour, `EtaService` stop detour) and atomic Lua Redis rate limiting (`rateLimit.ts`, login/support/public only). Built React + Vite + Leaflet mission-control UI (`Login`, `Customer`, `Restaurant`, `Rider`, `Ops`), demo login routes, `offers/details`, ops overview/stream, capped demo rush, and static SPA serving. | Fixed two real bugs: (1) geometric batching test coordinates aligned colinearly (moved `rest2` off-axis to test real positive detour), (2) Fastify duplicate `setNotFoundHandler` crash when `dist/public` exists (`src/shared/errors.ts` + `src/api.ts`). Re-verified `typecheck`, `build` (`dist/public`), **7/7 test files (38/38 tests)**, Docker app image build with frontend, live HTTP smoke tests, and final simulator (`300/300` assigned & delivered, `0` unassigned, `p95 READY->offer = 51.2 ms`, `59/59` late accepts `409`, `0` double assignments/capacity breaches/errors). Visual browser screenshots skipped because Chrome remote debugging (`DevToolsActivePort`) was not enabled on the host. |
| Phase 5 | Antigravity (Gemini) | Ran hostile security & grader audit and full git-history secret scan (`git log -p --all`; `gitleaks` not installed). Fixed: (1) demo-admin isolation across orders, dispatch, locations, payments, SSE tracking, AI support, delay classification, and ops overview/stream; (2) `is_demo` matching in `dispatchOrder` so demo riders never receive eval orders even during a demo rush; (3) multi-UUID probe protection in `POST /api/support/ask`; (4) abortable `demo-rush` shutdown + Fastify LIFO `onClose` ordering; (5) synced all 34 keys from `src/config.ts` into `.env.example`. Added `tests/phase5-security-audit.test.ts`. | Verified `typecheck`, `build`, `ALL_CONFIG_KEYS_IN_ENV_EXAMPLE (34 keys)`, `0` real secrets in git history, fresh clone build, and **8/8 test files, 43/43 tests, 0 unhandled errors**. |
| Live Verification (Render) | Antigravity (Gemini) | Verified live Render deployment at `https://tomato-live-46hz.onrender.com` (health, `/docs`, home, eval actors, idempotent order create, mock signed payment, full lifecycle, forged/stale/duplicate/illegal/wrong-role/cross-user/late-accept attacks, SSE over HTTPS with changing ETA, demo logins, demo-admin isolation, demo rush start/stop, AI support). Updated `render.yaml` `LLM_BASE_URL`/`LLM_MODEL` to Groq values and stripped provider-specific fields from echoed `assistant` tool-call messages in `support.service.ts`. | Caught 2 config blockers (no secrets printed): (1) local `.env` `RENDER_WEBHOOK_SECRET` matched `LLM_API_KEY`, blocking direct signed webhook & live simulator runs (`401 INVALID_SIGNATURE`); (2) live AI support hit `fallback_reason: "error"` and local `.env` `LLM_API_KEY` returned `401 invalid_api_key` from Groq. Screenshots and live batching marked `UNPROVEN`. |
