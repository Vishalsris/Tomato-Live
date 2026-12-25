import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/auth.service.js';
import type { DispatchService } from './dispatch.service.js';

const riderParamSchema = z.object({
  id: z.string().uuid(),
});

const offerParamSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export async function registerDispatchRoutes(
  app: FastifyInstance,
  dispatchService: DispatchService,
  authService: AuthService,
): Promise<void> {
  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['dispatch'],
        summary: 'List active pending offers for a rider',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = riderParamSchema.parse(req.params);
      const result = await dispatchService.getRiderOffers(req.authUser!, id);
      return reply.code(200).send(result);
    },
  );

  app.get(
    '/api/riders/:id/offers/details',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['dispatch'],
        summary: 'List pending offers with UI metadata (separate from exact contract /offers endpoint)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = riderParamSchema.parse(req.params);
      const result = await dispatchService.getRiderOfferDetails(req.authUser!, id);
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['dispatch'],
        summary: 'Atomically accept a pending dispatch offer (order -> offer -> rider lock order)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id, offerId } = offerParamSchema.parse(req.params);
      const result = await dispatchService.acceptOffer(req.authUser!, id, offerId);
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['dispatch'],
        summary: 'Reject a pending dispatch offer and re-dispatch to the next rider',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id, offerId } = offerParamSchema.parse(req.params);
      const result = await dispatchService.rejectOffer(req.authUser!, id, offerId);
      return reply.code(200).send(result);
    },
  );
}
