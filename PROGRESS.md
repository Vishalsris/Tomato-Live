# Tomato Live — Progress

## Phase 1 (Complete — `1c3ffd0`)
- [x] `.gitignore`, Docker Compose lockdown, migrations, seed, auth, `/docs`, eval actors, orders & state machine, isolated test DB/Redis

## Phase 2 (Complete — `ca4bec7`, `14b0750`)
- [x] Exact `/api/eval/actors` fields, locations & 60 s offline sweep, raw-body HMAC payments webhook & mock `/pay`, BullMQ dispatch (`order -> offer -> rider`), offers/accept/reject, 30 s TTL, 5 s sweeper, 20/20 test runs passed

## Phase 3 (Complete & Verified)
- [x] Step 1 (`b548eba`): `npm run simulate` (`scripts/simulate.ts`) built & passed full local load test (100 riders, 300 orders / 120 s, 45 s drain): `300/300` orders offered, `p95 READY->offer = 70.2 ms`, `295` delivered, `47/47` late accepts rejected `409`, `0` double assignments, `0` capacity breaches, `0` unexpected errors
- [x] Step 2 (`d796519`): Redis pub/sub multiplexer (`src/redis/pubsub.ts`), ETA service (`src/modules/tracking/eta.service.ts`), SSE tracking (`GET /api/orders/:id/track`) with `snapshot`, `status`, `rider_location`, `eta`, `heartbeat`, owner-or-admin guard, real SSE client test (`28/28` tests passing)
- [x] Step 3 (`3209da4`): Rule-based delay classifier (`src/modules/support/delay.ts`), `POST /api/support/ask` (exact tool names: `get_order`, `get_order_timeline`, `get_rider_eta`, template fallback for no key/timeout, user scoping, never invents status), admin `GET /api/orders/:id/delay` (`34/34` tests passing)
- [x] Step 4: Fixed Docker image `schema.sql` path (`./dist/db/schema.sql`), excluded SSE routes from Caddy gzip/zstd buffering, added `app` healthcheck, verified 4-service Compose stack (`postgres`, `redis noeviction`, `app`, `caddy`) on HTTPS `https://localhost`, and ran full 100-rider/300-order simulator through Caddy HTTPS (`300/300` offered, `p95 READY->offer = 43.8 ms`, `299` delivered, `53/53` late accepts rejected `409`, `0` double assignments, `0` capacity breaches, `0` errors)

## Next (Not Started — Wait for Approval)
- Bonus: Batching & Redis rate limiting
- Frontend: React + Vite + Leaflet mission-control UI
- `ARCHITECTURE.md` (Mermaid diagram, data model, trade-offs)
- Remote VPS/domain deployment (user steps documented in `README.md`)
