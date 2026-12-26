import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Pool } from 'pg';
import { REDIS_KEYS } from '../../redis/client.js';
import type { PubSubHub } from '../../redis/pubsub.js';
import { AppError, fromCents } from '../../shared/errors.js';
import type { AuthService } from '../auth/auth.service.js';
import type { OrderRow } from '../orders/orders.service.js';
import type { EtaService } from './eta.service.js';

const orderParamSchema = z.object({
  id: z.string().uuid(),
});

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function registerTrackingRoutes(
  app: FastifyInstance,
  deps: {
    db: Pool;
    authService: AuthService;
    etaService: EtaService;
    pubsub: PubSubHub;
    heartbeatIntervalMs: number;
  },
): Promise<void> {
  app.get(
    '/api/orders/:id/track',
    {
      preHandler: [deps.authService.authenticate({ allowQueryToken: true })],
      schema: {
        tags: ['tracking'],
        summary: 'SSE live tracking stream (customer owner or admin only; JWT via Authorization or ?token=)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = orderParamSchema.parse(req.params);
      const user = req.authUser!;

      const orderRes = await deps.db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [id]);
      const order = orderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }

      // Brief: Only the order's customer or an admin may subscribe. Demo admins are scoped to demo orders only.
      if (user.role === 'admin' && user.isDemo) {
        const demoCheck = await deps.db.query<{ is_demo: boolean }>(
          `SELECT (c.is_demo AND r.is_demo) AS is_demo FROM users c, users r WHERE c.id = $1 AND r.id = $2`,
          [order.customer_id, order.restaurant_id],
        );
        if (!demoCheck.rows[0]?.is_demo) {
          throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot track non-demo orders');
        }
      } else if (user.role !== 'admin' && !(user.role === 'customer' && order.customer_id === user.id)) {
        throw new AppError(403, 'FORBIDDEN', 'Only the order customer or an admin can track this order');
      }

      const eta = await deps.etaService.computeOrderEta(id);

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

      // Subscribe BEFORE sending snapshot to avoid missing events racing the snapshot
      const channel = REDIS_KEYS.orderEventsChannel(id);
      const unsubscribe = await deps.pubsub.subscribe(channel, (msg) => {
        safeWrite(formatSseEvent(msg.type, msg.data));
      });

      const snapshot = {
        order: {
          id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          total: fromCents(order.total_cents),
          rider_id: order.rider_id,
          restaurant_id: order.restaurant_id,
          delivery_lat: order.delivery_lat,
          delivery_lng: order.delivery_lng,
          updated_at: order.updated_at.toISOString(),
        },
        rider_location: eta?.rider_location ?? null,
        eta,
        timestamp: new Date().toISOString(),
      };
      safeWrite(formatSseEvent('snapshot', snapshot));

      const heartbeat = setInterval(() => {
        safeWrite(formatSseEvent('heartbeat', { ts: new Date().toISOString() }));
      }, deps.heartbeatIntervalMs);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        void unsubscribe();
      };

      req.raw.on('close', cleanup);
      rawRes.on('close', cleanup);
      rawRes.on('error', cleanup);
    },
  );
}
