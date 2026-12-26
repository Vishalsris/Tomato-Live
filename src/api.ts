import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { config, getOfferTtlMs, getRiderStaleMs, type AppConfig } from './config.js';
import { REDIS_KEYS } from './redis/client.js';
import { PubSubHub } from './redis/pubsub.js';
import { createRedisRateLimiter } from './redis/rateLimit.js';
import { registerErrorHandlers } from './shared/errors.js';
import { buildLoggerOptions } from './shared/logger.js';
import { AuthService } from './modules/auth/auth.service.js';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import { OrdersService, type OrdersHooks } from './modules/orders/orders.service.js';
import { registerOrdersRoutes } from './modules/orders/orders.routes.js';
import { EvalService } from './modules/eval/eval.service.js';
import { registerEvalRoutes } from './modules/eval/eval.routes.js';
import { LocationsService } from './modules/locations/locations.service.js';
import { registerLocationsRoutes } from './modules/locations/locations.routes.js';
import { PaymentsService } from './modules/payments/payments.service.js';
import { registerPaymentsRoutes } from './modules/payments/payments.routes.js';
import { DispatchQueues } from './modules/dispatch/dispatch.queue.js';
import { DispatchService } from './modules/dispatch/dispatch.service.js';
import { registerDispatchRoutes } from './modules/dispatch/dispatch.routes.js';
import { EtaService } from './modules/tracking/eta.service.js';
import { registerTrackingRoutes } from './modules/tracking/tracking.routes.js';
import { SupportTools } from './modules/support/support.tools.js';
import { SupportService } from './modules/support/support.service.js';
import { registerSupportRoutes } from './modules/support/support.routes.js';
import { registerOpsRoutes } from './modules/eval/ops.routes.js';

const __apiDirname = dirname(fileURLToPath(import.meta.url));

export interface BuildAppDeps {
  db: Pool;
  redis: Redis;
  cfg?: AppConfig;
  ordersHooks?: OrdersHooks;
  dispatchQueues?: DispatchQueues;
}

export interface BuiltApp {
  app: FastifyInstance;
  authService: AuthService;
  ordersService: OrdersService;
  evalService: EvalService;
  locationsService: LocationsService;
  paymentsService: PaymentsService;
  dispatchQueues: DispatchQueues;
  dispatchService: DispatchService;
  etaService: EtaService;
  pubsub: PubSubHub;
  supportTools: SupportTools;
  supportService: SupportService;
  ownsDispatchQueues: boolean;
}

