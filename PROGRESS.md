# Tomato Live — Progress

## Phase 1 (Complete — `1c3ffd0`)
- [x] `.gitignore`, Docker Compose lockdown, migrations, seed, auth, `/docs`, eval actors, orders & state machine, isolated test DB/Redis

## Phase 2 (Complete — `ca4bec7`, `14b0750`)
- [x] Exact `/api/eval/actors` fields, locations & 60 s offline sweep, raw-body HMAC payments webhook & mock `/pay`, BullMQ dispatch (`order -> offer -> rider`), offers/accept/reject, 30 s TTL, 5 s sweeper, 20/20 test runs passed

## Phase 3 (Complete — `b548eba`, `d796519`, `3209da4`, `799fcc7`)
- [x] Public API load simulator, Redis pub/sub + ETA + SSE tracking (`34/34` tests), AI support with exact tool names + template fallback + delay classifier, Docker Compose + Caddy HTTPS verified (`p95 READY->offer = 43.8 ms`)

## Phase 4 (In Progress)
- [x] Step 1: Extended-drain simulator (`--drain-sec=150`): **`300/300` assigned & delivered, `0` unassigned, `0` stuck, `0` double assignments, `0` capacity breaches, `0` errors**
- [x] Step 2: `ARCHITECTURE.md` written matching codebase
- [x] Step 3 (`f6024aa`): Order batching + atomic Lua Redis rate limiting (`tests/phase4-bonus.test.ts` passed)
- [x] Step 4a: React + Vite + Leaflet "mission control" frontend (`Login`, `Customer`, `Restaurant`, `Rider`, `Ops`), one-click demo logins (`/api/demo/accounts`, `/api/auth/demo-login`), `/api/riders/:id/offers/details`, `/api/ops/overview`, `/api/ops/stream`, capped `/api/ops/demo-rush`, static SPA serving via `@fastify/static`; built cleanly (`dist/public`)
- [ ] Step 4b: Verify all screens at phone (`390x844`) & desktop (`1440x900`) widths with screenshots
- [ ] Step 5: Re-run full tests & simulator, update `README.md` & AI usage log, commit & stop
