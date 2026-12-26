# Tomato Live — Progress

## Phase 1 (Complete — `1c3ffd0`)
- [x] `.gitignore`, Docker Compose lockdown, migrations, seed, auth, `/docs`, eval actors, orders & state machine, isolated test DB/Redis

## Phase 2 (Complete — `ca4bec7`, `14b0750`)
- [x] Exact `/api/eval/actors` fields, locations & 60 s offline sweep, raw-body HMAC payments webhook & mock `/pay`, BullMQ dispatch (`order -> offer -> rider`), offers/accept/reject, 30 s TTL, 5 s sweeper, 20/20 test runs passed

## Phase 3 (Complete — `b548eba`, `d796519`, `3209da4`, `799fcc7`)
- [x] Public API load simulator, Redis pub/sub + ETA + SSE tracking (`34/34` tests), AI support with exact tool names + template fallback + delay classifier, Docker Compose + Caddy HTTPS verified (`p95 READY->offer = 43.8 ms`)

## Phase 4 (Complete — Screenshots Pending Chrome Remote Debugging)
- [x] Step 1: Extended-drain simulator (`--drain-sec=150`): **`300/300` assigned & delivered, `0` unassigned, `0` stuck, `0` errors**
- [x] Step 2: `ARCHITECTURE.md` written matching codebase (Mermaid system & ER diagrams, invariants, Redis keyspace, trade-offs)
- [x] Step 3 (`f6024aa`): Order batching (`batching.ts`, 2 orders max, idle-first, `<= 1.5 km` pickup, `< 5 min` detour, `EtaService` stop detour) + atomic Lua Redis rate limiting (`rateLimit.ts`, login/support/public only)
- [x] Step 4 (`d95df1f` + `setNotFoundHandler` fix): React + Vite + Leaflet "mission control" frontend (`Login`, `Customer`, `Restaurant`, `Rider`, `Ops`), one-click demo logins, capped demo rush, static SPA serving via `@fastify/static`; Docker image rebuilt cleanly with `dist/public`
- [ ] Step 4b (blocked on host Chrome): Capture desktop (`1440x900`) & phone (`390x844`) screenshots — Chrome remote debugging not enabled (`DevToolsActivePort ENOENT`)
- [x] Step 5: Final `typecheck`, `build`, `npm test` (`7/7` files, `38/38` tests), Docker app build, and full simulator (`300/300` assigned & delivered, `0` unassigned, `p95 READY->offer = 51.2 ms`, `59/59` late accepts `409`, `0` double assignments/capacity breaches/errors); `README.md` & AI usage log updated

## Phase 5 (Attack & Polish — Code Complete, Live URL NOT DEPLOYED)
- [x] Full git history secret scan (`git log -p --all` regex scan; `gitleaks` not installed locally): **0 real secrets committed** (`.env.example` placeholders and README `<secret>` doc only)
- [x] Demo-admin isolation enforced across orders (`GET`/`list`/`status`), dispatch (`offers`/`offers/details`), locations (`ping`), payments (`mock /pay`), SSE tracking (`/track`), AI support (`/support/ask`), delay (`/delay`), and ops (`/overview`/`/stream`)
- [x] Demo riders strictly matched only to demo orders inside `dispatchOrder` (never intercept eval orders even during a demo rush)
- [x] Multi-UUID probe check in `POST /api/support/ask` (refuses `403` if ANY referenced UUID belongs to another user)
- [x] Graceful `demo-rush` abort + Fastify LIFO `onClose` order fix (eliminated 2 unhandled Redis `Connection is closed.` rejections)
- [x] `.env.example` synced with all 34 keys in `src/config.ts`
- [x] `tests/phase5-security-audit.test.ts` added; full test suite **8/8 files, 43/43 tests, 0 unhandled errors**
- [x] Fresh-clone check & exact public deployment steps documented (live URL: `NOT DEPLOYED`)
