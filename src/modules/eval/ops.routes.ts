import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { REDIS_KEYS } from '../../redis/client.js';
import type { PubSubHub } from '../../redis/pubsub.js';
import { AppError, fromCents } from '../../shared/errors.js';
import { offsetPointNear } from '../../shared/geo.js';
import type { AuthService } from '../auth/auth.service.js';
import type { OrdersService, OrderRow } from '../orders/orders.service.js';
import type { PaymentsService } from '../payments/payments.service.js';
import type { DispatchService } from '../dispatch/dispatch.service.js';
import { classifyOrderDelay, type DelayReason } from '../support/delay.js';

const DEMO_RUSH_MAX_ORDERS = 8;

export async function registerOpsRoutes(
  app: FastifyInstance,
  deps: {
    db: Pool;
    redis: Redis;
    authService: AuthService;
    ordersService: OrdersService;
    paymentsService: PaymentsService;
    dispatchService: DispatchService;
    pubsub: PubSubHub;
    demoRushEnabled: boolean;
    heartbeatIntervalMs: number;
  },
): Promise<void> {
  let demoRushRunning = false;
  let demoRushCancelFlag = false;
  let demoRushAbort: AbortController | null = null;
  let demoRushPromise: Promise<void> | null = null;

  const sleepAbortable = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  app.addHook('onClose', async () => {
    demoRushCancelFlag = true;
    demoRushAbort?.abort();
    if (demoRushPromise) {
      await demoRushPromise.catch(() => {});
    }
  });

  app.get(
    '/api/ops/overview',
    {
      preHandler: [deps.authService.authenticate()],
      schema: {
        tags: ['ops'],
        summary: 'Admin operations overview with live positions, delay reasons, and DB integrity counters',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      if (req.authUser!.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Admin access required');
      }

      const isDemoAdmin = Boolean(req.authUser!.isDemo);
      const [restaurantsRes, ridersRes, ordersRes, pendingOffersRes, doubleAssignRes, capBreachRes, multiPendingRes] =
        await Promise.all([
          deps.db.query<{ id: string; name: string; lat: number; lng: number; is_open: boolean }>(
            isDemoAdmin
              ? `SELECT r.id, r.name, r.lat, r.lng, r.is_open
                 FROM restaurants r
                 JOIN users u ON u.id = r.id
                 WHERE u.is_demo = true
                 ORDER BY r.name ASC
                 LIMIT 30`
              : `SELECT r.id, r.name, r.lat, r.lng, r.is_open
                 FROM restaurants r
                 JOIN users u ON u.id = r.id
                 ORDER BY u.is_demo DESC, r.name ASC
                 LIMIT 30`,
          ),
          deps.db.query<{
            id: string;
            name: string;
            capacity: number;
            active_load: number;
            pending_offers: number;
            is_online: boolean;
            is_demo: boolean;
          }>(
            isDemoAdmin
              ? `SELECT ri.id, u.name, ri.capacity, ri.active_load, ri.pending_offers, ri.is_online, u.is_demo
                 FROM riders ri
                 JOIN users u ON u.id = ri.id
                 WHERE u.is_demo = true
                 ORDER BY ri.active_load DESC, u.name ASC
                 LIMIT 100`
              : `SELECT ri.id, u.name, ri.capacity, ri.active_load, ri.pending_offers, ri.is_online, u.is_demo
                 FROM riders ri
                 JOIN users u ON u.id = ri.id
                 ORDER BY u.is_demo DESC, ri.active_load DESC, u.name ASC
                 LIMIT 100`,
          ),
          deps.db.query<OrderRow & { restaurant_name: string; rest_lat: number; rest_lng: number }>(
            isDemoAdmin
              ? `SELECT o.*, r.name AS restaurant_name, r.lat AS rest_lat, r.lng AS rest_lng
                 FROM orders o
                 JOIN restaurants r ON r.id = o.restaurant_id
                 JOIN users cu ON cu.id = o.customer_id
                 JOIN users ru ON ru.id = o.restaurant_id
                 WHERE cu.is_demo = true AND ru.is_demo = true
                 ORDER BY o.created_at DESC
                 LIMIT 60`
              : `SELECT o.*, r.name AS restaurant_name, r.lat AS rest_lat, r.lng AS rest_lng
                 FROM orders o
                 JOIN restaurants r ON r.id = o.restaurant_id
                 ORDER BY o.created_at DESC
                 LIMIT 60`,
          ),
          deps.db.query<{
            id: string;
            order_id: string;
            rider_id: string;
            is_batched: boolean;
            expires_at: Date;
            rest_lat: number;
            rest_lng: number;
          }>(
            isDemoAdmin
              ? `SELECT d.id, d.order_id, d.rider_id, d.is_batched, d.expires_at, r.lat AS rest_lat, r.lng AS rest_lng
                 FROM dispatch_offers d
                 JOIN orders o ON o.id = d.order_id
                 JOIN restaurants r ON r.id = o.restaurant_id
                 JOIN users cu ON cu.id = o.customer_id
                 JOIN users ru ON ru.id = o.restaurant_id
                 WHERE d.status = 'PENDING' AND d.expires_at > now() AND cu.is_demo = true AND ru.is_demo = true
                 ORDER BY d.created_at DESC
                 LIMIT 50`
              : `SELECT d.id, d.order_id, d.rider_id, d.is_batched, d.expires_at, r.lat AS rest_lat, r.lng AS rest_lng
                 FROM dispatch_offers d
                 JOIN orders o ON o.id = d.order_id
                 JOIN restaurants r ON r.id = o.restaurant_id
                 WHERE d.status = 'PENDING' AND d.expires_at > now()
                 ORDER BY d.created_at DESC
                 LIMIT 50`,
          ),
          deps.db.query<{ cnt: number }>(
            isDemoAdmin
              ? `SELECT COUNT(*)::int AS cnt FROM (
                   SELECT d.order_id FROM dispatch_offers d
                     JOIN orders o ON o.id = d.order_id
                     JOIN users cu ON cu.id = o.customer_id
                     JOIN users ru ON ru.id = o.restaurant_id
                     WHERE d.status = 'ACCEPTED' AND cu.is_demo = true AND ru.is_demo = true
                     GROUP BY d.order_id HAVING COUNT(*) > 1
                   UNION
                   SELECT e.order_id FROM order_events e
                     JOIN orders o ON o.id = e.order_id
                     JOIN users cu ON cu.id = o.customer_id
                     JOIN users ru ON ru.id = o.restaurant_id
                     WHERE e.event_type = 'RIDER_ASSIGNED' AND cu.is_demo = true AND ru.is_demo = true
                     GROUP BY e.order_id HAVING COUNT(*) > 1
                 ) d`
              : `SELECT COUNT(*)::int AS cnt FROM (
                   SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
                   UNION
                   SELECT order_id FROM order_events WHERE event_type = 'RIDER_ASSIGNED' GROUP BY order_id HAVING COUNT(*) > 1
                 ) d`,
          ),
          deps.db.query<{ cnt: number }>(
            isDemoAdmin
              ? `SELECT COUNT(*)::int AS cnt
                 FROM riders ri JOIN users u ON u.id = ri.id
                 WHERE u.is_demo = true AND (ri.active_load < 0 OR ri.pending_offers < 0 OR ri.active_load + ri.pending_offers > ri.capacity)`
              : `SELECT COUNT(*)::int AS cnt
                 FROM riders
                 WHERE active_load < 0 OR pending_offers < 0 OR active_load + pending_offers > capacity`,
          ),
          deps.db.query<{ cnt: number }>(
            isDemoAdmin
              ? `SELECT COUNT(*)::int AS cnt FROM (
                   SELECT d.order_id FROM dispatch_offers d
                     JOIN orders o ON o.id = d.order_id
                     JOIN users cu ON cu.id = o.customer_id
                     JOIN users ru ON ru.id = o.restaurant_id
                     WHERE d.status = 'PENDING' AND cu.is_demo = true AND ru.is_demo = true
                     GROUP BY d.order_id HAVING COUNT(*) > 1
                 ) p`
              : `SELECT COUNT(*)::int AS cnt FROM (
                   SELECT order_id FROM dispatch_offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1
                 ) p`,
          ),
        ]);

      // Fetch Redis live positions for riders in one pipeline
      const riders = await Promise.all(
        ridersRes.rows.map(async (r) => {
          const [meta, lastSeen] = await Promise.all([
            deps.redis.hgetall(REDIS_KEYS.riderMeta(r.id)),
            deps.redis.zscore(REDIS_KEYS.ridersLastSeen, r.id),
          ]);
          const ageSec = lastSeen ? Math.max(0, Math.round((Date.now() - Number(lastSeen)) / 1000)) : null;
          return {
            ...r,
            lat: meta.lat ? Number(meta.lat) : null,
            lng: meta.lng ? Number(meta.lng) : null,
            speed_kmh: meta.speed_kmh ? Number(meta.speed_kmh) : 20,
            last_seen_sec_ago: ageSec,
            redis_online: ageSec !== null && ageSec < 60,
          };
        }),
      );

      // Load events for delay classification
      const orderIds = ordersRes.rows.map((o) => o.id);
      const eventsMap = new Map<string, Array<{ event_type: string; created_at: Date }>>();
      if (orderIds.length > 0) {
        const evRes = await deps.db.query<{ order_id: string; event_type: string; created_at: Date }>(
          `SELECT order_id, event_type, created_at FROM order_events WHERE order_id = ANY($1::uuid[])`,
          [orderIds],
        );
        for (const e of evRes.rows) {
          const arr = eventsMap.get(e.order_id) ?? [];
          arr.push(e);
          eventsMap.set(e.order_id, arr);
        }
      }

      const delayCounts: Record<DelayReason, number> = {
        ON_TIME: 0,
        PAYMENT_PENDING: 0,
        PREP_DELAY: 0,
        NO_RIDER: 0,
        OFFER_TIMEOUTS: 0,
        TRAVEL_DELAY: 0,
      };

      const orders = ordersRes.rows.map((o) => {
        const delay = classifyOrderDelay({
          order: o,
          restaurant: { lat: o.rest_lat, lng: o.rest_lng },
          events: eventsMap.get(o.id) ?? [],
        });
        delayCounts[delay.reason]++;
        return {
          id: o.id,
          status: o.status,
          payment_status: o.payment_status,
          total: fromCents(o.total_cents),
          restaurant_id: o.restaurant_id,
          restaurant_name: o.restaurant_name,
          rider_id: o.rider_id,
          delivery_lat: o.delivery_lat,
          delivery_lng: o.delivery_lng,
          rest_lat: o.rest_lat,
          rest_lng: o.rest_lng,
          delay_reason: delay.reason,
          delay_explanation: delay.explanation,
          created_at: o.created_at.toISOString(),
        };
      });

      return reply.code(200).send({
        integrity: {
          double_assignments: doubleAssignRes.rows[0]?.cnt ?? 0,
          capacity_breaches: capBreachRes.rows[0]?.cnt ?? 0,
          multi_pending_offers: multiPendingRes.rows[0]?.cnt ?? 0,
        },
        delay_counts: delayCounts,
        demo_rush_enabled: deps.demoRushEnabled,
        demo_rush_running: demoRushRunning,
        restaurants: restaurantsRes.rows,
        riders,
        pending_offers: pendingOffersRes.rows.map((p) => ({
          id: p.id,
          order_id: p.order_id,
          rider_id: p.rider_id,
          is_batched: p.is_batched,
          expires_at: p.expires_at.toISOString(),
          lat: p.rest_lat,
          lng: p.rest_lng,
        })),
        orders,
        timestamp: new Date().toISOString(),
      });
    },
  );

  app.get(
    '/api/ops/stream',
    {
      preHandler: [deps.authService.authenticate({ allowQueryToken: true })],
      schema: {
        tags: ['ops'],
        summary: 'Admin SSE stream for live city mission-control updates',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      if (req.authUser!.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Admin access required');
      }

      reply.hijack();
      const rawRes = reply.raw;
      rawRes.socket?.setNoDelay?.(true);
      rawRes.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      rawRes.flushHeaders?.();

      const safeWrite = (chunk: string) => {
        if (!rawRes.writableEnded && !rawRes.destroyed) {
          rawRes.write(chunk);
        }
      };

      const isDemoAdmin = Boolean(req.authUser!.isDemo);
      const unsub = await deps.pubsub.subscribe(REDIS_KEYS.opsEventsChannel, (msg) => {
        if (isDemoAdmin) {
          const payload = msg.data as { is_demo?: boolean } | null;
          if (!payload?.is_demo) return;
        }
        safeWrite(`event: ${msg.type}\ndata: ${JSON.stringify(msg.data)}\n\n`);
      });

      safeWrite(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);

      const hb = setInterval(() => {
        safeWrite(`event: heartbeat\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
      }, deps.heartbeatIntervalMs);
      hb.unref?.();

      const cleanup = () => {
        clearInterval(hb);
        void unsub();
      };
      req.raw.on('close', cleanup);
      rawRes.on('close', cleanup);
      rawRes.on('error', cleanup);
    },
  );

  app.post(
    '/api/ops/demo-rush',
    {
      preHandler: [deps.authService.authenticate()],
      schema: {
        tags: ['ops'],
        summary: 'Start a capped demo rush using only demo actors (requires DEMO_RUSH_ENABLED=true)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      if (req.authUser!.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Admin access required');
      }
      if (!deps.demoRushEnabled) {
        throw new AppError(403, 'DEMO_RUSH_DISABLED', 'DEMO_RUSH_ENABLED is false on this server');
      }
      if (demoRushRunning) {
        return reply.code(200).send({ started: false, running: true, message: 'Demo rush is already running' });
      }

      const body = z.object({ orders: z.number().int().min(1).max(DEMO_RUSH_MAX_ORDERS).default(4) }).parse(req.body ?? {});
      demoRushRunning = true;
      demoRushCancelFlag = false;
      const controller = new AbortController();
      demoRushAbort = controller;

      // Run asynchronously; demo riders are brought online ONLY during this rush and taken offline after!
      demoRushPromise = (async () => {
        const demoRidersRes = await deps.db.query<{ id: string; name: string; email: string }>(
          `SELECT u.id, u.name, u.email FROM users u JOIN riders r ON r.id = u.id WHERE u.is_demo = true`,
        );
        const demoRestsRes = await deps.db.query<{ id: string; name: string; email: string; lat: number; lng: number }>(
          `SELECT u.id, u.name, u.email, r.lat, r.lng FROM users u JOIN restaurants r ON r.id = u.id WHERE u.is_demo = true`,
        );
        const demoCustRes = await deps.db.query<{ id: string; name: string; email: string }>(
          `SELECT id, name, email FROM users WHERE is_demo = true AND role = 'customer' LIMIT 1`,
        );
        const demoCust = demoCustRes.rows[0];
        if (!demoCust || demoRestsRes.rows.length === 0 || demoRidersRes.rows.length === 0) {
          demoRushRunning = false;
          return;
        }

        const riderCoords = new Map<string, { lat: number; lng: number }>();
        const riderIds = demoRidersRes.rows.map((r) => r.id);

        try {
          // Bring demo riders online only for the rush
          await deps.db.query(`UPDATE riders SET is_online = true WHERE id = ANY($1::uuid[])`, [riderIds]);
          for (let i = 0; i < demoRidersRes.rows.length; i++) {
            const rest = demoRestsRes.rows[i % demoRestsRes.rows.length];
            const pt = offsetPointNear({ lat: rest.lat, lng: rest.lng }, 0.6, i + 7);
            riderCoords.set(demoRidersRes.rows[i].id, pt);
            const nowMs = Date.now();
            await deps.redis.geoadd(REDIS_KEYS.ridersGeo, pt.lng, pt.lat, demoRidersRes.rows[i].id);
            await deps.redis.zadd(REDIS_KEYS.ridersLastSeen, nowMs, demoRidersRes.rows[i].id);
            await deps.redis.hset(REDIS_KEYS.riderMeta(demoRidersRes.rows[i].id), {
              lat: String(pt.lat),
              lng: String(pt.lng),
              ts: String(nowMs),
              speed_kmh: '22',
              is_demo: '1',
            });
          }

          const custUser = { id: demoCust.id, role: 'customer' as const, name: demoCust.name, email: demoCust.email, isDemo: true };

          for (let i = 0; i < body.orders; i++) {
            if (demoRushCancelFlag) break;
            const rest = demoRestsRes.rows[i % demoRestsRes.rows.length];
            const menuRes = await deps.db.query<{ id: string }>(
              `SELECT id FROM menu_items WHERE restaurant_id = $1 AND available = true LIMIT 1`,
              [rest.id],
            );
            const item = menuRes.rows[0];
            if (!item) continue;

            const created = await deps.ordersService.createOrder(
              custUser,
              {
                restaurant_id: rest.id,
                items: [{ menu_item_id: item.id, quantity: 1 }],
              },
              `demo-rush-${randomUUID()}`,
            );
            const payReq = await deps.paymentsService.createMockPaymentRequest(custUser, created.body.id);
            await deps.paymentsService.handleWebhook(payReq.signature, payReq.rawBody);

            const restUser = { id: rest.id, role: 'restaurant' as const, name: rest.name, email: rest.email, isDemo: true };
            await deps.ordersService.updateOrderStatus(restUser, created.body.id, 'ACCEPTED');
            await sleepAbortable(1500, controller.signal);
            if (demoRushCancelFlag || controller.signal.aborted) break;
            await deps.ordersService.updateOrderStatus(restUser, created.body.id, 'READY');
            await deps.pubsub.publish(REDIS_KEYS.opsEventsChannel, 'pulse', {
              order_id: created.body.id,
              lat: rest.lat,
              lng: rest.lng,
              is_demo: true,
              ts: new Date().toISOString(),
            });
            await sleepAbortable(1500, controller.signal);
          }
          // Keep demo riders alive briefly for manual viewing/pickup, then take them offline
          await sleepAbortable(20_000, controller.signal);
        } catch {
          // Swallow background rush errors
        } finally {
          await deps.db.query(`UPDATE riders SET is_online = false WHERE id = ANY($1::uuid[])`, [riderIds]).catch(() => {});
          const pipe = deps.redis.pipeline();
          for (const id of riderIds) {
            pipe.zrem(REDIS_KEYS.ridersGeo, id);
            pipe.zrem(REDIS_KEYS.ridersLastSeen, id);
          }
          await pipe.exec().catch(() => {});
          demoRushRunning = false;
          demoRushAbort = null;
          demoRushPromise = null;
        }
      })();

      return reply.code(202).send({
        started: true,
        running: true,
        capped_orders: body.orders,
        max_orders: DEMO_RUSH_MAX_ORDERS,
      });
    },
  );

  app.post(
    '/api/ops/demo-rush/stop',
    {
      preHandler: [deps.authService.authenticate()],
      schema: {
        tags: ['ops'],
        summary: 'Stop an active demo rush and take demo riders offline',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      if (req.authUser!.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Admin access required');
      }
      demoRushCancelFlag = true;
      demoRushAbort?.abort();
      return reply.code(200).send({ stopping: true });
    },
  );
}
