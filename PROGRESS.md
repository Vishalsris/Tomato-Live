# Tomato Live — Progress

## Phase 1 (Complete — `1c3ffd0`)
- [x] `.gitignore`, Docker Compose lockdown, migrations, seed, auth, `/docs`, eval actors, orders & state machine, isolated test DB/Redis

## Phase 2 (Complete — `ca4bec7`, `14b0750`)
- [x] Exact `/api/eval/actors` fields, locations & 60 s offline sweep, raw-body HMAC payments webhook & mock `/pay`, BullMQ dispatch (`order -> offer -> rider`), offers/accept/reject, 30 s TTL, 5 s sweeper, 20/20 test runs passed

## Phase 3 (Complete — `b548eba`, `d796519`, `3209da4`, `799fcc7`)
- [x] Public API load simulator, Redis pub/sub + ETA + SSE tracking (`34/34` tests), AI support with exact tool names + template fallback + delay classifier, Docker Compose + Caddy HTTPS verified (`p95 READY->offer = 43.8 ms`)

## Phase 4 (In Progress)
- [x] Step 1: Extended-drain simulator (`--drain-sec=150`): **`300/300` assigned & delivered, `0` unassigned, `0` stuck, `57/57` late accepts `409`, `0` double assignments, `0` capacity breaches, `0` errors** (`p95 READY->offer = 65.2 ms`)
- [x] Step 2: `ARCHITECTURE.md` written with Mermaid system & ER diagrams, invariants, Redis keyspace, and trade-offs
- [x] Step 3: Order batching (`src/modules/dispatch/batching.ts`, 2 orders max, idle-first, `<= 1.5 km` pickup, `< 5 min` detour, `EtaService` stop detour) + atomic Lua Redis rate limiting (`src/redis/rateLimit.ts`, login/support/public only — never blocks eval/riders/orders/webhooks); `tests/phase4-bonus.test.ts` passed (`4/4`)
- [ ] Step 4: React + Vite + Leaflet "mission control" frontend + ops/demo backend endpoints + static serving + mobile & desktop screenshots
- [ ] Step 5: Re-run full tests & simulator, update `README.md` & AI usage log, commit & stop
