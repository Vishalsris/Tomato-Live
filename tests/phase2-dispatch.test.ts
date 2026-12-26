import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_IDS } from '../src/db/seed.js';
import { REDIS_KEYS } from '../src/redis/client.js';
import { DispatchService } from '../src/modules/dispatch/dispatch.service.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 4000, intervalMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Phase 2: BullMQ Dispatch, Concurrency, Expiry, Sweeper & Capacity', () => {
  let ctx: TestContext;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await createTestContext(
      {
        DISPATCH_OFFER_TTL_MS: '350',
        DISPATCH_RETRY_COOLDOWN_MS: '5000',
        DISPATCH_START_RADIUS_KM: '3',
        DISPATCH_MAX_RADIUS_KM: '20',
        DISPATCH_SWEEPER_INTERVAL_MS: '60000', // invoked manually in sweeper test for determinism
        DISPATCH_NO_RIDER_BASE_DELAY_MS: '150',
        DISPATCH_MAX_BACKOFF_MS: '400',
        RIDER_STALE_SECONDS: '60',
      },
      { startWorker: true },
    );
    adminToken = await ctx.built.authService.signToken({
      id: DEMO_IDS.admin,
      role: 'admin',
      name: 'Admin',
      email: 'admin@tomatolive.internal',
      isDemo: false,
    });
  });

  beforeEach(async () => {
    await resetTestData(ctx.db, ctx.redis, ctx.built);
  });

  afterAll(async () => {
    await destroyTestContext(ctx);
  });

  async function spawnActors(riders: number, restaurants: number, customers: number, riderCapacity = 2) {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders,
        restaurants,
        customers,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: riderCapacity,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  async function createPaidReadyOrder(
    customerToken: string,
    restaurantId: string,
    restaurantToken: string,
  ): Promise<string> {
    const orderRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        restaurant_id: restaurantId,
        items: [{ name: 'Masala Dosa', quantity: 1, price: 12 }],
      },
    });
    expect(orderRes.statusCode).toBe(201);
    const orderId = orderRes.json().id as string;

    const payRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/pay`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(payRes.statusCode).toBe(200);

    const acc = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acc.statusCode).toBe(200);

    const rdy = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(rdy.statusCode).toBe(200);

    return orderId;
  }

  async function createDirectReadyOrder(customerId: string, restaurantId: string): Promise<string> {
    const orderId = randomUUID();
    await ctx.db.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, payment_status, total_cents, currency,
         items_json, delivery_lat, delivery_lng, ready_at, dispatch_enqueued_at
       ) VALUES ($1, $2, $3, 'READY', 'PAID', 1000, 'INR', '[]'::jsonb, 12.972, 77.595, now(), now())`,
      [orderId, customerId, restaurantId],
    );
    return orderId;
  }

  it('50 parallel accepts of one offer assign the order exactly once', async () => {
    const actors = await spawnActors(1, 1, 1, 2);
    const rider = actors.riders[0];
    const orderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);

    const offerId = randomUUID();
    await ctx.db.query(`UPDATE riders SET pending_offers = 1 WHERE id = $1`, [rider.id]);
    await ctx.db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, 0.4, now() + interval '30 seconds')`,
      [offerId, orderId, rider.id],
    );

    // Contract check on GET /api/riders/:id/offers
    const offersRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(offersRes.statusCode).toBe(200);
    expect(offersRes.json()).toEqual({
      offers: [{ offer_id: offerId, order_id: orderId }],
    });

    // Cross-user access denied
    const otherCust = await ctx.app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    expect(otherCust.statusCode).toBe(403);

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ),
    );

    for (const r of results) {
      expect(r.statusCode).toBe(200);
      expect(r.json().status).toBe('ACCEPTED');
      expect(r.json().order_id).toBe(orderId);
    }

    const orderRow = await ctx.db.query<{ rider_id: string }>(`SELECT rider_id FROM orders WHERE id = $1`, [orderId]);
    expect(orderRow.rows[0].rider_id).toBe(rider.id);

    const riderRow = await ctx.db.query<{ active_load: number; pending_offers: number }>(
      `SELECT active_load, pending_offers FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderRow.rows[0]).toEqual({ active_load: 1, pending_offers: 0 });

    const assignedEvents = await ctx.db.query(
      `SELECT * FROM order_events WHERE order_id = $1 AND event_type = 'RIDER_ASSIGNED'`,
      [orderId],
    );
    expect(assignedEvents.rowCount).toBe(1);
  });

  it('a capacity-2 rider with 10 parallel accepts for 10 orders gets at most 2', async () => {
    const actors = await spawnActors(1, 1, 1, 2);
    const rider = actors.riders[0];
    const orderIds: string[] = [];
    const offerIds: string[] = [];

    // Reserve the rider's 2 capacity slots and create 10 competing pending offers
    await ctx.db.query(`UPDATE riders SET pending_offers = 2, active_load = 0 WHERE id = $1`, [rider.id]);

    for (let i = 0; i < 10; i++) {
      const orderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
      const offerId = randomUUID();
      await ctx.db.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
         VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() + interval '30 seconds')`,
        [offerId, orderId, rider.id],
      );
      orderIds.push(orderId);
      offerIds.push(offerId);
    }

    const responses = await Promise.all(
      offerIds.map((offerId) =>
        ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ),
    );

    const winners = responses.filter((r) => r.statusCode === 200);
    const conflicts = responses.filter((r) => r.statusCode === 409);

    expect(winners.length).toBe(2);
    expect(conflicts.length).toBe(8);
    for (const c of conflicts) {
      expect(c.json().error.code).toBe('AT_CAPACITY');
    }

    const riderRow = await ctx.db.query<{ active_load: number; pending_offers: number; capacity: number }>(
      `SELECT active_load, pending_offers, capacity FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(riderRow.rows[0].active_load).toBe(2);
    expect(riderRow.rows[0].pending_offers).toBe(0);
    expect(riderRow.rows[0].active_load + riderRow.rows[0].pending_offers).toBeLessThanOrEqual(
      riderRow.rows[0].capacity,
    );

    const assignedOrders = await ctx.db.query(
      `SELECT COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) AND rider_id = $2`,
      [orderIds, rider.id],
    );
    expect(assignedOrders.rows[0].cnt).toBe(2);
  });

  it('returns 409 OFFER_EXPIRED when accepting after expiry even if the expiry job has not run', async () => {
    const actors = await spawnActors(1, 1, 1, 2);
    const rider = actors.riders[0];
    const orderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
    const offerId = randomUUID();

    await ctx.db.query(`UPDATE riders SET pending_offers = 1 WHERE id = $1`, [rider.id]);
    await ctx.db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() - interval '1 second')`,
      [offerId, orderId, rider.id],
    );

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OFFER_EXPIRED');

    const orderRow = await ctx.db.query<{ rider_id: string | null }>(`SELECT rider_id FROM orders WHERE id = $1`, [
      orderId,
    ]);
    expect(orderRow.rows[0].rider_id).toBeNull();
  });

  it('handles accept racing expiry and accept racing cancel with zero deadlocks and exact slot accounting', async () => {
    const actors = await spawnActors(1, 1, 1, 2);
    const rider = actors.riders[0];

    // Race 1: Accept vs Expire
    const order1 = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
    const offer1 = randomUUID();
    await ctx.db.query(`UPDATE riders SET pending_offers = 1, active_load = 0 WHERE id = $1`, [rider.id]);
    await ctx.db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() - interval '5 milliseconds')`,
      [offer1, order1, rider.id],
    );

    await Promise.all([
      ctx.app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offer1}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      }),
      ctx.built.dispatchService.expireOffer(offer1),
    ]);

    const r1 = await ctx.db.query<{ active_load: number; pending_offers: number }>(
      `SELECT active_load, pending_offers FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(r1.rows[0].active_load).toBe(0);
    expect(r1.rows[0].pending_offers).toBe(0);

    // Race 1b: Live accept vs expire right at the expiry boundary across 5 orders
    for (let i = 0; i < 5; i++) {
      await ctx.db.query(`UPDATE riders SET pending_offers = 1, active_load = 0 WHERE id = $1`, [rider.id]);
      const boundaryOrder = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
      const boundaryOffer = randomUUID();
      await ctx.db.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
         VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() + interval '15 milliseconds')`,
        [boundaryOffer, boundaryOrder, rider.id],
      );
      await new Promise((r) => setTimeout(r, 12));

      const [acceptRes] = await Promise.all([
        ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${boundaryOffer}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
        ctx.built.dispatchService.expireOffer(boundaryOffer),
      ]);

      expect([200, 409]).toContain(acceptRes.statusCode);
      const offerRow = await ctx.db.query<{ status: string }>(
        `SELECT status FROM dispatch_offers WHERE id = $1`,
        [boundaryOffer],
      );
      const orderRow = await ctx.db.query<{ rider_id: string | null }>(
        `SELECT rider_id FROM orders WHERE id = $1`,
        [boundaryOrder],
      );
      const rRow = await ctx.db.query<{ active_load: number; pending_offers: number }>(
        `SELECT active_load, pending_offers FROM riders WHERE id = $1`,
        [rider.id],
      );

      if (acceptRes.statusCode === 200) {
        expect(offerRow.rows[0].status).toBe('ACCEPTED');
        expect(orderRow.rows[0].rider_id).toBe(rider.id);
        expect(rRow.rows[0]).toEqual({ active_load: 1, pending_offers: 0 });
      } else {
        expect(acceptRes.json().error.code).toBe('OFFER_EXPIRED');
        expect(orderRow.rows[0].rider_id).toBeNull();
        expect(rRow.rows[0].active_load).toBe(0);
        // If expire won the race, pending_offers is 0; if accept saw DB expiry before expireOffer ran, expireOffer may still have run before/after
        expect(['PENDING', 'EXPIRED']).toContain(offerRow.rows[0].status);
        if (offerRow.rows[0].status === 'EXPIRED') {
          expect(rRow.rows[0].pending_offers).toBe(0);
        }
      }
    }

    // Race 2: Accept vs Cancel across 10 fresh orders
    for (let i = 0; i < 10; i++) {
      await ctx.db.query(`UPDATE riders SET pending_offers = 1, active_load = 0 WHERE id = $1`, [rider.id]);
      const orderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
      const offerId = randomUUID();
      await ctx.db.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
         VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() + interval '30 seconds')`,
        [offerId, orderId, rider.id],
      );

      const [acceptRes, cancelRes] = await Promise.all([
        ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
        ctx.app.inject({
          method: 'POST',
          url: `/api/orders/${orderId}/status`,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { status: 'CANCELLED', reason: 'race_test' },
        }),
      ]);

      expect(cancelRes.statusCode).toBe(200);
      expect([200, 409]).toContain(acceptRes.statusCode);

      const ord = await ctx.db.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1`,
        [orderId],
      );
      expect(ord.rows[0].status).toBe('CANCELLED');
      expect(ord.rows[0].rider_id).toBeNull();

      const pend = await ctx.db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
      expect(pend.rows[0].cnt).toBe(0);

      const rRow = await ctx.db.query<{ active_load: number; pending_offers: number }>(
        `SELECT active_load, pending_offers FROM riders WHERE id = $1`,
        [rider.id],
      );
      expect(rRow.rows[0]).toEqual({ active_load: 0, pending_offers: 0 });
    }
  });

  it('two workers dispatching the same order create only one pending offer', async () => {
    const actors = await spawnActors(3, 1, 1, 2);
    const orderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);

    const secondDispatcher = new DispatchService(
      ctx.db,
      ctx.redis,
      ctx.built.locationsService,
      ctx.built.dispatchQueues,
      {
        startRadiusKm: 3,
        maxRadiusKm: 20,
        offerTtlMs: 30_000,
        retryCooldownMs: 30_000,
        riderStaleMs: 60_000,
        noRiderBaseDelayMs: 500,
        maxBackoffMs: 2000,
      },
    );

    const [res1, res2] = await Promise.all([
      ctx.built.dispatchService.dispatchOrder(orderId, 0),
      secondDispatcher.dispatchOrder(orderId, 0),
    ]);

    const createdCount = [res1, res2].filter((r) => r.created).length;
    expect(createdCount).toBe(1);

    const pendingOffers = await ctx.db.query<{ rider_id: string }>(
      `SELECT rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    expect(pendingOffers.rowCount).toBe(1);

    const totalReserved = await ctx.db.query<{ sum: number }>(
      `SELECT COALESCE(SUM(pending_offers), 0)::int AS sum FROM riders`,
    );
    expect(totalReserved.rows[0].sum).toBe(1);
  });

  it('moves a timed-out offer to the next rider via BullMQ delayed expiry job and enforces cooldown', async () => {
    const actors = await spawnActors(2, 1, 1, 2);
    const orderId = await createPaidReadyOrder(
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
    );

    // Wait for first offer to be created by the BullMQ worker
    const firstOffer = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
      return r.rows[0] ?? null;
    });

    // Do NOT accept it; let the delayed expire-offer job (350ms) expire it and dispatch to rider 2
    const secondOffer = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND id <> $2`,
        [orderId, firstOffer.id],
      );
      return r.rows[0] ?? null;
    }, 5000);

    expect(secondOffer.rider_id).not.toBe(firstOffer.rider_id);

    const expiredRow = await ctx.db.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE id = $1`,
      [firstOffer.id],
    );
    expect(expiredRow.rows[0].status).toBe('EXPIRED');

    const firstRider = await ctx.db.query<{ pending_offers: number }>(
      `SELECT pending_offers FROM riders WHERE id = $1`,
      [firstOffer.rider_id],
    );
    expect(firstRider.rows[0].pending_offers).toBe(0);
  });

  it('rejects an offer, enforces ownership, releases capacity, and re-dispatches to the next rider with cooldown', async () => {
    const actors = await spawnActors(2, 1, 1, 2);
    const orderId = await createPaidReadyOrder(
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
    );

    const firstOffer = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
      return r.rows[0] ?? null;
    });

    const firstRider = actors.riders.find((r) => r.id === firstOffer.rider_id)!;
    const otherRider = actors.riders.find((r) => r.id !== firstOffer.rider_id)!;

    // Cross-rider reject denied
    const crossReject = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${firstRider.id}/offers/${firstOffer.id}/reject`,
      headers: { authorization: `Bearer ${otherRider.token}` },
    });
    expect(crossReject.statusCode).toBe(403);

    // Owner rejects
    const rejRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${firstRider.id}/offers/${firstOffer.id}/reject`,
      headers: { authorization: `Bearer ${firstRider.token}` },
    });
    expect(rejRes.statusCode).toBe(200);
    expect(rejRes.json()).toEqual({
      offer_id: firstOffer.id,
      order_id: orderId,
      status: 'REJECTED',
      rider_id: firstRider.id,
    });

    // Repeated reject is idempotent
    const rejRepeat = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${firstRider.id}/offers/${firstOffer.id}/reject`,
      headers: { authorization: `Bearer ${firstRider.token}` },
    });
    expect(rejRepeat.statusCode).toBe(200);
    expect(rejRepeat.json().status).toBe('REJECTED');

    // First rider capacity released immediately
    const rRow = await ctx.db.query<{ pending_offers: number; active_load: number }>(
      `SELECT pending_offers, active_load FROM riders WHERE id = $1`,
      [firstRider.id],
    );
    expect(rRow.rows[0]).toEqual({ pending_offers: 0, active_load: 0 });

    // Order is re-dispatched to the other rider (not firstRider due to cooldown)
    const secondOffer = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string; rider_id: string }>(
        `SELECT id, rider_id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND id <> $2`,
        [orderId, firstOffer.id],
      );
      return r.rows[0] ?? null;
    }, 4000);
    expect(secondOffer.rider_id).toBe(otherRider.id);
  });

  it('recovers a lost BullMQ dispatch job and overdue offer via the sweeper', async () => {
    const actors = await spawnActors(1, 1, 1, 2);
    const rider = actors.riders[0];

    // 1. Stuck READY order with no BullMQ job enqueued
    const stuckOrderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
    const sweep1 = await ctx.built.dispatchService.sweepOnce();
    expect(sweep1.stuck_orders_recovered).toBeGreaterThanOrEqual(1);

    const recoveredOffer = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string }>(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [stuckOrderId],
      );
      return r.rows[0] ?? null;
    });
    expect(recoveredOffer.id).toBeDefined();

    // 2. Overdue PENDING offer whose delayed job was lost
    const overdueOrderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
    const overdueOfferId = randomUUID();
    await ctx.db.query(`UPDATE riders SET pending_offers = pending_offers + 1 WHERE id = $1`, [rider.id]);
    await ctx.db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() - interval '2 seconds')`,
      [overdueOfferId, overdueOrderId, rider.id],
    );

    const sweep2 = await ctx.built.dispatchService.sweepOnce();
    expect(sweep2.offers_expired).toBeGreaterThanOrEqual(1);

    const expRow = await ctx.db.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE id = $1`,
      [overdueOfferId],
    );
    expect(expRow.rows[0].status).toBe('EXPIRED');
  });

  it('gives no offers to a rider silent for 60s', async () => {
    const actors = await spawnActors(2, 1, 1, 2);
    const [silentRider, activeRider] = actors.riders;

    // Force silentRider to be very close, but last seen 61 seconds ago
    const restRow = await ctx.db.query<{ lat: number; lng: number }>(
      `SELECT lat, lng FROM restaurants WHERE id = $1`,
      [actors.restaurants[0].id],
    );
    const { lat, lng } = restRow.rows[0];
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, lng, lat, silentRider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now() - 61_000, silentRider.id);

    // Ensure activeRider is fresh
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, lng + 0.005, lat + 0.005, activeRider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now(), activeRider.id);

    const orderId = await createDirectReadyOrder(actors.customers[0].id, actors.restaurants[0].id);
    const res = await ctx.built.dispatchService.dispatchOrder(orderId, 0);
    expect(res.created).toBe(true);
    expect(res.rider_id).toBe(activeRider.id);
  });

  it('releases capacity exactly once on DELIVERED and on CANCELLED', async () => {
    const actors = await spawnActors(1, 1, 1, 2);
    const rider = actors.riders[0];

    // Path A: DELIVERED
    const orderA = await createPaidReadyOrder(
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
    );
    const offerA = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string }>(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderA],
      );
      return r.rows[0] ?? null;
    });
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerA.id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/orders/${orderA}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'PICKED_UP' },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/orders/${orderA}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'DELIVERED' },
        })
      ).statusCode,
    ).toBe(200);

    // Second DELIVERED fails 409 and does not decrement again
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/orders/${orderA}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'DELIVERED' },
        })
      ).statusCode,
    ).toBe(409);

    let rRow = await ctx.db.query<{ active_load: number; pending_offers: number }>(
      `SELECT active_load, pending_offers FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(rRow.rows[0]).toEqual({ active_load: 0, pending_offers: 0 });

    // Path B: CANCELLED after assignment
    const orderB = await createPaidReadyOrder(
      actors.customers[0].token,
      actors.restaurants[0].id,
      actors.restaurants[0].token,
    );
    const offerB = await waitFor(async () => {
      const r = await ctx.db.query<{ id: string }>(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderB],
      );
      return r.rows[0] ?? null;
    });
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offerB.id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        })
      ).statusCode,
    ).toBe(200);

    const cancel1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderB}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED', reason: 'customer_request' },
    });
    expect(cancel1.statusCode).toBe(200);
    expect(cancel1.json().payment_status).toBe('REFUND_PENDING');

    const cancel2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderB}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED', reason: 'duplicate_cancel' },
    });
    expect(cancel2.statusCode).toBe(409);

    rRow = await ctx.db.query<{ active_load: number; pending_offers: number }>(
      `SELECT active_load, pending_offers FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(rRow.rows[0]).toEqual({ active_load: 0, pending_offers: 0 });
  });
});
