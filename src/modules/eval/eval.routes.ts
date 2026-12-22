import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { EvalService } from './eval.service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export async function registerEvalRoutes(
  app: FastifyInstance,
  evalService: EvalService,
  options: { evalEnabled: boolean },
): Promise<void> {
  if (!options.evalEnabled) {
    return;
  }

  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Bulk-create evaluation actors with nearby locations (only when EVAL_ENABLED=true)',
      },
    },
    async (req, reply) => {
      const body = evalActorsSchema.parse(req.body);
      const result = await evalService.createActors(body);
      return reply.code(201).send(result);
    },
  );
}
