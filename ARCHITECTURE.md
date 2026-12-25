# Tomato Live — Architecture

Tomato Live is a single-deployable, modular food-order dispatch and live tracking platform designed for one city (~50,000 orders/day). The API and BullMQ worker are separate modules (`src/api.ts`, `src/worker.ts`) that run in one process by default (`RUN_WORKER=true`) and can be split horizontally by setting `RUN_WORKER=false`.

## System Diagram

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        Web["React + Vite + Leaflet UI"]
        Eval["Eval / Load Simulator"]
        Pay["Mock / External Payment Provider"]
    end

    Caddy["Caddy 2 (HTTPS 80/443, SSE unbuffered)"]

    subgraph App["Tomato Live App (Fastify + TypeScript)"]
        API["API Module (src/api.ts)"]
        Worker["Worker Module (src/worker.ts)"]
        Sweeper["5 s Recovery & Offline Sweeper"]
        PubSub["Shared Pub/Sub Hub (src/redis/pubsub.ts)"]
        Support["AI Support + Delay Rules"]
    end

    subgraph Data["Internal Data Tier (no public ports)"]
        PG[("PostgreSQL 16 (source of truth)")]
        Redis[("Redis 7 (noeviction)")]
    end

    LLM["OpenAI-compatible LLM (optional)"]

    Web --> Caddy
    Eval --> Caddy
    Pay -->|"HMAC X-Signature (raw bytes)"| Caddy
    Caddy --> API

    API -->|"orders, offers, payments, idempotency"| PG
    API -->|"GEOADD, ZADD, rate limit, enqueue"| Redis
    API -->|"SSE snapshot + live stream"| PubSub
    PubSub -->|"SUBSCRIBE order:*:events"| Redis

    Worker -->|"dispatch-order / expire-offer"| Redis
    Worker -->|"lock: order -> offer -> rider"| PG
    Sweeper -->|"expire overdue, recover stuck, prune >60s riders"| PG
    Sweeper --> Redis

    Support -->|"read-only scoped tools"| PG
    Support -->|"optional tool calling"| LLM
