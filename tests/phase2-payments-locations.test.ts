import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_IDS } from '../src/db/seed.js';
import { REDIS_KEYS } from '../src/redis/client.js';
import { signWebhookPayload } from '../src/modules/payments/payments.service.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

describe('Phase 2: Rider Locations & Payment Webhooks', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext({
      RIDER_STALE_SECONDS: '60',
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '300',
    });
  });

  beforeEach(async () => {
    await resetTestData(ctx.db, ctx.redis, ctx.built);
  });

  afterAll(async () => {
    await destroyTestContext(ctx);
  });

  async function setupOrder() {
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
    const actors = res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    const orderRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Biryani', quantity: 1, price: 24.5 }],
      },
    });
    expect(orderRes.statusCode).toBe(201);
    return { actors, order: orderRes.json() as { id: string; total: number; payment_status: string } };
  }

  it('stores rider pings in Redis GEO/lastseen without writing to Postgres and enforces ownership', async () => {
    const { actors } = await setupOrder();
    const [rider1, rider2] = actors.riders;

    // Cross-rider denied
    const cross = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider2.token}` },
      payload: { lat: 12.975, lng: 77.605 },
    });
    expect(cross.statusCode).toBe(403);

    // Customer denied
    const cust = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { lat: 12.975, lng: 77.605 },
    });
    expect(cust.statusCode).toBe(403);

    const beforeRow = await ctx.db.query(`SELECT * FROM riders WHERE id = $1`, [rider1.id]);

    const t1 = Date.now() - 10_000;
    const p1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: 12.9716, lng: 77.5946, ts: t1 },
    });
    expect(p1.statusCode).toBe(200);

    const p2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider1.id}/location`,
      headers: { authorization: `Bearer ${rider1.token}` },
      payload: { lat: 12.975, lng: 77.598, ts: t1 + 10_000 },
    });
    expect(p2.statusCode).toBe(200);
    expect(p2.json().speed_kmh).toBeGreaterThanOrEqual(10);
    expect(p2.json().speed_kmh).toBeLessThanOrEqual(35);

    const afterRow = await ctx.db.query(`SELECT * FROM riders WHERE id = $1`, [rider1.id]);
    expect(afterRow.rows[0]).toEqual(beforeRow.rows[0]);

    const score = await ctx.redis.zscore(REDIS_KEYS.ridersLastSeen, rider1.id);
    expect(score).not.toBeNull();
  });

  it('sweeps riders silent for 60s out of Redis GEO and lastseen', async () => {
    const { actors } = await setupOrder();
    const [silentRider, activeRider] = actors.riders;

    const now = Date.now();
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, 77.595, 12.972, silentRider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, now - 61_000, silentRider.id);
    await ctx.redis.geoadd(REDIS_KEYS.ridersGeo, 77.595, 12.972, activeRider.id);
    await ctx.redis.zadd(REDIS_KEYS.ridersLastSeen, now - 5_000, activeRider.id);

    const swept = await ctx.built.locationsService.sweepSilentRiders(60_000, now);
    expect(swept.removed).toBe(1);
    expect(swept.riderIds).toEqual([silentRider.id]);

    expect(await ctx.redis.zscore(REDIS_KEYS.ridersLastSeen, silentRider.id)).toBeNull();
    expect(await ctx.redis.zscore(REDIS_KEYS.ridersGeo, silentRider.id)).toBeNull();
    expect(await ctx.redis.zscore(REDIS_KEYS.ridersLastSeen, activeRider.id)).not.toBeNull();
  });

  it('rejects forged, tampered-raw-body, missing, and stale payment webhooks', async () => {
    const { order } = await setupOrder();
    const nowSec = Math.floor(Date.now() / 1000);
    const bodyObj = {
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    };
    const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');

    // Missing header
    const missing = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe('INVALID_SIGNATURE');

    // Forged signature (wrong secret)
    const forgedSig = signWebhookPayload('wrong-secret-key', rawBody, nowSec);
    const forged = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': forgedSig },
      payload: rawBody,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('INVALID_SIGNATURE');

    // Valid signature over compact JSON, but raw body altered with extra whitespace
    const validSig = signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, rawBody, nowSec);
    const tamperedRaw = Buffer.from(JSON.stringify(bodyObj, null, 2), 'utf8');
    const tampered = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': validSig },
      payload: tamperedRaw,
    });
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json().error.code).toBe('INVALID_SIGNATURE');

    // Stale timestamp (> 300s old)
    const staleSig = signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, rawBody, nowSec - 301);
    const stale = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': staleSig },
      payload: rawBody,
    });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error.code).toBe('STALE_SIGNATURE');

    // Order remains PENDING and no payment_events recorded
    const events = await ctx.db.query(`SELECT * FROM payment_events`);
    expect(events.rowCount).toBe(0);
    const dbOrder = await ctx.db.query<{ payment_status: string }>(
      `SELECT payment_status FROM orders WHERE id = $1`,
      [order.id],
    );
    expect(dbOrder.rows[0].payment_status).toBe('PENDING');
  });

  it('rolls back event id on unknown order and wrong amount so a corrected retry succeeds', async () => {
    const { order } = await setupOrder();
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Unknown order
    const unknownEventId = `evt_unknown_${randomUUID()}`;
    const unknownRaw = Buffer.from(
      JSON.stringify({
        id: unknownEventId,
        type: 'payment.succeeded',
        data: { order_id: randomUUID(), amount: 10 },
      }),
      'utf8',
    );
    const unknownRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, unknownRaw, nowSec),
      },
      payload: unknownRaw,
    });
    expect(unknownRes.statusCode).toBe(404);
    expect((await ctx.db.query(`SELECT * FROM payment_events WHERE id = $1`, [unknownEventId])).rowCount).toBe(0);

    // 2. Wrong amount with reusable event id
    const retryEventId = `evt_retry_${randomUUID()}`;
    const wrongRaw = Buffer.from(
      JSON.stringify({
        id: retryEventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total + 1 },
      }),
      'utf8',
    );
    const wrongRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, wrongRaw, nowSec),
      },
      payload: wrongRaw,
    });
    expect(wrongRes.statusCode).toBe(400);
    expect(wrongRes.json().error.code).toBe('AMOUNT_MISMATCH');
    expect((await ctx.db.query(`SELECT * FROM payment_events WHERE id = $1`, [retryEventId])).rowCount).toBe(0);

    // 3. Corrected retry with the SAME event id succeeds
    const fixedRaw = Buffer.from(
      JSON.stringify({
        id: retryEventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      }),
      'utf8',
    );
    const fixedRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, fixedRaw, nowSec),
      },
      payload: fixedRaw,
    });
    expect(fixedRes.statusCode).toBe(200);
    expect(fixedRes.json().payment_status).toBe('PAID');

    // 4. Duplicate webhook returns 200 { duplicate: true }
    const dupRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, fixedRaw, nowSec),
      },
      payload: fixedRaw,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toEqual({ received: true, duplicate: true });

    // 5. Second distinct event for an already-PAID order changes nothing
    const secondRaw = Buffer.from(
      JSON.stringify({
        id: `evt_second_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      }),
      'utf8',
    );
    const secondRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(ctx.cfg.PAYMENT_WEBHOOK_SECRET, secondRaw, nowSec),
      },
      payload: secondRaw,
    });
    expect(secondRes.statusCode).toBe(200);
    expect(secondRes.json().payment_status).toBe('PAID');
    const paidEvents = await ctx.db.query(
      `SELECT * FROM order_events WHERE order_id = $1 AND event_type = 'PAYMENT_SUCCEEDED'`,
      [order.id],
    );
    expect(paidEvents.rowCount).toBe(1);
  });

  it('marks refund_pending when payment arrives for a cancelled order and mock /pay sends a real signed webhook', async () => {
    const { actors, order } = await setupOrder();

    // Cross-user cannot trigger mock pay
    const denied = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/pay`,
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
    });
    expect(denied.statusCode).toBe(403);

    // Mock pay works for owner
    const payRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/pay`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    expect(payRes.statusCode).toBe(200);
    expect(payRes.json().webhook.payment_status).toBe('PAID');

    // Second order cancelled before payment arrives -> payment marks REFUND_PENDING
    const order2Res = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Idli', quantity: 2, price: 5 }],
      },
    });
    const order2 = order2Res.json() as { id: string; total: number };

    const adminToken = await ctx.built.authService.signToken({
      id: DEMO_IDS.admin,
      role: 'admin',
      name: 'Admin',
      email: 'admin@tomatolive.internal',
      isDemo: false,
    });

    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order2.id}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED', reason: 'out_of_stock' },
    });

    const latePay = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order2.id}/pay`,
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    expect(latePay.statusCode).toBe(200);
    expect(latePay.json().webhook.payment_status).toBe('REFUND_PENDING');

    const check = await ctx.db.query<{ payment_status: string }>(
      `SELECT payment_status FROM orders WHERE id = $1`,
      [order2.id],
    );
    expect(check.rows[0].payment_status).toBe('REFUND_PENDING');
  });
});
