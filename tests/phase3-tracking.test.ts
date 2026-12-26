import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_IDS } from '../src/db/seed.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

async function openSseStream(url: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const resp = await fetch(url, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  });
  const events: SseEvent[] = [];
  let closed = false;

  if (resp.ok && resp.body) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (!frame.trim()) continue;
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              events.push({
                event: eventName,
                data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
              });
            }
          }
        }
      } catch {
        // Aborted cleanly
      } finally {
        closed = true;
      }
    })();
  }

  return {
    status: resp.status,
    contentType: resp.headers.get('content-type') || '',
    events,
    isClosed: () => closed,
    close: () => controller.abort(),
    waitForEvent: async (predicate: (e: SseEvent) => boolean, timeoutMs = 4000): Promise<SseEvent> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`SSE waitForEvent timed out. Seen events: ${events.map((e) => e.event).join(', ')}`);
    },
  };
}

describe('Phase 3: SSE Live Tracking & Dynamic ETA', () => {
  let ctx: TestContext;
  let baseUrl: string;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await createTestContext(
      {
        SSE_HEARTBEAT_INTERVAL_MS: '250',
        DISPATCH_OFFER_TTL_MS: '5000',
      },
      { startWorker: true },
    );
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = ctx.app.server.address();
    if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
    baseUrl = `http://127.0.0.1:${addr.port}`;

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

  async function spawnActors() {
    const res = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  it('enforces owner-or-admin access and streams snapshot, status, rider_location, eta, and heartbeat via real SSE', async () => {
    const actors = await spawnActors();
    const [cust1, cust2] = actors.customers;
    const rest = actors.restaurants[0];
    const rider = actors.riders[0];

    const createResp = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cust1.token}`,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Paneer Bowl', quantity: 1, price: 15 }],
        delivery_lat: 12.99,
        delivery_lng: 77.61,
      }),
    });
    expect(createResp.status).toBe(201);
    const order = (await createResp.json()) as { id: string; total: number };

    // Denied: unauthenticated
    const unauth = await fetch(`${baseUrl}/api/orders/${order.id}/track`);
    expect(unauth.status).toBe(401);

    // Denied: other customer, restaurant, rider
    const otherCust = await fetch(`${baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(cust2.token)}`);
    expect(otherCust.status).toBe(403);
    const restTry = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${rest.token}` },
    });
    expect(restTry.status).toBe(403);
    const riderTry = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(riderTry.status).toBe(403);

    // Allowed: owner via ?token= AND admin via Authorization header
    const custStream = await openSseStream(
      `${baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(cust1.token)}`,
    );
    const adminStream = await openSseStream(`${baseUrl}/api/orders/${order.id}/track`, {
      authorization: `Bearer ${adminToken}`,
    });

    try {
      expect(custStream.status).toBe(200);
      expect(custStream.contentType).toContain('text/event-stream');
      expect(adminStream.status).toBe(200);

      // 1. Initial snapshot
      const snap = await custStream.waitForEvent((e) => e.event === 'snapshot');
      expect((snap.data.order as { id: string }).id).toBe(order.id);
      expect((snap.data.order as { status: string }).status).toBe('PLACED');
      expect((snap.data.eta as { eta_minutes: number }).eta_minutes).toBeGreaterThan(0);

      // 2. Heartbeat event arrives
      const hb = await custStream.waitForEvent((e) => e.event === 'heartbeat', 2000);
      expect(typeof hb.data.ts).toBe('string');

      // 3. Pay, Accept, Ready -> status events arrive
      await fetch(`${baseUrl}/api/orders/${order.id}/pay`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cust1.token}` },
      });
      await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      await custStream.waitForEvent((e) => e.event === 'status' && e.data.status === 'ACCEPTED');

      await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
      await custStream.waitForEvent((e) => e.event === 'status' && e.data.status === 'READY');

      // 4. Rider receives & accepts offer -> admin stream receives assignment status
      const offerDeadline = Date.now() + 4000;
      let offerId: string | null = null;
      while (Date.now() < offerDeadline && !offerId) {
        const offRes = await fetch(`${baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { authorization: `Bearer ${rider.token}` },
        });
        const offBody = (await offRes.json()) as { offers: Array<{ offer_id: string }> };
        offerId = offBody.offers[0]?.offer_id ?? null;
        if (!offerId) await new Promise((r) => setTimeout(r, 40));
      }
      expect(offerId).not.toBeNull();

      await fetch(`${baseUrl}/api/riders/${rider.id}/offers/${offerId}/accept`, {
        method: 'POST',
        headers: { authorization: `Bearer ${rider.token}` },
      });
      await adminStream.waitForEvent((e) => e.event === 'status' && e.data.rider_id === rider.id);

      // 5. Rider picks up and pings far -> then pings closer -> ETA decreases!
      await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      await custStream.waitForEvent((e) => e.event === 'status' && e.data.status === 'PICKED_UP');

      const farPing = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 12.95, lng: 77.57 }),
      });
      expect(farPing.status).toBe(200);

      const farLocEvt = await custStream.waitForEvent(
        (e) => e.event === 'rider_location' && e.data.lat === 12.95,
      );
      expect(farLocEvt.data.lng).toBe(77.57);

      const farEtaEvt = await custStream.waitForEvent(
        (e) =>
          e.event === 'eta' &&
          e.data.status === 'PICKED_UP' &&
          (e.data.rider_location as { lat?: number } | null)?.lat === 12.95,
      );

      // Move rider close to delivery point (12.99, 77.61)
      const nearPing = await fetch(`${baseUrl}/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 12.989, lng: 77.609 }),
      });
      expect(nearPing.status).toBe(200);

      const nearEtaEvt = await custStream.waitForEvent(
        (e) =>
          e.event === 'eta' &&
          e.data.status === 'PICKED_UP' &&
          (e.data.rider_location as { lat?: number } | null)?.lat === 12.989,
      );

      expect(Number(nearEtaEvt.data.eta_minutes)).toBeLessThan(Number(farEtaEvt.data.eta_minutes));

      // 6. DELIVERED -> ETA becomes 0
      await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      const delEvt = await custStream.waitForEvent((e) => e.event === 'status' && e.data.status === 'DELIVERED');
      expect(delEvt.data.status).toBe('DELIVERED');
      const finalEta = await custStream.waitForEvent(
        (e) => e.event === 'eta' && e.data.status === 'DELIVERED',
      );
      expect(finalEta.data.eta_minutes).toBe(0);
    } finally {
      custStream.close();
      adminStream.close();
    }
  });
});
