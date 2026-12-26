import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/pool.js';
import { AppError, fromCents, toCents } from '../../shared/errors.js';
import { offsetPointNear } from '../../shared/geo.js';
import type { AuthUser } from '../auth/auth.service.js';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export type PaymentStatus = 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';

export interface OrderItemInput {
  menu_item_id?: string;
  name?: string;
  quantity: number;
  price?: number;
}

export interface StoredOrderItem {
  menu_item_id?: string;
  name: string;
  quantity: number;
  price: number;
  price_cents: number;
  prep_minutes: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItemInput[];
  delivery_lat?: number;
  delivery_lng?: number;
  delivery?: { lat: number; lng: number };
  delivery_address?: string;
  total?: unknown; // Explicitly accepted & ignored so server always computes total
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_cents: number;
  currency: string;
  items_json: StoredOrderItem[];
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string;
  prep_minutes: number;
  dispatch_attempts: number;
  dispatch_round: number;
  dispatch_enqueued_at: Date | null;
  assigned_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface OrderEventRow {
  id: string;
  order_id: string;
  from_status: string | null;
  to_status: string | null;
  actor_id: string | null;
  actor_role: string | null;
  event_type: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface OrderResponse {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  currency: string;
  items: Array<{
    menu_item_id?: string;
    name: string;
    quantity: number;
    price: number;
  }>;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string;
  prep_minutes: number;
  assigned_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_at: string;
  updated_at: string;
  events?: Array<{
    id: string;
    from_status: string | null;
    to_status: string | null;
    actor_id: string | null;
    actor_role: string | null;
    event_type: string;
    metadata: Record<string, unknown>;
    created_at: string;
  }>;
}

export interface OrdersHooks {
  onOrderReady?: (orderId: string) => Promise<void>;
  onOrderChanged?: (orderId: string, event: { type: string; order: OrderResponse }) => Promise<void>;
}

function serializeOrder(row: OrderRow, events?: OrderEventRow[]): OrderResponse {
  const resp: OrderResponse = {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: fromCents(row.total_cents),
    currency: row.currency,
    items: (row.items_json ?? []).map((item) => ({
      ...(item.menu_item_id ? { menu_item_id: item.menu_item_id } : {}),
      name: item.name,
      quantity: item.quantity,
      price: fromCents(item.price_cents),
    })),
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    delivery_address: row.delivery_address,
    prep_minutes: row.prep_minutes,
    assigned_at: row.assigned_at ? row.assigned_at.toISOString() : null,
    accepted_at: row.accepted_at ? row.accepted_at.toISOString() : null,
    ready_at: row.ready_at ? row.ready_at.toISOString() : null,
    picked_up_at: row.picked_up_at ? row.picked_up_at.toISOString() : null,
    delivered_at: row.delivered_at ? row.delivered_at.toISOString() : null,
    cancelled_at: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    cancel_reason: row.cancel_reason,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };

  if (events) {
    resp.events = events.map((e) => ({
      id: String(e.id),
      from_status: e.from_status,
      to_status: e.to_status,
      actor_id: e.actor_id,
      actor_role: e.actor_role,
      event_type: e.event_type,
      metadata: e.metadata ?? {},
      created_at: e.created_at.toISOString(),
    }));
  }

  return resp;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

function hashOrderRequest(input: CreateOrderInput): string {
  // Hash the logical order request (ignoring client-sent total)
  const payload = {
    restaurant_id: input.restaurant_id,
    items: input.items.map((item) => ({
      menu_item_id: item.menu_item_id,
      name: item.name,
      quantity: item.quantity,
      price: item.price,
    })),
    delivery_lat: input.delivery?.lat ?? input.delivery_lat ?? null,
    delivery_lng: input.delivery?.lng ?? input.delivery_lng ?? null,
    delivery_address: input.delivery_address ?? '',
  };
  return createHash('sha256').update(canonicalStringify(payload)).digest('hex');
}

export class OrdersService {
  constructor(
    private readonly db: Pool,
    private hooks: OrdersHooks = {},
  ) {}

  setHooks(hooks: OrdersHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  async listRestaurants() {
    const res = await this.db.query<{
      id: string;
      name: string;
      address: string;
      lat: number;
      lng: number;
      avg_prep_minutes: number;
      is_open: boolean;
    }>(
      `SELECT r.id, r.name, r.address, r.lat, r.lng, r.avg_prep_minutes, r.is_open
       FROM restaurants r
       JOIN users u ON u.id = r.id
       WHERE u.is_eval = false
       ORDER BY r.name ASC`,
    );
    return res.rows;
  }

  async getRestaurantMenu(restaurantId: string) {
    const restRes = await this.db.query(
      `SELECT id, name, address, lat, lng, avg_prep_minutes, is_open FROM restaurants WHERE id = $1`,
      [restaurantId],
    );
    if (!restRes.rows[0]) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }
    const itemsRes = await this.db.query<{
      id: string;
      name: string;
      description: string;
      price_cents: number;
      category: string;
      prep_minutes: number;
      available: boolean;
    }>(
      `SELECT id, name, description, price_cents, category, prep_minutes, available
       FROM menu_items
       WHERE restaurant_id = $1 AND available = true
       ORDER BY category ASC, name ASC`,
      [restaurantId],
    );
    return {
      restaurant: restRes.rows[0],
      items: itemsRes.rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        price: fromCents(row.price_cents),
        category: row.category,
        prep_minutes: row.prep_minutes,
        available: row.available,
      })),
    };
  }

