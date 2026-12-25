import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../shared/errors.js';
import type { AuthService } from '../auth/auth.service.js';
import type { SupportService } from './support.service.js';
import type { SupportTools } from './support.tools.js';

const askSchema = z.object({
  question: z.string().min(1).max(1000),
  order_id: z.string().uuid().optional(),
});

const orderParamSchema = z.object({
  id: z.string().uuid(),
});

export interface SupportRoutesOptions {
  supportRateLimit?: preHandlerAsyncHookHandler;
}

export async function registerSupportRoutes(
  app: FastifyInstance,
  supportService: SupportService,
  supportTools: SupportTools,
  authService: AuthService,
  options: SupportRoutesOptions = {},
): Promise<void> {
  const askPreHandlers = options.supportRateLimit
    ? [authService.authenticate(), options.supportRateLimit]
    : [authService.authenticate()];

  app.post(
    '/api/support/ask',
    {
      preHandler: askPreHandlers,
      schema: {
        tags: ['support'],
        summary: 'Ask AI support using read-only user-scoped tools with template fallback',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = askSchema.parse(req.body);
      const result = await supportService.ask(req.authUser!, body);
      return reply.code(200).send(result);
    },
  );

  app.get(
    '/api/orders/:id/delay',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['support'],
        summary: 'Rule-based delay classification for an order (admin only)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      if (req.authUser!.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Only admins can inspect delay classification');
      }
      const { id } = orderParamSchema.parse(req.params);
      const result = await supportTools.getDelayClassification(req.authUser!, id);
      if (!result.ok) {
        throw new AppError(
          result.error === 'FORBIDDEN' ? 403 : 404,
          result.error ?? 'ORDER_NOT_FOUND',
          result.error === 'FORBIDDEN' ? 'Forbidden' : 'Order not found',
        );
      }
      return reply.code(200).send(result.data);
    },
  );
}
