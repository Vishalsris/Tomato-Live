import type { Pool } from 'pg';
import { fromCents } from '../../shared/errors.js';
import type { AuthUser } from '../auth/auth.service.js';
import type { OrderEventRow, OrderRow } from '../orders/orders.service.js';
import type { EtaResult, EtaService } from '../tracking/eta.service.js';
import { classifyOrderDelay, type DelayClassification } from './delay.js';

export type SupportToolName = 'get_order' | 'get_order_timeline' | 'get_rider_eta';

export interface ToolOutcome<T = unknown> {
  ok: boolean;
  error?: 'ORDER_NOT_FOUND' | 'FORBIDDEN';
  data?: T;
}

export interface OrderFact {
  id: string;
  status: string;
  payment_status: string;
  total: number;
  currency: string;
  restaurant_id: string;
  rider_id: string | null;
  prep_minutes: number;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
}

export interface TimelineEventFact {
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_role: string | null;
  created_at: string;
}

export const SUPPORT_TOOL_DEFINITIONS = [
  {
    type: 'function' as const,
    function: {
      name: 'get_order' as SupportToolName,
      description: 'Read order status, payment status, total, and key timestamps for an order the caller may access.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: 'UUID of the order' },
        },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_order_timeline' as SupportToolName,
      description: 'Read chronological order_events timeline for an order the caller may access.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: 'UUID of the order' },
        },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_rider_eta' as SupportToolName,
      description: 'Compute the live rider ETA and breakdown for an order the caller may access.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string', description: 'UUID of the order' },
        },
        required: ['order_id'],
      },
    },
  },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SupportTools {
  constructor(
    private readonly db: Pool,
    private readonly etaService: EtaService,
  ) {}

  private async canAccessOrder(
    user: AuthUser,
    order: Pick<OrderRow, 'customer_id' | 'restaurant_id' | 'rider_id'>,
  ): Promise<boolean> {
    if (user.role === 'admin') {
      if (user.isDemo) {
        const demoCheck = await this.db.query<{ is_demo: boolean }>(
          `SELECT (c.is_demo AND r.is_demo) AS is_demo FROM users c, users r WHERE c.id = $1 AND r.id = $2`,
          [order.customer_id, order.restaurant_id],
        );
        return Boolean(demoCheck.rows[0]?.is_demo);
      }
      return true;
    }
    if (user.role === 'customer' && order.customer_id === user.id) return true;
    if (user.role === 'restaurant' && order.restaurant_id === user.id) return true;
    if (user.role === 'rider' && order.rider_id === user.id) return true;
    return false;
  }

  private async fetchScopedOrder(user: AuthUser, orderId: string): Promise<ToolOutcome<OrderRow>> {
    if (!UUID_RE.test(orderId)) {
      return { ok: false, error: 'ORDER_NOT_FOUND' };
    }
    const res = await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    const order = res.rows[0];
    if (!order) {
      return { ok: false, error: 'ORDER_NOT_FOUND' };
    }
    if (!(await this.canAccessOrder(user, order))) {
      return { ok: false, error: 'FORBIDDEN' };
    }
    return { ok: true, data: order };
  }

  async get_order(user: AuthUser, orderId: string): Promise<ToolOutcome<OrderFact>> {
    const res = await this.fetchScopedOrder(user, orderId);
    if (!res.ok || !res.data) return { ok: false, error: res.error };
    const o = res.data;
    return {
      ok: true,
      data: {
        id: o.id,
        status: o.status,
        payment_status: o.payment_status,
        total: fromCents(o.total_cents),
        currency: o.currency,
        restaurant_id: o.restaurant_id,
        rider_id: o.rider_id,
        prep_minutes: o.prep_minutes,
        created_at: o.created_at.toISOString(),
        accepted_at: o.accepted_at ? o.accepted_at.toISOString() : null,
        ready_at: o.ready_at ? o.ready_at.toISOString() : null,
        assigned_at: o.assigned_at ? o.assigned_at.toISOString() : null,
        picked_up_at: o.picked_up_at ? o.picked_up_at.toISOString() : null,
        delivered_at: o.delivered_at ? o.delivered_at.toISOString() : null,
        cancelled_at: o.cancelled_at ? o.cancelled_at.toISOString() : null,
      },
    };
  }

  async get_order_timeline(user: AuthUser, orderId: string): Promise<ToolOutcome<TimelineEventFact[]>> {
    const res = await this.fetchScopedOrder(user, orderId);
    if (!res.ok || !res.data) return { ok: false, error: res.error };
    const eventsRes = await this.db.query<OrderEventRow>(
      `SELECT event_type, from_status, to_status, actor_role, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY id ASC`,
      [orderId],
    );
    return {
      ok: true,
      data: eventsRes.rows.map((e) => ({
        event_type: e.event_type,
        from_status: e.from_status,
        to_status: e.to_status,
        actor_role: e.actor_role,
        created_at: e.created_at.toISOString(),
      })),
    };
  }

  async get_rider_eta(user: AuthUser, orderId: string): Promise<ToolOutcome<EtaResult>> {
    const res = await this.fetchScopedOrder(user, orderId);
    if (!res.ok || !res.data) return { ok: false, error: res.error };
    const eta = await this.etaService.computeOrderEta(orderId);
    if (!eta) return { ok: false, error: 'ORDER_NOT_FOUND' };
    return { ok: true, data: eta };
  }

  async getDelayClassification(user: AuthUser, orderId: string): Promise<ToolOutcome<DelayClassification>> {
    const res = await this.fetchScopedOrder(user, orderId);
    if (!res.ok || !res.data) return { ok: false, error: res.error };
    const order = res.data;
    const restRes = await this.db.query<{ lat: number; lng: number }>(
      `SELECT lat, lng FROM restaurants WHERE id = $1`,
      [order.restaurant_id],
    );
    const eventsRes = await this.db.query<Pick<OrderEventRow, 'event_type' | 'created_at'>>(
      `SELECT event_type, created_at FROM order_events WHERE order_id = $1 ORDER BY id ASC`,
      [order.id],
    );
    return {
      ok: true,
      data: classifyOrderDelay({
        order,
        restaurant: restRes.rows[0] ?? { lat: order.delivery_lat, lng: order.delivery_lng },
        events: eventsRes.rows,
      }),
    };
  }

  async executeTool(user: AuthUser, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const orderId = typeof args.order_id === 'string' ? args.order_id : '';
    switch (name) {
      case 'get_order':
        return this.get_order(user, orderId);
      case 'get_order_timeline':
        return this.get_order_timeline(user, orderId);
      case 'get_rider_eta':
        return this.get_rider_eta(user, orderId);
      default:
        return { ok: false, error: 'ORDER_NOT_FOUND' };
    }
  }
}
