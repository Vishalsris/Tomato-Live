import type { FastifyInstance, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/auth.service.js';
import type { OrdersService } from './orders.service.js';

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

const orderItemSchema = z.object({
  menu_item_id: z.string().uuid().optional(),
  name: z.string().min(1).max(160).optional(),
  quantity: z.number().int().positive().max(100),
  price: z.number().finite().positive().max(100000).optional(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).min(1).max(50),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  delivery_address: z.string().max(300).optional(),
  total: z.unknown().optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export interface OrdersRoutesOptions {
  publicRateLimit?: preHandlerAsyncHookHandler;
}

export async function registerOrdersRoutes(
  app: FastifyInstance,
  ordersService: OrdersService,
  authService: AuthService,
  options: OrdersRoutesOptions = {},
): Promise<void> {
  const publicPreHandlers = options.publicRateLimit ? [options.publicRateLimit] : [];

  app.get(
    '/api/restaurants',
    {
      preHandler: publicPreHandlers,
      schema: {
        tags: ['orders'],
        summary: 'List non-eval restaurants',
      },
    },
    async (_req, reply) => {
      const restaurants = await ordersService.listRestaurants();
      return reply.code(200).send({ restaurants });
    },
  );

  app.get(
    '/api/restaurants/:id/menu',
    {
      preHandler: publicPreHandlers,
      schema: {
        tags: ['orders'],
        summary: 'Get restaurant menu items',
      },
    },
    async (req, reply) => {
      const { id } = uuidParamSchema.parse(req.params);
      const result = await ordersService.getRestaurantMenu(id);
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/api/orders',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['orders'],
        summary: 'Create a food order (supports Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = createOrderSchema.parse(req.body);
      const rawKey = req.headers['idempotency-key'];
      const idempotencyKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;
      const result = await ordersService.createOrder(req.authUser!, body, idempotencyKey);
      return reply.code(result.statusCode).send(result.body);
    },
  );

  app.get(
    '/api/orders',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['orders'],
        summary: 'List orders scoped to the authenticated user',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const query = listQuerySchema.parse(req.query);
      const orders = await ordersService.listOrders(req.authUser!, query.limit);
      return reply.code(200).send({ orders });
    },
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['orders'],
        summary: 'Get an order by ID (includes id, status, total, and timeline events)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = uuidParamSchema.parse(req.params);
      const order = await ordersService.getOrderById(req.authUser!, id);
      return reply.code(200).send(order);
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authService.authenticate()],
      schema: {
        tags: ['orders'],
        summary: 'Transition an order through the state machine',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const { id } = uuidParamSchema.parse(req.params);
      const body = updateStatusSchema.parse(req.body);
      const order = await ordersService.updateOrderStatus(req.authUser!, id, body.status, body.reason);
      return reply.code(200).send(order);
    },
  );
}
