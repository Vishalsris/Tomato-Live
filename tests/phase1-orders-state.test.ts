import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_IDS } from '../src/db/seed.js';
import { withTransaction } from '../src/db/pool.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

describe('Phase 1: Orders, Pricing, Idempotency & State Machine', () => {
  let ctx: TestContext;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await createTestContext();
    adminToken = await ctx.built.authService.signToken({
      id: DEMO_IDS.admin,
      role: 'admin',
      name: 'Admin',
      email: 'admin@tomatolive.internal',
      isDemo: false,
    });
  });

  beforeEach(async () => {
    await resetTestData(ctx.db, ctx.redis);
  });

  afterAll(async () => {
    await destroyTestContext(ctx);
  });

  async function createEvalActors() {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  it('computes total from database menu prices and ignores client-sent total', async () => {
    const actors = await createEvalActors();
    const customerToken = actors.customers[0].token;

    // Seeded menu item Margherita DOP = 399.00 (39900 cents)
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}`, 'idempotency-key': 'menu-order-1' },
      payload: {
        restaurant_id: DEMO_IDS.restaurant1,
        items: [{ menu_item_id: '10000000-0000-4000-8000-000000000101', quantity: 2 }],
        total: 0.01,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.total).toBe(798);
    expect(body.status).toBe('PLACED');

    const dbRow = await ctx.db.query<{ total_cents: number }>(`SELECT total_cents FROM orders WHERE id = $1`, [body.id]);
    expect(dbRow.rows[0].total_cents).toBe(79800);

    // Rejects inline items for restaurant WITH a menu
    const inlineDenied = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        restaurant_id: DEMO_IDS.restaurant1,
        items: [{ name: 'Fake Pizza', quantity: 1, price: 1 }],
      },
    });
    expect(inlineDenied.statusCode).toBe(400);
    expect(inlineDenied.json().error.code).toBe('MENU_ITEM_REQUIRED');
  });

  it('accepts inline items for eval restaurants without menus and defaults delivery location', async () => {
    const actors = await createEvalActors();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [
          { name: 'Tomato Soup', quantity: 1, price: 10.5 },
          { name: 'Breadsticks', quantity: 2, price: 4.5 },
        ],
        total: 9999, // ignored
      },
    });
    expect(res.statusCode).toBe(201);
    const order = res.json();
    expect(order.total).toBe(19.5);
    expect(typeof order.delivery_lat).toBe('number');
    expect(typeof order.delivery_lng).toBe('number');

    const row = await ctx.db.query<{ total_cents: number }>(`SELECT total_cents FROM orders WHERE id = $1`, [order.id]);
    expect(row.rows[0].total_cents).toBe(1950);

    // Rejects zero/negative qty or price
    const badPrice = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Free Soup', quantity: 1, price: 0 }],
      },
    });
    expect(badPrice.statusCode).toBe(400);
  });

  it('deduplicates concurrent idempotent order creates and rejects mismatched body reuse', async () => {
    const actors = await createEvalActors();
    const payload = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ name: 'Pasta', quantity: 2, price: 12.25 }],
      delivery_lat: 12.972,
      delivery_lng: 77.595,
    };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        ctx.app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${actors.customers[0].token}`,
            'idempotency-key': 'concurrent-key-1',
          },
          payload,
        }),
      ),
    );

    for (const r of responses) {
      expect(r.statusCode).toBe(201);
    }
    const orderIds = new Set(responses.map((r) => r.json().id));
    expect(orderIds.size).toBe(1);

    const dbCount = await ctx.db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM orders`);
    expect(dbCount.rows[0].count).toBe('1');

    // Same key, different body => 409
    const mismatch = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[0].token}`,
        'idempotency-key': 'concurrent-key-1',
      },
      payload: {
        ...payload,
        items: [{ name: 'Pasta', quantity: 3, price: 12.25 }],
      },
    });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Different customer with same key => distinct order
    const otherCust = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${actors.customers[1].token}`,
        'idempotency-key': 'concurrent-key-1',
      },
      payload,
    });
    expect(otherCust.statusCode).toBe(201);
    expect(otherCust.json().id).not.toBe([...orderIds][0]);
  });

  it('enforces payment requirement, state machine transitions, ownership, and order_events audit log', async () => {
    const actors = await createEvalActors();
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Burger', quantity: 1, price: 15 }],
      },
    });
    const orderId = createRes.json().id as string;

    // Cross-user GET denied
    const otherRead = await ctx.app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
    });
    expect(otherRead.statusCode).toBe(403);

    // Unpaid order cannot be ACCEPTED
    const unpaidAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Skip transition denied
    const skipReady = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'READY' },
    });
    expect(skipReady.statusCode).toBe(409);
    expect(skipReady.json().error.code).toBe('ILLEGAL_TRANSITION');

    // Customer cannot accept
    const custAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(custAccept.statusCode).toBe(403);

    // Mark order paid (Payments webhook arrives in Phase 2)
    await ctx.db.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [orderId]);

    const accepted = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().status).toBe('ACCEPTED');

    // Customer cannot cancel once ACCEPTED
    const lateCustCancel = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(lateCustCancel.statusCode).toBe(409);

    const ready = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);

    // Restaurant cannot cancel once READY
    const restLateCancel = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'CANCELLED' },
    });
    expect(restLateCancel.statusCode).toBe(409);

    // Simulate assigned rider (Dispatch arrives in Phase 2)
    await ctx.db.query(`UPDATE orders SET rider_id = $2 WHERE id = $1`, [orderId, actors.riders[0].id]);
    await ctx.db.query(`UPDATE riders SET active_load = 1 WHERE id = $1`, [actors.riders[0].id]);

    // Wrong rider cannot pick up
    const wrongRider = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.riders[1].token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(wrongRider.statusCode).toBe(403);

    const pickedUp = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(pickedUp.statusCode).toBe(200);

    // Admin cannot cancel once PICKED_UP
    const adminLateCancel = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED' },
    });
    expect(adminLateCancel.statusCode).toBe(409);

    const delivered = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(delivered.statusCode).toBe(200);

    // Repeating DELIVERED returns 409 and does NOT decrement active_load again
    const repeatDeliver = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(repeatDeliver.statusCode).toBe(409);

    const riderRow = await ctx.db.query<{ active_load: number }>(
      `SELECT active_load FROM riders WHERE id = $1`,
      [actors.riders[0].id],
    );
    expect(riderRow.rows[0].active_load).toBe(0);

    const getRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    expect(getRes.statusCode).toBe(200);
    const events = getRes.json().events.map((e: { to_status: string }) => e.to_status);
    expect(events).toEqual(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
  });

  it('cancels paid READY order, cancels pending offer, marks refund_pending, and races cleanly with offer creation', async () => {
    const actors = await createEvalActors();
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Curry', quantity: 1, price: 20 }],
      },
    });
    const orderId = createRes.json().id as string;
    await ctx.db.query(`UPDATE orders SET payment_status = 'PAID', status = 'READY', ready_at = now() WHERE id = $1`, [
      orderId,
    ]);

    // Race cancel against concurrent offer creation (both follow lock order: order -> offer -> rider)
    const offerCreationPromise = withTransaction(ctx.db, async (client) => {
      const ord = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (ord.rows[0]?.status !== 'READY' || ord.rows[0]?.rider_id !== null) {
        return { created: false };
      }
      const resv = await client.query(
        `UPDATE riders
         SET pending_offers = pending_offers + 1
         WHERE id = $1 AND active_load + pending_offers < capacity`,
        [actors.riders[0].id],
      );
      if (resv.rowCount === 0) return { created: false };
      await client.query(
        `INSERT INTO dispatch_offers (id, order_id, rider_id, status, round, distance_km, expires_at)
         VALUES ($1, $2, $3, 'PENDING', 1, 0.5, now() + interval '30 seconds')`,
        [randomUUID(), orderId, actors.riders[0].id],
      );
      return { created: true };
    });

    const cancelPromise = ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED', reason: 'ops_cancel' },
    });

    const [, cancelRes] = await Promise.all([offerCreationPromise, cancelPromise]);
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().status).toBe('CANCELLED');
    expect(cancelRes.json().payment_status).toBe('REFUND_PENDING');

    // Invariant: zero PENDING offers on cancelled order, and rider pending_offers matches DB
    const pendingOffers = await ctx.db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    expect(pendingOffers.rows[0].count).toBe('0');

    const riderCheck = await ctx.db.query<{ pending_offers: number; active_load: number }>(
      `SELECT pending_offers, active_load FROM riders WHERE id = $1`,
      [actors.riders[0].id],
    );
    expect(riderCheck.rows[0].pending_offers).toBe(0);
    expect(riderCheck.rows[0].active_load).toBe(0);
  });
});
