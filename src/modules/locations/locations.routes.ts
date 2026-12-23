import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/auth.service.js';
import type { LocationsService } from './locations.service.js';

const riderParamSchema = z.object({
  id: z.string().uuid(),
});

const pingBodySchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  ts: z.number().finite().positive().optional(),
});

export async function registerLocationsRoutes(
  app: FastifyInstance,
  locationsService: LocationsService,
  authService: AuthService,
): Promise<void> {
  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['locations'],
        summary: 'Update rider live location in Redis GEO/lastseen (no DB write)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = riderParamSchema.parse(req.params);
      const body = pingBodySchema.parse(req.body);
      const snapshot = await locationsService.recordPing(req.authUser!, id, body);
      return reply.code(200).send(snapshot);
    },
  );
}
