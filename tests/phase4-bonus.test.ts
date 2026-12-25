import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_KEYS } from '../src/redis/client.js';
import { evaluateBatchDetour } from '../src/modules/dispatch/batching.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

describe('Phase 4 Bonus: Batching & Redis Rate Limiting', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext({
      RATE_LIMIT_WINDOW_MS: '5000',
      RATE_LIMIT_LOGIN_MAX: '3',
      RATE_LIMIT_SUPPORT_MAX: '2',
      RATE_LIMIT_PUBLIC_MAX: '4',
      BATCH_MAX_PICKUP_KM: '1.5',
      BATCH_MAX_DETOUR_MINUTES: '5',
    });
  });

  beforeEach(async () => {
    await resetTestData(ctx.db, ctx.redis, ctx.built);
  });

  afterAll(async () => {
    await destroyTestContext(ctx);
  });

  async function spawnActors(riders: number, restaurants: number, customers: number, capacity = 2) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders,
        restaurants,
        customers,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: capacity,
      },
    });
    return res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  it('batches a 2nd order when pickups are close and detour < 5 min, and updates ETA with batched stop detour', async () => {
    const actors = await spawnActors(1, 2, 1, 2);
    const rider = actors.riders[0];
    const [rest1, rest2] = actors.restaurants;

    // Place both restaurants close (~0.45 km apart) with rest2 slightly off-axis so added detour is > 0 and < 5 min
    await ctx.db.query(`UPDATE restaurants SET lat = 12.9716, lng = 77.5946 WHERE id = $1`, [rest1.id]);
    await ctx.db.query(`UPDATE restaurants SET lat = 12.9722, lng = 77.5988 WHERE id = $1`, [rest2.id]);
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, 77.5948, 12.9718, rider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now(), rider.id);
    await ctx.redis.hset(REDIS_KEYS.riderMeta(rider.id), {
      lat: '12.9718',
      lng: '77.5948',
      ts: String(Date.now()),
      speed_kmh: '20',
    });

    // Order 1 already assigned (active_load = 1)
    const order1 = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, rider_id, status, payment_status, total_cents, items_json, delivery_lat, delivery_lng, ready_at, assigned_at)
       VALUES ($1, $2, $3, $4, 'READY', 'PAID', 1000, '[]'::jsonb, 12.980, 77.600, now(), now())`,
      [order1, actors.customers[0].id, rest1.id, rider.id],
    );
    await ctx.db.query(`UPDATE riders SET active_load = 1, pending_offers = 0 WHERE id = $1`, [rider.id]);

    // Order 2 ready at nearby rest2
    const order2 = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, items_json, delivery_lat, delivery_lng, ready_at)
       VALUES ($1, $2, $3, 'READY', 'PAID', 1200, '[]'::jsonb, 12.982, 77.602, now())`,
      [order2, actors.customers[0].id, rest2.id],
    );

    const dispatchRes = await ctx.built.dispatchService.dispatchOrder(order2, 0);
    expect(dispatchRes.created).toBe(true);
    expect(dispatchRes.rider_id).toBe(rider.id);
    expect(dispatchRes.is_batched).toBe(true);
    expect(dispatchRes.detour_minutes).toBeLessThan(5);

    const offerRow = await ctx.db.query<{ is_batched: boolean }>(
      `SELECT is_batched FROM dispatch_offers WHERE id = $1`,
      [dispatchRes.offer_id],
    );
    expect(offerRow.rows[0].is_batched).toBe(true);

    // Accept the batched offer and confirm EtaService includes batched_stop_detour_minutes > 0
    const acc = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${dispatchRes.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(acc.statusCode).toBe(200);

    const eta1 = await ctx.built.etaService.computeOrderEta(order1);
    expect(eta1).not.toBeNull();
    expect(eta1!.breakdown.batched_stop_detour_minutes).toBeGreaterThan(0);
  });

  it('refuses batching when pickups are far apart or detour >= 5 minutes', async () => {
    // Pure geometry check for detour >= 5 min
    const farCheck = evaluateBatchDetour({
      activeOrderStatus: 'PICKED_UP',
      activeRestaurant: { lat: 12.9716, lng: 77.5946 },
      activeCustomer: { lat: 12.98, lng: 77.6 },
      newRestaurant: { lat: 12.995, lng: 77.62 },
      riderLocation: { lat: 12.972, lng: 77.595 },
      speedKmh: 20,
      maxPickupKm: 1.5,
      maxDetourMinutes: 5,
    });
    expect(farCheck.eligible).toBe(false);
    expect(farCheck.reason).toBe('PICKUP_TOO_FAR');

    const detourCheck = evaluateBatchDetour({
      activeOrderStatus: 'PICKED_UP',
      activeRestaurant: { lat: 12.9716, lng: 77.5946 },
      activeCustomer: { lat: 12.972, lng: 77.595 },
      newRestaurant: { lat: 12.981, lng: 77.595 }, // ~1.0 km away, but forces out-and-back (> 5 min at 20 km/h)
      riderLocation: { lat: 12.9716, lng: 77.5946 },
      speedKmh: 20,
      maxPickupKm: 1.5,
      maxDetourMinutes: 5,
    });
    expect(detourCheck.eligible).toBe(false);
    expect(detourCheck.reason).toBe('DETOUR_TOO_HIGH');
    expect(detourCheck.detour_minutes).toBeGreaterThanOrEqual(5);

    // End-to-end dispatch skips busy rider when rest2 is too far (> 1.5 km)
    const actors = await spawnActors(1, 2, 1, 2);
    const rider = actors.riders[0];
    const [rest1, rest2] = actors.restaurants;

    await ctx.db.query(`UPDATE restaurants SET lat = 12.9716, lng = 77.5946 WHERE id = $1`, [rest1.id]);
    await ctx.db.query(`UPDATE restaurants SET lat = 13.0050, lng = 77.6200 WHERE id = $1`, [rest2.id]);
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, 77.619, 13.004, rider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now(), rider.id);

    const order1 = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, rider_id, status, payment_status, total_cents, items_json, delivery_lat, delivery_lng, ready_at, assigned_at)
       VALUES ($1, $2, $3, $4, 'PICKED_UP', 'PAID', 1000, '[]'::jsonb, 12.972, 77.595, now(), now())`,
      [order1, actors.customers[0].id, rest1.id, rider.id],
    );
    await ctx.db.query(`UPDATE riders SET active_load = 1, pending_offers = 0 WHERE id = $1`, [rider.id]);

    const order2 = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, items_json, delivery_lat, delivery_lng, ready_at)
       VALUES ($1, $2, $3, 'READY', 'PAID', 1000, '[]'::jsonb, 13.01, 77.62, now())`,
      [order2, actors.customers[0].id, rest2.id],
    );

    const res = await ctx.built.dispatchService.dispatchOrder(order2, 0);
    expect(res.created).toBe(false);
    expect(res.reason).toBe('ALL_CANDIDATES_AT_CAPACITY');
  });

  it('prefers an idle rider over a busy rider even if the busy rider is closer', async () => {
    const actors = await spawnActors(2, 2, 1, 2);
    const [busyRider, idleRider] = actors.riders;
    const [rest1, rest2] = actors.restaurants;

    await ctx.db.query(`UPDATE restaurants SET lat = 12.9716, lng = 77.5946 WHERE id = $1`, [rest1.id]);
    await ctx.db.query(`UPDATE restaurants SET lat = 12.9720, lng = 77.5950 WHERE id = $1`, [rest2.id]);
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, 77.5950, 12.9720, busyRider.id); // 0 km
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, 77.6000, 12.9750, idleRider.id); // ~0.6 km
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now(), busyRider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now(), idleRider.id);

    const order1 = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, rider_id, status, payment_status, total_cents, items_json, delivery_lat, delivery_lng, ready_at, assigned_at)
       VALUES ($1, $2, $3, $4, 'READY', 'PAID', 1000, '[]'::jsonb, 12.975, 77.60, now(), now())`,
      [order1, actors.customers[0].id, rest1.id, busyRider.id],
    );
    await ctx.db.query(`UPDATE riders SET active_load = 1 WHERE id = $1`, [busyRider.id]);

    const order2 = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, items_json, delivery_lat, delivery_lng, ready_at)
       VALUES ($1, $2, $3, 'READY', 'PAID', 1000, '[]'::jsonb, 12.976, 77.601, now())`,
      [order2, actors.customers[0].id, rest2.id],
    );

    const res = await ctx.built.dispatchService.dispatchOrder(order2, 0);
    expect(res.created).toBe(true);
    expect(res.rider_id).toBe(idleRider.id);
    expect(res.is_batched).toBe(false);
  });

  it('rate limits login, support, and public routes with 429 while never blocking eval/rider/order routes', async () => {
    // 1. Login limit = 3
    for (let i = 0; i < 3; i++) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'nobody@example.com', password: 'wrong' },
      });
      expect(r.statusCode).toBe(401);
    }
    const blockedLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'nobody@example.com', password: 'wrong' },
    });
    expect(blockedLogin.statusCode).toBe(429);
    expect(blockedLogin.json().error.code).toBe('RATE_LIMITED');
    expect(blockedLogin.headers['retry-after']).toBeDefined();

    // 2. Public route limit = 4
    for (let i = 0; i < 4; i++) {
      const r = await ctx.app.inject({ method: 'GET', url: '/api/restaurants' });
      expect(r.statusCode).toBe(200);
    }
    const blockedPublic = await ctx.app.inject({ method: 'GET', url: '/api/restaurants' });
    expect(blockedPublic.statusCode).toBe(429);

    // 3. Support route limit = 2
    const actors = await spawnActors(1, 1, 1, 2);
    for (let i = 0; i < 2; i++) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/api/support/ask',
        headers: { authorization: `Bearer ${actors.customers[0].token}` },
        payload: { question: 'Hello?' },
      });
      expect(r.statusCode).toBe(200);
    }
    const blockedSupport = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { question: 'Again?' },
    });
    expect(blockedSupport.statusCode).toBe(429);

    // 4. Eval / rider location / order routes are NEVER rate limited even under burst
    for (let i = 0; i < 10; i++) {
      const ping = await ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${actors.riders[0].id}/location`,
        headers: { authorization: `Bearer ${actors.riders[0].token}` },
        payload: { lat: 12.9716 + i * 0.0001, lng: 77.5946 },
      });
      expect(ping.statusCode).toBe(200);

      const offers = await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${actors.riders[0].id}/offers`,
        headers: { authorization: `Bearer ${actors.riders[0].token}` },
      });
      expect(offers.statusCode).toBe(200);
    }
  });
});
