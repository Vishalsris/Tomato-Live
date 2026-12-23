# Tomato Live — Progress

## Phase 1 (Complete — `1c3ffd0`)
- [x] `.gitignore` committed first (`f9e1330`)
- [x] Project setup, Docker Compose (Postgres, Redis `noeviction`, Caddy HTTPS, prod port lockdown, loopback-only override)
- [x] Migrations, schema constraints, seed (demo riders offline)
- [x] Auth (scrypt + HS256 JWT), roles, ownership guards, standard error envelope
- [x] Swagger OpenAPI docs at `/docs`
- [x] Eval actors bulk creation (`EVAL_ENABLED=true`)
- [x] Orders creation with concurrent idempotency, server-side pricing, state machine, `order_events`
- [x] Isolated test DB (`*_test`) & Redis DB (`/1`) with safety abort guards

## Phase 2 (Complete & Verified — 20/20 Runs Passed)
- [x] Cleanup commit `ca4bec7`: `POST /api/eval/actors` returns exact fields (`riders {id, token, capacity}`, `restaurants {id, token}`, `customers {id, token}`)
- [x] Rider locations (`GEOADD`/`ZADD`, speed smoothing, zero DB write/ping) & 60 s offline sweep
- [x] Payments raw-body HMAC webhook (`timingSafeEqual`, 300 s window, rollback on unknown order/wrong amount, duplicate `{duplicate:true}`, `REFUND_PENDING` on cancelled order) + mock `/api/orders/:id/pay`
- [x] BullMQ dispatch worker (`dispatch-order`, `expire-offer`), never dispatching inside HTTP request
- [x] `GET /api/riders/:id/offers`, `POST .../accept`, `POST .../reject`, 30 s default TTL, 5 s default sweeper
- [x] Strict lock order `order -> offer -> rider` in every transaction
- [x] Cooldown after timeout/reject + expanding radius (`DISPATCH_START_RADIUS_KM` -> `DISPATCH_MAX_RADIUS_KM`) + retry round
- [x] Full test suite (4 files, 27 tests) passed **20/20 consecutive runs** against real Postgres, Redis & BullMQ
- [x] `typecheck` and `build` passed; AI usage log updated

## Next (Not Started — Wait for Approval)
- Phase 3: SSE tracking (`/api/orders/:id/track`, Redis pub/sub, ETA, heartbeat), AI support + delay classification, bonus (batching, Redis rate limiting)
- Phase 4: React + Vite + Leaflet mission-control frontend
- Phase 5: Load simulator (`npm run simulate`), `ARCHITECTURE.md`, full end-to-end verification