export async function buildApp(deps: BuildAppDeps): Promise<BuiltApp> {
  const cfg = deps.cfg ?? config;
  const app = Fastify({
    logger: buildLoggerOptions(cfg),
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  });

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description: 'Food order dispatch and live tracking system',
        version: '0.2.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  const publicDir = resolve(__apiDirname, 'public');
  const hasPublicDir = existsSync(publicDir);

  registerErrorHandlers(app, { registerNotFound: !hasPublicDir });

  // Health check
  app.get(
    '/api/health',
    {
      schema: {
        tags: ['system'],
        summary: 'Health check for PostgreSQL and Redis',
      },
    },
    async (_req, reply) => {
      const [dbOk, redisOk] = await Promise.all([
        deps.db
          .query('SELECT 1')
          .then(() => true)
          .catch(() => false),
        deps.redis
          .ping()
          .then((r) => r === 'PONG')
          .catch(() => false),
      ]);
      const healthy = dbOk && redisOk;
      return reply.code(healthy ? 200 : 503).send({
        status: healthy ? 'ok' : 'degraded',
        postgres: dbOk ? 'up' : 'down',
        redis: redisOk ? 'up' : 'down',
        eval_enabled: cfg.EVAL_ENABLED,
        demo_rush_enabled: cfg.DEMO_RUSH_ENABLED,
      });
    },
  );

  const ownsDispatchQueues = !deps.dispatchQueues;
  const dispatchQueues = deps.dispatchQueues ?? new DispatchQueues(cfg.REDIS_URL);
  const pubsub = new PubSubHub(deps.redis, cfg.REDIS_URL);
  const etaService = new EtaService(deps.db, deps.redis);

  const authService = new AuthService(deps.db, cfg.JWT_SECRET, cfg.JWT_EXPIRES_IN);
  const locationsService = new LocationsService(deps.redis, {
    onLocationUpdated: async (snapshot) => {
      await pubsub.publish(REDIS_KEYS.opsEventsChannel, 'rider_location', snapshot);
      const orderIds = await etaService.getActiveOrderIdsForRider(snapshot.rider_id);
      if (orderIds.length === 0) return;
      await Promise.all(
        orderIds.map(async (orderId) => {
          const channel = REDIS_KEYS.orderEventsChannel(orderId);
          await pubsub.publish(channel, 'rider_location', {
            order_id: orderId,
            rider_id: snapshot.rider_id,
            lat: snapshot.lat,
            lng: snapshot.lng,
            ts: snapshot.ts,
            speed_kmh: snapshot.speed_kmh,
          });
          const eta = await etaService.computeOrderEta(orderId, {
            lat: snapshot.lat,
            lng: snapshot.lng,
            ts: snapshot.ts,
            speed_kmh: snapshot.speed_kmh,
          });
          if (eta) {
            await pubsub.publish(channel, 'eta', eta);
          }
        }),
      );
    },
  });
  const paymentsService = new PaymentsService(
    deps.db,
    cfg.PAYMENT_WEBHOOK_SECRET,
    cfg.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
    {
      onPaymentUpdated: async (event) => {
        const channel = REDIS_KEYS.orderEventsChannel(event.order_id);
        await pubsub.publish(channel, 'status', {
          order_id: event.order_id,
          payment_status: event.payment_status,
        });
      },
    },
  );
  const dispatchService = new DispatchService(
    deps.db,
    deps.redis,
    locationsService,
    dispatchQueues,
    {
      startRadiusKm: cfg.DISPATCH_START_RADIUS_KM,
      maxRadiusKm: cfg.DISPATCH_MAX_RADIUS_KM,
      offerTtlMs: getOfferTtlMs(cfg),
      retryCooldownMs: cfg.DISPATCH_RETRY_COOLDOWN_MS,
      riderStaleMs: getRiderStaleMs(cfg),
      noRiderBaseDelayMs: cfg.DISPATCH_NO_RIDER_BASE_DELAY_MS,
      maxBackoffMs: cfg.DISPATCH_MAX_BACKOFF_MS,
      batchMaxPickupKm: cfg.BATCH_MAX_PICKUP_KM,
      batchMaxDetourMinutes: cfg.BATCH_MAX_DETOUR_MINUTES,
    },
    {
      onRiderAssigned: async (event) => {
        const channel = REDIS_KEYS.orderEventsChannel(event.order_id);
        await pubsub.publish(channel, 'status', {
          order_id: event.order_id,
          status: 'READY',
          rider_id: event.rider_id,
          offer_id: event.offer_id,
        });
        await pubsub.publish(REDIS_KEYS.opsEventsChannel, 'status', {
          order_id: event.order_id,
          status: 'READY',
          rider_id: event.rider_id,
        });
        const eta = await etaService.computeOrderEta(event.order_id);
        if (eta) {
          await pubsub.publish(channel, 'eta', eta);
        }
      },
    },
  );

  const ordersService = new OrdersService(deps.db, {
    ...deps.ordersHooks,
    onOrderReady: async (orderId: string) => {
      // Never dispatch inside the HTTP request: enqueue a BullMQ job only
      await dispatchQueues.enqueueDispatch(orderId, 0);
      if (deps.ordersHooks?.onOrderReady) {
        await deps.ordersHooks.onOrderReady(orderId);
      }
    },
    onOrderChanged: async (orderId, event) => {
      const channel = REDIS_KEYS.orderEventsChannel(orderId);
      const statusPayload = {
        order_id: orderId,
        status: event.order.status,
        payment_status: event.order.payment_status,
        rider_id: event.order.rider_id,
        order: event.order,
      };
      await pubsub.publish(channel, 'status', statusPayload);
      const demoCheck = await deps.db.query<{ is_demo: boolean }>(
        `SELECT (c.is_demo AND r.is_demo) AS is_demo
         FROM orders o
         JOIN users c ON c.id = o.customer_id
         JOIN users r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId],
      );
      await pubsub.publish(REDIS_KEYS.opsEventsChannel, 'status', {
        order_id: orderId,
        status: event.order.status,
        payment_status: event.order.payment_status,
        rider_id: event.order.rider_id,
        is_demo: Boolean(demoCheck.rows[0]?.is_demo),
      });
      const eta = await etaService.computeOrderEta(orderId);
      if (eta) {
        await pubsub.publish(channel, 'eta', eta);
      }
      if (deps.ordersHooks?.onOrderChanged) {
        await deps.ordersHooks.onOrderChanged(orderId, event);
      }
    },
  });

  const evalService = new EvalService(deps.db, deps.redis, authService);
  const supportTools = new SupportTools(deps.db, etaService);
  const supportService = new SupportService(supportTools, {
    apiKey: cfg.LLM_API_KEY,
    baseUrl: cfg.LLM_BASE_URL,
    model: cfg.LLM_MODEL,
    timeoutMs: cfg.LLM_TIMEOUT_MS,
  });

  const loginRateLimit = createRedisRateLimiter(deps.redis, {
    keyPrefix: 'login',
    max: cfg.RATE_LIMIT_LOGIN_MAX,
    windowMs: cfg.RATE_LIMIT_WINDOW_MS,
  });
  const supportRateLimit = createRedisRateLimiter(deps.redis, {
    keyPrefix: 'support',
    max: cfg.RATE_LIMIT_SUPPORT_MAX,
    windowMs: cfg.RATE_LIMIT_WINDOW_MS,
  });
  const publicRateLimit = createRedisRateLimiter(deps.redis, {
    keyPrefix: 'public',
    max: cfg.RATE_LIMIT_PUBLIC_MAX,
    windowMs: cfg.RATE_LIMIT_WINDOW_MS,
  });

  await registerAuthRoutes(app, authService, { loginRateLimit });
  await registerOrdersRoutes(app, ordersService, authService, { publicRateLimit });
  await registerLocationsRoutes(app, locationsService, authService);
  await registerPaymentsRoutes(app, paymentsService, authService);
  await registerDispatchRoutes(app, dispatchService, authService);
  await registerTrackingRoutes(app, {
    db: deps.db,
    authService,
    etaService,
    pubsub,
    heartbeatIntervalMs: cfg.SSE_HEARTBEAT_INTERVAL_MS,
  });
  // Register resource teardown BEFORE route plugins because Fastify executes onClose hooks in LIFO order.
  // That ensures ops demo-rush cleanup drains cleanly before pubsub/queues close Redis.
  app.addHook('onClose', async () => {
    await pubsub.close();
    if (ownsDispatchQueues) {
      await dispatchQueues.close();
    }
  });

  await registerSupportRoutes(app, supportService, supportTools, authService, { supportRateLimit });
  await registerOpsRoutes(app, {
    db: deps.db,
    redis: deps.redis,
    authService,
    ordersService,
    paymentsService,
    dispatchService,
    pubsub,
    demoRushEnabled: cfg.DEMO_RUSH_ENABLED,
    heartbeatIntervalMs: cfg.SSE_HEARTBEAT_INTERVAL_MS,
  });
  await registerEvalRoutes(app, evalService, { evalEnabled: cfg.EVAL_ENABLED });

  // Serve built React + Vite frontend from dist/public (when present)
  if (hasPublicDir) {
    await app.register(fastifyStatic, {
      root: publicDir,
      prefix: '/',
      wildcard: false,
    });
    app.setNotFoundHandler((req, reply) => {
      const cleanUrl = req.url.split('?')[0];
      if (
        req.method === 'GET' &&
        !cleanUrl.startsWith('/api/') &&
        cleanUrl !== '/api' &&
        !cleanUrl.startsWith('/docs')
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Route ${req.method} ${cleanUrl} not found`,
          details: null,
        },
      });
    });
  }

  return {
    app,
    authService,
    ordersService,
    evalService,
    locationsService,
    paymentsService,
    dispatchQueues,
    dispatchService,
    etaService,
    pubsub,
    supportTools,
    supportService,
    ownsDispatchQueues,
  };
}
