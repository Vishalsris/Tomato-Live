import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { config, getOfferTtlMs, getRiderStaleMs, type AppConfig } from './config.js';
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

  registerErrorHandlers(app);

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

  const authService = new AuthService(deps.db, cfg.JWT_SECRET, cfg.JWT_EXPIRES_IN);
  const locationsService = new LocationsService(deps.redis);
  const paymentsService = new PaymentsService(
    deps.db,
    cfg.PAYMENT_WEBHOOK_SECRET,
    cfg.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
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
  });

  const evalService = new EvalService(deps.db, deps.redis, authService);

  await registerAuthRoutes(app, authService);
  await registerOrdersRoutes(app, ordersService, authService);
  await registerLocationsRoutes(app, locationsService, authService);
  await registerPaymentsRoutes(app, paymentsService, authService);
  await registerDispatchRoutes(app, dispatchService, authService);
  await registerEvalRoutes(app, evalService, { evalEnabled: cfg.EVAL_ENABLED });

  if (ownsDispatchQueues) {
    app.addHook('onClose', async () => {
      await dispatchQueues.close();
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
    ownsDispatchQueues,
  };
}
