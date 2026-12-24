import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';

interface SimConfig {
  baseUrl: string;
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  durationSec: number;
  drainSec: number;
  pingIntervalMs: number;
  offerPollIntervalMs: number;
  riderCapacity: number;
  webhookSecret: string;
  databaseUrl: string;
  skipDbCheck: boolean;
  center: { lat: number; lng: number };
}

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  if (found) return found.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function loadSimConfig(): SimConfig {
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || '';
  if (!webhookSecret) {
    throw new Error('PAYMENT_WEBHOOK_SECRET must be set in environment or .env to send signed webhooks.');
  }
  return {
    baseUrl: (parseArg('url') || process.env.SIM_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    riders: Number(parseArg('riders') || process.env.SIM_RIDERS || 100),
    restaurants: Number(parseArg('restaurants') || process.env.SIM_RESTAURANTS || 12),
    customers: Number(parseArg('customers') || process.env.SIM_CUSTOMERS || 60),
    orders: Number(parseArg('orders') || process.env.SIM_ORDERS || 300),
    durationSec: Number(parseArg('duration-sec') || process.env.SIM_DURATION_SEC || 120),
    drainSec: Number(parseArg('drain-sec') || process.env.SIM_DRAIN_SEC || 60),
    pingIntervalMs: Number(parseArg('ping-ms') || process.env.SIM_PING_MS || 5000),
    offerPollIntervalMs: Number(parseArg('poll-ms') || process.env.SIM_POLL_MS || 1000),
    riderCapacity: Number(parseArg('capacity') || process.env.SIM_RIDER_CAPACITY || 2),
    webhookSecret,
    databaseUrl: parseArg('db-url') || process.env.SIM_DATABASE_URL || process.env.DATABASE_URL || '',
    skipDbCheck: hasFlag('skip-db-check'),
    center: { lat: 12.9716, lng: 77.5946 },
  };
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function signWebhook(secret: string, rawBody: Buffer): string {
  const ts = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret);
  mac.update(Buffer.from(`${ts}.`, 'utf8'));
  mac.update(rawBody);
  return `t=${ts},v1=${mac.digest('hex')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

interface RiderState extends Actor {
  lat: number;
  lng: number;
  dLat: number;
  dLng: number;
}

interface Stats {
  ordersCreated: number;
  webhooksSent: number;
  acceptedByRestaurant: number;
  markedReady: number;
  offersSeen: number;
  acceptAttempted: number;
  acceptSucceeded: number;
  acceptConflictExpected: number;
  lateAcceptAttempted: number;
  lateAcceptRejected409: number;
  lateAcceptUnexpected200: number;
  silentTimeouts: number;
  pickedUp: number;
  delivered: number;
  pingsSent: number;
  unexpectedErrors: Array<{ step: string; status?: number; message: string }>;
}

async function apiJson<T>(
  baseUrl: string,
  path: string,
  init: RequestInit & { rawBody?: Buffer } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  let body: BodyInit | undefined = init.body;
  if (init.rawBody) {
    body = new Uint8Array(init.rawBody);
    headers['content-type'] = headers['content-type'] || 'application/json';
  } else if (body !== undefined && typeof body === 'string' && !headers['content-type']) {
    headers['content-type'] = 'application/json';
  }

  const resp = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers,
    body,
  });

  const text = await resp.text();
  let data: T;
  try {
    data = text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    data = { raw: text } as unknown as T;
  }
  return { status: resp.status, data };
}

async function main(): Promise<void> {
  const cfg = loadSimConfig();
  const stats: Stats = {
    ordersCreated: 0,
    webhooksSent: 0,
    acceptedByRestaurant: 0,
    markedReady: 0,
    offersSeen: 0,
    acceptAttempted: 0,
    acceptSucceeded: 0,
    acceptConflictExpected: 0,
    lateAcceptAttempted: 0,
    lateAcceptRejected409: 0,
    lateAcceptUnexpected200: 0,
    silentTimeouts: 0,
    pickedUp: 0,
    delivered: 0,
    pingsSent: 0,
    unexpectedErrors: [],
  };

  console.log(
    `Starting Tomato Live simulator: url=${cfg.baseUrl} riders=${cfg.riders} orders=${cfg.orders} duration=${cfg.durationSec}s capacity=${cfg.riderCapacity}`,
  );

  const recordError = (step: string, message: string, status?: number) => {
    if (stats.unexpectedErrors.length < 50) {
      stats.unexpectedErrors.push({ step, status, message });
    } else if (stats.unexpectedErrors.length === 50) {
      stats.unexpectedErrors.push({ step: 'truncated', message: 'Additional errors omitted' });
    }
  };

  // 1. Bulk-create eval actors via public API
  const actorsRes = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>(cfg.baseUrl, '/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: cfg.center,
      rider_capacity: cfg.riderCapacity,
    }),
  });

  if (actorsRes.status !== 201) {
    throw new Error(`POST /api/eval/actors failed: HTTP ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const riders: RiderState[] = actorsRes.data.riders.map((r, idx) => {
    const angle = (idx / Math.max(1, actorsRes.data.riders.length)) * 2 * Math.PI;
    const radiusDeg = 0.008;
    return {
      ...r,
      lat: Number((cfg.center.lat + Math.cos(angle) * radiusDeg).toFixed(6)),
      lng: Number((cfg.center.lng + Math.sin(angle) * radiusDeg).toFixed(6)),
      dLat: Math.sin(angle) * 0.00025,
      dLng: Math.cos(angle) * 0.00025,
    };
  });
  const restaurants = actorsRes.data.restaurants;
  const customers = actorsRes.data.customers;

  const createdOrderIds: string[] = [];
  const handledOffers = new Set<string>();
  const lateAcceptTimers: Array<Promise<void>> = [];
  const deliveryTasks: Array<Promise<void>> = [];
  const startedAt = Date.now();
  let running = true;

  // Send initial location ping for every rider so all start fresh inside the target area
  const pingAllRiders = async () => {
    const batchSize = 25;
    for (let i = 0; i < riders.length; i += batchSize) {
      const slice = riders.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (r) => {
          // Move gently in a city bounding box (~2 km radius)
          r.lat += r.dLat;
          r.lng += r.dLng;
          if (Math.abs(r.lat - cfg.center.lat) > 0.015) r.dLat = -r.dLat;
          if (Math.abs(r.lng - cfg.center.lng) > 0.015) r.dLng = -r.dLng;

          try {
            const res = await apiJson(cfg.baseUrl, `/api/riders/${r.id}/location`, {
              method: 'POST',
              headers: { authorization: `Bearer ${r.token}` },
              body: JSON.stringify({
                lat: Number(r.lat.toFixed(6)),
                lng: Number(r.lng.toFixed(6)),
              }),
            });
            if (res.status === 200) {
              stats.pingsSent++;
            } else {
              recordError('ping', JSON.stringify(res.data), res.status);
            }
          } catch (err) {
            recordError('ping', (err as Error).message);
          }
        }),
      );
    }
  };

  await pingAllRiders();

  // Background loop: ping moving riders every 5 s
  const pingLoop = (async () => {
    while (running) {
      await sleep(cfg.pingIntervalMs);
      if (!running) break;
      await pingAllRiders();
    }
  })();

  // Background loop: riders poll offers and behave stochastically
  const pollOffers = async () => {
    const batchSize = 25;
    for (let i = 0; i < riders.length; i += batchSize) {
      const slice = riders.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (r) => {
          try {
            const res = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
              cfg.baseUrl,
              `/api/riders/${r.id}/offers`,
              {
                method: 'GET',
                headers: { authorization: `Bearer ${r.token}` },
              },
            );
            if (res.status !== 200) {
              recordError('get_offers', JSON.stringify(res.data), res.status);
              return;
            }
            for (const offer of res.data.offers || []) {
              if (handledOffers.has(offer.offer_id)) continue;
              handledOffers.add(offer.offer_id);
              stats.offersSeen++;

              const roll = Math.random();
              if (roll < 0.72) {
                // Accept promptly and then PICKED_UP -> DELIVERED
                stats.acceptAttempted++;
                const accRes = await apiJson(
                  cfg.baseUrl,
                  `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                  {
                    method: 'POST',
                    headers: { authorization: `Bearer ${r.token}` },
                  },
                );
                if (accRes.status === 200) {
                  stats.acceptSucceeded++;
                  const task = (async () => {
                    await sleep(400 + Math.floor(Math.random() * 800));
                    const pickRes = await apiJson(cfg.baseUrl, `/api/orders/${offer.order_id}/status`, {
                      method: 'POST',
                      headers: { authorization: `Bearer ${r.token}` },
                      body: JSON.stringify({ status: 'PICKED_UP' }),
                    });
                    if (pickRes.status === 200) {
                      stats.pickedUp++;
                    } else {
                      recordError('picked_up', JSON.stringify(pickRes.data), pickRes.status);
                      return;
                    }
                    await sleep(800 + Math.floor(Math.random() * 1500));
                    const delRes = await apiJson(cfg.baseUrl, `/api/orders/${offer.order_id}/status`, {
                      method: 'POST',
                      headers: { authorization: `Bearer ${r.token}` },
                      body: JSON.stringify({ status: 'DELIVERED' }),
                    });
                    if (delRes.status === 200) {
                      stats.delivered++;
                    } else {
                      recordError('delivered', JSON.stringify(delRes.data), delRes.status);
                    }
                  })();
                  deliveryTasks.push(task);
                } else if (accRes.status === 409) {
                  stats.acceptConflictExpected++;
                } else {
                  recordError('accept', JSON.stringify(accRes.data), accRes.status);
                }
              } else if (roll < 0.86) {
                // Silent timeout: do nothing, let 30 s offer expire naturally
                stats.silentTimeouts++;
              } else {
                // Late accept: wait 32 s (past 30 s default TTL) and try accepting
                const lateTask = (async () => {
                  await sleep(32_000);
                  stats.lateAcceptAttempted++;
                  try {
                    const lateRes = await apiJson(
                      cfg.baseUrl,
                      `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                      {
                        method: 'POST',
                        headers: { authorization: `Bearer ${r.token}` },
                      },
                    );
                    if (lateRes.status === 409) {
                      stats.lateAcceptRejected409++;
                    } else if (lateRes.status === 200) {
                      stats.lateAcceptUnexpected200++;
                      recordError('late_accept_won', `Offer ${offer.offer_id} accepted after 32s`, 200);
                    } else {
                      recordError('late_accept', JSON.stringify(lateRes.data), lateRes.status);
                    }
                  } catch (err) {
                    recordError('late_accept', (err as Error).message);
                  }
                })();
                lateAcceptTimers.push(lateTask);
              }
            }
          } catch (err) {
            recordError('get_offers', (err as Error).message);
          }
        }),
      );
    }
  };

  const offerLoop = (async () => {
    while (running) {
      await pollOffers();
      await sleep(cfg.offerPollIntervalMs);
    }
  })();

  // 2. Place `cfg.orders` evenly over `cfg.durationSec`
  const intervalMs = (cfg.durationSec * 1000) / Math.max(1, cfg.orders);
  const orderTasks: Array<Promise<void>> = [];

  for (let i = 0; i < cfg.orders; i++) {
    const targetAt = startedAt + Math.round(i * intervalMs);
    const waitMs = targetAt - Date.now();
    if (waitMs > 0) await sleep(waitMs);

    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const itemPrice = 12.5 + (i % 5) * 2;
    const itemQty = (i % 2) + 1;

    const task = (async () => {
      try {
        const orderRes = await apiJson<{ id: string; total: number }>(cfg.baseUrl, '/api/orders', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `sim-${randomUUID()}`,
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: `Sim Meal ${i % 10}`, quantity: itemQty, price: itemPrice }],
          }),
        });
        if (orderRes.status !== 201) {
          recordError('create_order', JSON.stringify(orderRes.data), orderRes.status);
          return;
        }
        stats.ordersCreated++;
        const orderId = orderRes.data.id;
        createdOrderIds.push(orderId);

        // Signed payment webhook
        const rawBody = Buffer.from(
          JSON.stringify({
            id: `sim_pay_${randomUUID()}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: orderRes.data.total },
          }),
          'utf8',
        );
        const payRes = await apiJson(cfg.baseUrl, '/api/payments/webhook', {
          method: 'POST',
          headers: { 'x-signature': signWebhook(cfg.webhookSecret, rawBody) },
          rawBody,
        });
        if (payRes.status === 200) {
          stats.webhooksSent++;
        } else {
          recordError('webhook', JSON.stringify(payRes.data), payRes.status);
          return;
        }

        // Restaurant ACCEPTED
        const accRes = await apiJson(cfg.baseUrl, `/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'ACCEPTED' }),
        });
        if (accRes.status === 200) {
          stats.acceptedByRestaurant++;
        } else {
          recordError('restaurant_accept', JSON.stringify(accRes.data), accRes.status);
          return;
        }

        // Short prep delay before READY
        await sleep(300 + Math.floor(Math.random() * 500));

        const rdyRes = await apiJson(cfg.baseUrl, `/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' }),
        });
        if (rdyRes.status === 200) {
          stats.markedReady++;
        } else {
          recordError('restaurant_ready', JSON.stringify(rdyRes.data), rdyRes.status);
        }
      } catch (err) {
        recordError('order_flow', (err as Error).message);
      }
    })();
    orderTasks.push(task);

    if ((i + 1) % 50 === 0 || i + 1 === cfg.orders) {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(
        `[t=${elapsed}s] scheduled=${i + 1}/${cfg.orders} created=${stats.ordersCreated} ready=${stats.markedReady} accepted=${stats.acceptSucceeded} delivered=${stats.delivered} errs=${stats.unexpectedErrors.length}`,
      );
    }
  }

  await Promise.all(orderTasks);

  // 3. Drain period so timed-out offers can re-dispatch and riders can deliver
  console.log(`All orders placed. Draining for up to ${cfg.drainSec}s...`);
  const drainUntil = Date.now() + cfg.drainSec * 1000;
  while (Date.now() < drainUntil) {
    await sleep(2000);
    if (stats.delivered >= stats.ordersCreated && stats.ordersCreated > 0) break;
  }

  running = false;
  await Promise.allSettled([pingLoop, offerLoop, ...deliveryTasks, ...lateAcceptTimers]);

  // 4. Database verification
  let dbReport: Record<string, unknown> = { skipped: true };
  let failed = false;

  if (!cfg.skipDbCheck && cfg.databaseUrl && createdOrderIds.length > 0) {
    const client = new pg.Client({ connectionString: cfg.databaseUrl });
    await client.connect();
    try {
      const riderIds = riders.map((r) => r.id);

      const assignmentSummary = await client.query<{
        total_orders: number;
        assigned: number;
        unassigned: number;
        delivered: number;
        picked_up: number;
        ready_unassigned: number;
      }>(
        `SELECT
           COUNT(*)::int AS total_orders,
           COUNT(*) FILTER (WHERE rider_id IS NOT NULL)::int AS assigned,
           COUNT(*) FILTER (WHERE rider_id IS NULL)::int AS unassigned,
           COUNT(*) FILTER (WHERE status = 'DELIVERED')::int AS delivered,
           COUNT(*) FILTER (WHERE status = 'PICKED_UP')::int AS picked_up,
           COUNT(*) FILTER (WHERE status = 'READY' AND rider_id IS NULL)::int AS ready_unassigned
         FROM orders
         WHERE id = ANY($1::uuid[])`,
        [createdOrderIds],
      );

      const offerLatencies = await client.query<{ ready_to_offer_ms: number; ready_to_assign_ms: number | null }>(
        `SELECT
           EXTRACT(EPOCH FROM (MIN(d.created_at) - o.ready_at)) * 1000 AS ready_to_offer_ms,
           CASE WHEN o.assigned_at IS NOT NULL
             THEN EXTRACT(EPOCH FROM (o.assigned_at - o.ready_at)) * 1000
             ELSE NULL
           END AS ready_to_assign_ms
         FROM orders o
         JOIN dispatch_offers d ON d.order_id = o.id
         WHERE o.id = ANY($1::uuid[]) AND o.ready_at IS NOT NULL
         GROUP BY o.id, o.ready_at, o.assigned_at`,
        [createdOrderIds],
      );

      const readyToOfferMs = offerLatencies.rows.map((r) => Number(r.ready_to_offer_ms)).filter((n) => Number.isFinite(n));
      const readyToAssignMs = offerLatencies.rows
        .map((r) => r.ready_to_assign_ms)
        .filter((n): n is number => n !== null && Number.isFinite(Number(n)))
        .map(Number);

      const doubleAssignOffers = await client.query<{ order_id: string; accepted_count: number }>(
        `SELECT order_id, COUNT(*)::int AS accepted_count
         FROM dispatch_offers
         WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
         GROUP BY order_id
         HAVING COUNT(*) > 1`,
        [createdOrderIds],
      );

      const doubleAssignEvents = await client.query<{ order_id: string; assigned_events: number }>(
        `SELECT order_id, COUNT(*)::int AS assigned_events
         FROM order_events
         WHERE order_id = ANY($1::uuid[]) AND event_type = 'RIDER_ASSIGNED'
         GROUP BY order_id
         HAVING COUNT(*) > 1`,
        [createdOrderIds],
      );

      const multiPending = await client.query<{ order_id: string; pending_count: number }>(
        `SELECT order_id, COUNT(*)::int AS pending_count
         FROM dispatch_offers
         WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'
         GROUP BY order_id
         HAVING COUNT(*) > 1`,
        [createdOrderIds],
      );

      const capacityBreaches = await client.query<{
        id: string;
        capacity: number;
        active_load: number;
        pending_offers: number;
      }>(
        `SELECT id, capacity, active_load, pending_offers
         FROM riders
         WHERE id = ANY($1::uuid[])
           AND (active_load < 0 OR pending_offers < 0 OR active_load + pending_offers > capacity)`,
        [riderIds],
      );

      const liveActiveBreaches = await client.query<{
        rider_id: string;
        live_active: number;
        capacity: number;
      }>(
        `SELECT o.rider_id, COUNT(*)::int AS live_active, r.capacity
         FROM orders o
         JOIN riders r ON r.id = o.rider_id
         WHERE o.id = ANY($1::uuid[])
           AND o.status IN ('READY', 'PICKED_UP')
           AND o.rider_id IS NOT NULL
         GROUP BY o.rider_id, r.capacity
         HAVING COUNT(*) > r.capacity`,
        [createdOrderIds],
      );

      const s = assignmentSummary.rows[0];
      const doubleAssignments = doubleAssignOffers.rowCount ?? 0;
      const doubleAssignmentEvents = doubleAssignEvents.rowCount ?? 0;
      const capBreachCount = (capacityBreaches.rowCount ?? 0) + (liveActiveBreaches.rowCount ?? 0);
      const multiPendingCount = multiPending.rowCount ?? 0;

      dbReport = {
        ...s,
        orders_with_offers: offerLatencies.rowCount,
        ready_to_offer_p50_ms: percentile(readyToOfferMs, 50),
        ready_to_offer_p95_ms: percentile(readyToOfferMs, 95),
        ready_to_offer_max_ms: percentile(readyToOfferMs, 100),
        ready_to_assign_p50_ms: percentile(readyToAssignMs, 50),
        ready_to_assign_p95_ms: percentile(readyToAssignMs, 95),
        double_assignments_offers: doubleAssignments,
        double_assignments_events: doubleAssignmentEvents,
        multi_pending_offers: multiPendingCount,
        capacity_breaches: capBreachCount,
      };

      if (doubleAssignments > 0 || doubleAssignmentEvents > 0 || multiPendingCount > 0 || capBreachCount > 0) {
        failed = true;
      }
    } finally {
      await client.end();
    }
  }

  if (stats.unexpectedErrors.length > 0 || stats.lateAcceptUnexpected200 > 0) {
    failed = true;
  }

  const report = {
    elapsed_sec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    api_stats: {
      orders_created: stats.ordersCreated,
      webhooks_sent: stats.webhooksSent,
      accepted_by_restaurant: stats.acceptedByRestaurant,
      marked_ready: stats.markedReady,
      pings_sent: stats.pingsSent,
      offers_seen: stats.offersSeen,
      accept_attempted: stats.acceptAttempted,
      accept_succeeded: stats.acceptSucceeded,
      accept_conflict_409: stats.acceptConflictExpected,
      silent_timeouts: stats.silentTimeouts,
      late_accept_attempted: stats.lateAcceptAttempted,
      late_accept_rejected_409: stats.lateAcceptRejected409,
      late_accept_unexpected_200: stats.lateAcceptUnexpected200,
      picked_up: stats.pickedUp,
      delivered: stats.delivered,
      unexpected_error_count: stats.unexpectedErrors.length,
      sample_errors: stats.unexpectedErrors.slice(0, 10),
    },
    db_verification: dbReport,
    passed: !failed,
  };

  console.log('\n=== SIMULATION REPORT ===');
  console.log(JSON.stringify(report, null, 2));

  if (failed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
