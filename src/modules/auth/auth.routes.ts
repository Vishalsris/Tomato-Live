import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthService } from './auth.service.js';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(100),
});

export async function registerAuthRoutes(app: FastifyInstance, authService: AuthService): Promise<void> {
  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Sign in with email and password',
      },
    },
    async (req, reply) => {
      const body = loginSchema.parse(req.body);
      const result = await authService.login(body.email, body.password);
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a customer account',
      },
    },
    async (req, reply) => {
      const body = registerSchema.parse(req.body);
      const result = await authService.registerCustomer(body);
      return reply.code(201).send(result);
    },
  );

  app.get(
    '/api/auth/me',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      return reply.code(200).send({ user: req.authUser });
    },
  );
}
