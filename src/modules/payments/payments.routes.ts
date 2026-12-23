import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/auth.service.js';
import type { PaymentsService } from './payments.service.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

const orderParamSchema = z.object({
  id: z.string().uuid(),
});

export async function registerPaymentsRoutes(
  app: FastifyInstance,
  paymentsService: PaymentsService,
  authService: AuthService,
): Promise<void> {
  // Encapsulated scope so raw-body JSON parsing applies strictly to the webhook route
  await app.register(async (webhookApp) => {
    webhookApp.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      req.rawBody = body as Buffer;
      done(null, body);
    });

    webhookApp.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['payments'],
          summary: 'Receive signed payment webhook verified against raw request bytes',
        },
      },
      async (req, reply) => {
        const rawHeader = req.headers['x-signature'];
        const signatureHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
        const rawBody = req.rawBody ?? Buffer.alloc(0);
        const result = await paymentsService.handleWebhook(signatureHeader, rawBody);
        return reply.code(200).send(result);
      },
    );
  });

  // Mock payment provider sends a real HMAC-signed webhook request
  app.post(
    '/api/orders/:id/pay',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['payments'],
        summary: 'Mock payment provider: sends a real HMAC-signed webhook for this order',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = orderParamSchema.parse(req.params);
      const { rawBody, signature, eventId, amount } = await paymentsService.createMockPaymentRequest(
        req.authUser!,
        id,
      );

      const address = app.server.address();
      let webhookStatus: number;
      let webhookBody: unknown;

      if (address && typeof address === 'object' && address.port > 0) {
        const url = `http://127.0.0.1:${address.port}/api/payments/webhook`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-signature': signature,
          },
          body: new Uint8Array(rawBody),
        });
        webhookStatus = resp.status;
        webhookBody = await resp.json();
      } else {
        // Used during in-process inject() tests when no TCP port is bound
        const injected = await app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': signature,
          },
          payload: rawBody,
        });
        webhookStatus = injected.statusCode;
        webhookBody = injected.json();
      }

      return reply.code(webhookStatus).send({
        provider: 'mock',
        event_id: eventId,
        amount,
        webhook: webhookBody,
      });
    },
  );
}