```

## Module Boundaries

| Module | Path | Responsibility |
| --- | --- | --- |
| `auth` | `src/modules/auth/` | `scrypt` password hashing, HS256 JWT (`jose`), role/ownership guards, demo logins |
| `orders` | `src/modules/orders/` | Concurrent-safe `Idempotency-Key` creation, DB menu pricing, state machine, `order_events` |
| `locations` | `src/modules/locations/` | Redis `GEOADD riders:geo` + `ZADD riders:lastseen` + EWMA speed hash (zero DB writes per ping) |
| `dispatch` | `src/modules/dispatch/` | BullMQ queues, `GEOSEARCH` candidates, cooldown + expanding radius, batching (`batching.ts`), atomic offer/accept/reject/expire, 5 s sweeper |
| `tracking` | `src/modules/tracking/` | `EtaService` (`haversine * 1.3`, clamped `10–35 km/h`, batched stop detour), multiplexed SSE stream |
| `payments` | `src/modules/payments/` | Raw-body HMAC-SHA256 `timingSafeEqual` verification, 300 s timestamp window, idempotent `payment_events` tx, mock provider |
| `support` | `src/modules/support/` | Rule-based delay classifier (`PAYMENT_PENDING`, `OFFER_TIMEOUTS`, `NO_RIDER`, `PREP_DELAY`, `TRAVEL_DELAY`, `ON_TIME`), scoped tools (`get_order`, `get_order_timeline`, `get_rider_eta`), LLM + template fallback |
| `eval` | `src/modules/eval/` | Bulk `UNNEST` actor creation (`EVAL_ENABLED=true`), ops metrics & integrity counters, capped demo rush (`DEMO_RUSH_ENABLED=true`) |

## Data Model (PostgreSQL)

```mermaid
erDiagram
    users ||--o| restaurants : "1:1 PK/FK"
    users ||--o| riders : "1:1 PK/FK"
    restaurants ||--o{ menu_items : "has"
    users ||--o{ orders : "places (customer_id)"
    restaurants ||--o{ orders : "prepares"
    riders ||--o{ orders : "delivers (nullable)"
    users ||--o{ idempotency_keys : "owns"
    orders ||--o{ order_events : "audit log"
    orders ||--o{ dispatch_offers : "offered via"
    riders ||--o{ dispatch_offers : "receives"
    orders ||--o{ payment_events : "paid via"

    riders {
        uuid id PK
        int capacity "CHECK > 0"
        int active_load "CHECK >= 0"
        int pending_offers "CHECK >= 0"
        boolean is_online "demo riders default false"
        float smoothed_speed_kmh "default 20"
    }
    orders {
        uuid id PK
        uuid customer_id FK
        uuid restaurant_id FK
        uuid rider_id FK
        text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
        text payment_status "PENDING|PAID|REFUND_PENDING|REFUNDED"
        int total_cents "minor units"
        int dispatch_round
    }
    dispatch_offers {
        uuid id PK
        uuid order_id FK
        uuid rider_id FK
        text status "PENDING|ACCEPTED|EXPIRED|REJECTED|CANCELLED"
        boolean is_batched
        timestamptz expires_at "DB now() + TTL"
    }
    idempotency_keys {
        uuid customer_id PK
        text key PK
        text request_hash
        jsonb response_body
    }
    payment_events {
        text id PK "unique webhook event id"
        uuid order_id FK
        int amount_cents
    }
```

### Critical Database Invariants

1. **Rider capacity**: `CONSTRAINT riders_total_load_check CHECK (active_load + pending_offers <= capacity)`.
2. **One active offer per order**: partial unique index `idx_dispatch_offers_one_pending_per_order ON dispatch_offers (order_id) WHERE status = 'PENDING'`.
3. **Global lock order**: every mutating transaction locks rows strictly in the order **`order -> offer -> rider`**.
   - `acceptOffer`, `rejectOffer`, and `expireOffer` read `order_id` unlocked first, then lock `order FOR UPDATE`, then lock and re-check `offer FOR UPDATE`, then lock `rider FOR UPDATE`.
   - `cancelOrderLocked` locks `order FOR UPDATE` first and queries pending offers only after holding the order lock.
4. **Idempotent payments**: `payment_events.id` is inserted inside the same transaction as updating `orders.payment_status`. Unknown orders (`404`) and amount mismatches (`400`) roll back the event ID so corrected retries succeed.
5. **Concurrent order idempotency**: `INSERT INTO idempotency_keys ... ON CONFLICT (customer_id, key) DO NOTHING` inside the order-creation transaction prevents duplicate orders under parallel bursts while returning `409` on request-hash mismatch.

## Redis Keyspace (`maxmemory-policy noeviction`)

| Key / Channel | Type | Purpose |
| --- | --- | --- |
| `riders:geo` | GEO (ZSET) | Live rider coordinates queried via `GEOSEARCH` |
| `riders:lastseen` | ZSET | Unix ms score; silent riders (> 60 s) swept and ignored by dispatch |
| `rider:meta:<id>` | HASH | Latest `lat`, `lng`, `ts`, smoothed clamped `speed_kmh` |
| `order:<id>:events` | Pub/Sub | Multiplexed SSE events (`status`, `rider_location`, `eta`) |
| `ops:events` | Pub/Sub | City-wide ops dashboard stream (offer pulses, status changes) |
| `ratelimit:<scope>:<id>` | STRING (TTL) | Atomic Lua `INCR` + `PEXPIRE` limiter on login, support, public routes |
| `bull:dispatch-order:*` | BullMQ | Asynchronous dispatch queue (never runs inside HTTP request) |
| `bull:expire-offer:*` | BullMQ | Delayed offer expiry jobs (`jobId: expire-<offerId>`) |

## Key Design Trade-offs

- **PostgreSQL as source of truth, Redis for ephemeral velocity**: Rider GPS pings never touch Postgres (avoiding write amplification at 50k orders/day), while all money, capacity, offer states, and transitions remain ACID-enforced in Postgres.
- **Modular monolith + separate worker module**: Minimizes deployment complexity (single container image) while preserving clean async queue boundaries (`RUN_WORKER=false` splits API and worker without code changes).
- **`order -> offer -> rider` lock order**: Requires one tiny unlocked `SELECT order_id FROM dispatch_offers` lookup on accept/expire/reject, in exchange for completely eliminating deadlocks against `cancel` and `dispatchOrder`.
- **Rate limiting exclusions**: Rate limits protect `/api/auth/login`, `/api/auth/register`, `/api/support/ask`, and public catalog endpoints, while intentionally exempting `/api/riders/*`, `/api/orders/*`, `/api/eval/*`, and `/api/payments/webhook` so high-rate rider pings and eval graders never hit `429`.
- **Demo rider isolation**: Seeded demo riders stay `is_online = false` and absent from Redis GEO/lastseen unless a capped demo rush (`DEMO_RUSH_ENABLED=true`) explicitly activates them — guaranteeing demo data never intercepts eval orders.
- **Template fallback for AI support**: When `LLM_API_KEY` is unset, errors, or times out, `/api/support/ask` runs the exact same user-scoped read-only tools and renders a deterministic response, guaranteeing factual status/ETA responses with zero hallucinated states.
- **Batching heuristics**: Limits each rider route to at most 2 orders, prefers idle riders first, enforces close pickups (`<= 1.5 km`) and `< 5 min` detour for the first customer, and surfaces `batched_stop_detour_minutes` in live ETA calculations.
