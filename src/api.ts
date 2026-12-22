import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { config, type AppConfig } from './config.js';
import { registerErrorHandlers } from './shared/errors.js';
import { buildLoggerOptions } from './shared/logger.js';
import { AuthService } from './modules/auth/auth.service.js';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import { OrdersService, type OrdersHooks } from './modules/orders/orders.service.js';
import { registerOrdersRoutes } from './modules/orders/orders.routes.js';
import { EvalService } from './modules/eval/eval.service.js';
import { registerEvalRoutes } from './modules/eval/eval.routes.js';

export interface BuildAppDeps {
  db: Pool;
  redis: Redis;
  cfg?: AppConfig;
  ordersHooks?: OrdersHooks;
}

export interface BuiltApp {
  app: FastifyInstance;
  authService: AuthService;
  ordersService: OrdersService;
  evalService: EvalService;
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
        version: '0.1.0',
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

  const authService = new AuthService(deps.db, cfg.JWT_SECRET, cfg.JWT_EXPIRES_IN);
  const ordersService = new OrdersService(deps.db, deps.ordersHooks);
  const evalService = new EvalService(deps.db, deps.redis, authService);

  await registerAuthRoutes(app, authService);
  await registerOrdersRoutes(app, ordersService, authService);
  await registerEvalRoutes(app, evalService, { evalEnabled: cfg.EVAL_ENABLED });

  return { app, authService, ordersService, evalService };
}