  async createOrder(
    user: AuthUser,
    input: CreateOrderInput,
    idempotencyKey?: string,
  ): Promise<{ statusCode: number; body: OrderResponse; replayed: boolean }> {
    if (user.role !== 'customer') {
      throw new AppError(403, 'FORBIDDEN', 'Only customers can create orders');
    }
    if (idempotencyKey !== undefined && idempotencyKey.trim().length === 0) {
      throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key header cannot be empty');
    }

    const trimmedKey = idempotencyKey?.trim();
    const requestHash = trimmedKey ? hashOrderRequest(input) : '';

    const result = await withTransaction(this.db, async (client) => {
      if (trimmedKey) {
        const insertRes = await client.query(
          `INSERT INTO idempotency_keys (customer_id, key, request_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (customer_id, key) DO NOTHING
           RETURNING customer_id`,
          [user.id, trimmedKey, requestHash],
        );

        if (insertRes.rowCount === 0) {
          // Concurrent winner committed (or key already existed)
          const existingRes = await client.query<{
            request_hash: string;
            status_code: number | null;
            response_body: OrderResponse | null;
          }>(
            `SELECT request_hash, status_code, response_body
             FROM idempotency_keys
             WHERE customer_id = $1 AND key = $2`,
            [user.id, trimmedKey],
          );
          const existing = existingRes.rows[0];
          if (!existing) {
            throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Concurrent idempotency conflict, please retry');
          }
          if (existing.request_hash !== requestHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency-Key was already used with a different request body',
            );
          }
          if (existing.response_body) {
            return {
              statusCode: existing.status_code ?? 201,
              body: existing.response_body,
              replayed: true,
            };
          }
          throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Order creation is still in progress');
        }
      }

      // Fetch restaurant
      const restRes = await client.query<{
        id: string;
        lat: number;
        lng: number;
        avg_prep_minutes: number;
        is_open: boolean;
      }>(
        `SELECT id, lat, lng, avg_prep_minutes, is_open
         FROM restaurants
         WHERE id = $1`,
        [input.restaurant_id],
      );
      const restaurant = restRes.rows[0];
      if (!restaurant) {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
      }
      if (!restaurant.is_open) {
        throw new AppError(409, 'RESTAURANT_CLOSED', 'Restaurant is currently closed');
      }

      // Check whether this restaurant has a database menu
      const menuCountRes = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM menu_items WHERE restaurant_id = $1`,
        [restaurant.id],
      );
      const hasMenu = Number(menuCountRes.rows[0]?.count ?? 0) > 0;

      const resolvedItems = await this.resolveOrderItems(client, restaurant.id, hasMenu, input.items);

      let totalCents = 0;
      let maxPrepMinutes = restaurant.avg_prep_minutes;
      for (const item of resolvedItems) {
        totalCents += item.price_cents * item.quantity;
        if (item.prep_minutes > maxPrepMinutes) {
          maxPrepMinutes = item.prep_minutes;
        }
      }

      const providedLat = input.delivery?.lat ?? input.delivery_lat;
      const providedLng = input.delivery?.lng ?? input.delivery_lng;
      let deliveryLat: number;
      let deliveryLng: number;
      if (providedLat !== undefined && providedLng !== undefined) {
        deliveryLat = providedLat;
        deliveryLng = providedLng;
      } else {
        const nearby = offsetPointNear({ lat: restaurant.lat, lng: restaurant.lng }, 0.8);
        deliveryLat = nearby.lat;
        deliveryLng = nearby.lng;
      }

      const orderId = randomUUID();
      const orderRes = await client.query<OrderRow>(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, rider_id, status, payment_status,
           total_cents, currency, items_json, delivery_lat, delivery_lng,
           delivery_address, prep_minutes
         )
         VALUES ($1, $2, $3, NULL, 'PLACED', 'PENDING', $4, 'INR', $5::jsonb, $6, $7, $8, $9)
         RETURNING *`,
        [
          orderId,
          user.id,
          restaurant.id,
          totalCents,
          JSON.stringify(resolvedItems),
          deliveryLat,
          deliveryLng,
          input.delivery_address ?? '',
          maxPrepMinutes,
        ],
      );

      const order = orderRes.rows[0];
      await this.insertOrderEvent(client, {
        orderId: order.id,
        fromStatus: null,
        toStatus: 'PLACED',
        actorId: user.id,
        actorRole: user.role,
        eventType: 'ORDER_PLACED',
        metadata: { total: fromCents(totalCents), item_count: resolvedItems.length },
      });

      const responseBody = serializeOrder(order);

      if (trimmedKey) {
        await client.query(
          `UPDATE idempotency_keys
           SET status_code = 201, response_body = $3::jsonb, order_id = $4
           WHERE customer_id = $1 AND key = $2`,
          [user.id, trimmedKey, JSON.stringify(responseBody), order.id],
        );
      }

      return { statusCode: 201, body: responseBody, replayed: false };
    });

    if (!result.replayed && this.hooks.onOrderChanged) {
      await this.hooks.onOrderChanged(result.body.id, { type: 'status', order: result.body }).catch(() => {});
    }

    return result;
  }

  private async resolveOrderItems(
    client: PoolClient,
    restaurantId: string,
    hasMenu: boolean,
    items: OrderItemInput[],
  ): Promise<StoredOrderItem[]> {
    const resolved: StoredOrderItem[] = [];

    const menuItemIds = items
      .map((i) => i.menu_item_id)
      .filter((id): id is string => typeof id === 'string');

    let menuMap = new Map<string, { id: string; name: string; price_cents: number; prep_minutes: number; available: boolean }>();
    if (menuItemIds.length > 0) {
      const menuRes = await client.query<{
        id: string;
        name: string;
        price_cents: number;
        prep_minutes: number;
        available: boolean;
      }>(
        `SELECT id, name, price_cents, prep_minutes, available
         FROM menu_items
         WHERE restaurant_id = $1 AND id = ANY($2::uuid[])`,
        [restaurantId, menuItemIds],
      );
      menuMap = new Map(menuRes.rows.map((r) => [r.id, r]));
    }

    for (const item of items) {
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Item quantity must be a positive integer');
      }

      if (item.menu_item_id) {
        const dbItem = menuMap.get(item.menu_item_id);
        if (!dbItem) {
          throw new AppError(400, 'INVALID_MENU_ITEM', `Menu item ${item.menu_item_id} not found for this restaurant`);
        }
        if (!dbItem.available) {
          throw new AppError(409, 'MENU_ITEM_UNAVAILABLE', `Menu item ${dbItem.name} is currently unavailable`);
        }
        resolved.push({
          menu_item_id: dbItem.id,
          name: dbItem.name,
          quantity: item.quantity,
          price: fromCents(dbItem.price_cents),
          price_cents: dbItem.price_cents,
          prep_minutes: dbItem.prep_minutes,
        });
      } else {
        // Inline items allowed ONLY for restaurants with no menu rows
        if (hasMenu) {
          throw new AppError(
            400,
            'MENU_ITEM_REQUIRED',
            'This restaurant has a menu; items must reference menu_item_id',
          );
        }
        if (!item.name || item.name.trim().length === 0) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Inline item name is required');
        }
        if (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price <= 0) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Inline item price must be a positive number');
        }
        const priceCents = toCents(item.price);
        if (priceCents <= 0) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Inline item price must be at least 0.01');
        }
        resolved.push({
          name: item.name.trim(),
          quantity: item.quantity,
          price: fromCents(priceCents),
          price_cents: priceCents,
          prep_minutes: 10,
        });
      }
    }

    return resolved;
  }

  async getOrderById(user: AuthUser, orderId: string): Promise<OrderResponse> {
    const orderRes = await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    await this.assertCanReadOrder(this.db, user, order);

    const eventsRes = await this.db.query<OrderEventRow>(
      `SELECT * FROM order_events WHERE order_id = $1 ORDER BY id ASC`,
      [orderId],
    );
    return serializeOrder(order, eventsRes.rows);
  }

  async listOrders(user: AuthUser, limit = 50): Promise<OrderResponse[]> {
    const safeLimit = Math.min(200, Math.max(1, limit));
    let res;
    if (user.role === 'admin' && !user.isDemo) {
      res = await this.db.query<OrderRow>(
        `SELECT * FROM orders ORDER BY created_at DESC LIMIT $1`,
        [safeLimit],
      );
    } else if (user.role === 'admin' && user.isDemo) {
      res = await this.db.query<OrderRow>(
        `SELECT o.*
         FROM orders o
         JOIN users c ON c.id = o.customer_id
         JOIN users r ON r.id = o.restaurant_id
         WHERE c.is_demo = true AND r.is_demo = true
         ORDER BY o.created_at DESC
         LIMIT $1`,
        [safeLimit],
      );
    } else if (user.role === 'customer') {
      res = await this.db.query<OrderRow>(
        `SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [user.id, safeLimit],
      );
    } else if (user.role === 'restaurant') {
      res = await this.db.query<OrderRow>(
        `SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [user.id, safeLimit],
      );
    } else {
      res = await this.db.query<OrderRow>(
        `SELECT * FROM orders WHERE rider_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [user.id, safeLimit],
      );
    }
    return res.rows.map((r) => serializeOrder(r));
  }

  private async isDemoOrder(db: Pool | PoolClient, order: Pick<OrderRow, 'customer_id' | 'restaurant_id'>): Promise<boolean> {
    const check = await db.query<{ is_demo: boolean }>(
      `SELECT (c.is_demo AND r.is_demo) AS is_demo
       FROM users c, users r
       WHERE c.id = $1 AND r.id = $2`,
      [order.customer_id, order.restaurant_id],
    );
    return Boolean(check.rows[0]?.is_demo);
  }

  private async assertCanReadOrder(db: Pool | PoolClient, user: AuthUser, order: OrderRow): Promise<void> {
    if (user.role === 'admin') {
      if (user.isDemo && !(await this.isDemoOrder(db, order))) {
        throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot access non-demo orders');
      }
      return;
    }
    if (user.role === 'customer' && order.customer_id === user.id) return;
    if (user.role === 'restaurant' && order.restaurant_id === user.id) return;
    if (user.role === 'rider' && order.rider_id === user.id) return;
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view this order');
  }

  async updateOrderStatus(
    user: AuthUser,
    orderId: string,
    nextStatus: OrderStatus,
    reason?: string,
  ): Promise<OrderResponse> {
    if (nextStatus === 'PLACED') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Cannot transition back to PLACED');
    }

    const updatedOrder = await withTransaction(this.db, async (client) => {
      // Lock order FIRST (global lock order: order -> offer -> rider)
      const orderRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      }
      if (user.role === 'admin' && user.isDemo && !(await this.isDemoOrder(client, order))) {
        throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot modify non-demo orders');
      }

      if (nextStatus === 'CANCELLED') {
        return this.cancelOrderLocked(client, user, order, reason);
      }

      if (nextStatus === 'ACCEPTED') {
        return this.acceptOrderByRestaurantLocked(client, user, order);
      }

      if (nextStatus === 'READY') {
        return this.markOrderReadyLocked(client, user, order);
      }

      if (nextStatus === 'PICKED_UP') {
        return this.markOrderPickedUpLocked(client, user, order);
      }

      if (nextStatus === 'DELIVERED') {
        return this.markOrderDeliveredLocked(client, user, order);
      }

      throw new AppError(409, 'ILLEGAL_TRANSITION', `Unsupported status transition to ${nextStatus}`);
    });

    const response = serializeOrder(updatedOrder);

    if (nextStatus === 'READY' && this.hooks.onOrderReady) {
      // Enqueue dispatch job AFTER commit (never dispatch inside HTTP request)
      await this.hooks.onOrderReady(response.id);
    }

    if (this.hooks.onOrderChanged) {
      await this.hooks.onOrderChanged(response.id, { type: 'status', order: response }).catch(() => {});
    }

    return response;
  }

  private async acceptOrderByRestaurantLocked(
    client: PoolClient,
    user: AuthUser,
    order: OrderRow,
  ): Promise<OrderRow> {
    if (user.role !== 'restaurant' && user.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can accept an order');
    }
    if (user.role === 'restaurant' && order.restaurant_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'You do not own this order\'s restaurant');
    }
    if (order.status !== 'PLACED') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${order.status} to ACCEPTED`);
    }
    if (order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Cannot accept an unpaid order');
    }

    const updated = await client.query<OrderRow>(
      `UPDATE orders
       SET status = 'ACCEPTED', accepted_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'PLACED' AND payment_status = 'PAID'
       RETURNING *`,
      [order.id],
    );
    if (!updated.rows[0]) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order state changed concurrently');
    }

    await this.insertOrderEvent(client, {
      orderId: order.id,
      fromStatus: 'PLACED',
      toStatus: 'ACCEPTED',
      actorId: user.id,
      actorRole: user.role,
      eventType: 'ORDER_ACCEPTED',
    });
    return updated.rows[0];
  }

  private async markOrderReadyLocked(
    client: PoolClient,
    user: AuthUser,
    order: OrderRow,
  ): Promise<OrderRow> {
    if (user.role !== 'restaurant' && user.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can mark an order READY');
    }
    if (user.role === 'restaurant' && order.restaurant_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'You do not own this order\'s restaurant');
    }
    if (order.status !== 'ACCEPTED') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${order.status} to READY`);
    }

    const updated = await client.query<OrderRow>(
      `UPDATE orders
       SET status = 'READY', ready_at = now(), dispatch_enqueued_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'ACCEPTED'
       RETURNING *`,
      [order.id],
    );
    if (!updated.rows[0]) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order state changed concurrently');
    }

    await this.insertOrderEvent(client, {
      orderId: order.id,
      fromStatus: 'ACCEPTED',
      toStatus: 'READY',
      actorId: user.id,
      actorRole: user.role,
      eventType: 'ORDER_READY',
    });
    return updated.rows[0];
  }

  private async markOrderPickedUpLocked(
    client: PoolClient,
    user: AuthUser,
    order: OrderRow,
  ): Promise<OrderRow> {
    if (user.role !== 'rider') {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can mark an order PICKED_UP');
    }
    if (!order.rider_id || order.rider_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can mark this order PICKED_UP');
    }
    if (order.status !== 'READY') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${order.status} to PICKED_UP`);
    }

    const updated = await client.query<OrderRow>(
      `UPDATE orders
       SET status = 'PICKED_UP', picked_up_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'READY' AND rider_id = $2
       RETURNING *`,
      [order.id, user.id],
    );
    if (!updated.rows[0]) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order state changed concurrently');
    }

    await this.insertOrderEvent(client, {
      orderId: order.id,
      fromStatus: 'READY',
      toStatus: 'PICKED_UP',
      actorId: user.id,
      actorRole: user.role,
      eventType: 'ORDER_PICKED_UP',
    });
    return updated.rows[0];
  }

  private async markOrderDeliveredLocked(
    client: PoolClient,
    user: AuthUser,
    order: OrderRow,
  ): Promise<OrderRow> {
    if (user.role !== 'rider') {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can mark an order DELIVERED');
    }
    if (!order.rider_id || order.rider_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can mark this order DELIVERED');
    }
    if (order.status !== 'PICKED_UP') {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot transition order from ${order.status} to DELIVERED`);
    }

    const updated = await client.query<OrderRow>(
      `UPDATE orders
       SET status = 'DELIVERED', delivered_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'PICKED_UP' AND rider_id = $2
       RETURNING *`,
      [order.id, user.id],
    );
    if (!updated.rows[0]) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order state changed concurrently');
    }

    // Lock order -> rider (no offer involved). Release active_load exactly once.
    const riderUpdate = await client.query(
      `UPDATE riders
       SET active_load = active_load - 1
       WHERE id = $1 AND active_load >= 1`,
      [user.id],
    );
    if (riderUpdate.rowCount === 0) {
      throw new AppError(409, 'CAPACITY_STATE_ERROR', 'Rider active_load could not be decremented');
    }

    await this.insertOrderEvent(client, {
      orderId: order.id,
      fromStatus: 'PICKED_UP',
      toStatus: 'DELIVERED',
      actorId: user.id,
      actorRole: user.role,
      eventType: 'ORDER_DELIVERED',
    });
    return updated.rows[0];
  }

  private async cancelOrderLocked(
    client: PoolClient,
    user: AuthUser,
    order: OrderRow,
    reason?: string,
  ): Promise<OrderRow> {
    // Check ownership first
    if (user.role === 'customer') {
      if (order.customer_id !== user.id) {
        throw new AppError(403, 'FORBIDDEN', 'You do not own this order');
      }
      if (order.status !== 'PLACED') {
        throw new AppError(409, 'ILLEGAL_TRANSITION', `Customers can only cancel orders in PLACED status (current: ${order.status})`);
      }
    } else if (user.role === 'restaurant') {
      if (order.restaurant_id !== user.id) {
        throw new AppError(403, 'FORBIDDEN', 'You do not own this order\'s restaurant');
      }
      if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
        throw new AppError(
          409,
          'ILLEGAL_TRANSITION',
          `Restaurants can only cancel orders in PLACED or ACCEPTED status (current: ${order.status})`,
        );
      }
    } else if (user.role === 'admin') {
      if (!['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
        throw new AppError(409, 'ILLEGAL_TRANSITION', `Admins can only cancel orders before PICKED_UP (current: ${order.status})`);
      }
    } else {
      throw new AppError(403, 'FORBIDDEN', 'Riders cannot cancel orders');
    }

    const fromStatus = order.status;
    const assignedRiderId = order.rider_id;
    const nextPaymentStatus: PaymentStatus =
      order.payment_status === 'PAID' ? 'REFUND_PENDING' : order.payment_status;

    // 1. Order is already locked. Look for pending offers ONLY after locking the order!
    const pendingOfferRes = await client.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id
       FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING'
       FOR UPDATE`,
      [order.id],
    );
    const pendingOffer = pendingOfferRes.rows[0] ?? null;

    if (pendingOffer) {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = now()
         WHERE id = $1 AND status = 'PENDING'`,
        [pendingOffer.id],
      );
    }

    // 2. Lock affected rider(s) in sorted order (order -> offer -> rider)
    const riderIdsToLock = Array.from(
      new Set([pendingOffer?.rider_id, assignedRiderId].filter((id): id is string => Boolean(id))),
    ).sort();

    if (riderIdsToLock.length > 0) {
      await client.query(`SELECT id FROM riders WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`, [
        riderIdsToLock,
      ]);
    }

    if (pendingOffer) {
      await client.query(
        `UPDATE riders SET pending_offers = GREATEST(0, pending_offers - 1) WHERE id = $1`,
        [pendingOffer.rider_id],
      );
    }

    if (assignedRiderId) {
      await client.query(
        `UPDATE riders SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
        [assignedRiderId],
      );
    }

    // 3. Conditional order status update
    const updatedRes = await client.query<OrderRow>(
      `UPDATE orders
       SET status = 'CANCELLED',
           payment_status = $3,
           rider_id = NULL,
           cancelled_at = now(),
           cancel_reason = $4,
           updated_at = now()
       WHERE id = $1 AND status = $2
       RETURNING *`,
      [order.id, fromStatus, nextPaymentStatus, reason ?? null],
    );
    if (!updatedRes.rows[0]) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order state changed concurrently');
    }

    await this.insertOrderEvent(client, {
      orderId: order.id,
      fromStatus,
      toStatus: 'CANCELLED',
      actorId: user.id,
      actorRole: user.role,
      eventType: 'ORDER_CANCELLED',
      metadata: {
        reason: reason ?? null,
        refund_pending: nextPaymentStatus === 'REFUND_PENDING',
        cancelled_offer_id: pendingOffer?.id ?? null,
        released_rider_id: assignedRiderId,
      },
    });

    return updatedRes.rows[0];
  }

  private async insertOrderEvent(
    client: PoolClient,
    event: {
      orderId: string;
      fromStatus: string | null;
      toStatus: string | null;
      actorId: string | null;
      actorRole: string | null;
      eventType: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        event.orderId,
        event.fromStatus,
        event.toStatus,
        event.actorId,
        event.actorRole,
        event.eventType,
        JSON.stringify(event.metadata ?? {}),
      ],
    );
  }
}
