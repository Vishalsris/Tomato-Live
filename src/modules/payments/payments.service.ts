import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/pool.js';
import { AppError, fromCents, toCents } from '../../shared/errors.js';
import type { AuthUser } from '../auth/auth.service.js';
import type { OrderRow } from '../orders/orders.service.js';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().finite().nonnegative(),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;

export function signWebhookPayload(secret: string, rawBody: Buffer, timestampSec: number): string {
  const mac = createHmac('sha256', secret);
  mac.update(Buffer.from(`${timestampSec}.`, 'utf8'));
  mac.update(rawBody);
  const hex = mac.digest('hex');
  return `t=${timestampSec},v1=${hex}`;
}

export function verifyWebhookSignature(
  secret: string,
  headerValue: string | undefined,
  rawBody: Buffer,
  toleranceSeconds: number = 300,
  nowSec: number = Math.floor(Date.now() / 1000),
): void {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  let timestampStr: string | undefined;
  let signatureHex: string | undefined;

  for (const part of headerValue.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === 't') timestampStr = v;
    if (k === 'v1') signatureHex = v;
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed signature timestamp');
  }
  if (!signatureHex || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed signature digest');
  }

  const timestampSec = Number(timestampStr);
  if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > toleranceSeconds) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Webhook signature timestamp is outside the allowed window');
  }

  const expectedMac = createHmac('sha256', secret);
  expectedMac.update(Buffer.from(`${timestampSec}.`, 'utf8'));
  expectedMac.update(rawBody);
  const expectedBuf = expectedMac.digest();
  const providedBuf = Buffer.from(signatureHex, 'hex');

  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  }
}

export interface PaymentsHooks {
  onPaymentUpdated?: (event: { order_id: string; payment_status: string; status: string }) => Promise<void>;
}

export class PaymentsService {
  constructor(
    private readonly db: Pool,
    private readonly webhookSecret: string,
    private readonly toleranceSeconds: number = 300,
    private hooks: PaymentsHooks = {},
  ) {}

  setHooks(hooks: PaymentsHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  async handleWebhook(
    signatureHeader: string | undefined,
    rawBody: Buffer,
  ): Promise<{ received: boolean; duplicate?: boolean; order_id?: string; payment_status?: string }> {
    verifyWebhookSignature(this.webhookSecret, signatureHeader, rawBody, this.toleranceSeconds);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
    }

    const payload = paymentWebhookSchema.parse(parsedJson);
    const amountTimes100 = payload.data.amount * 100;
    if (Math.abs(amountTimes100 - Math.round(amountTimes100)) > 1e-6) {
      throw new AppError(400, 'INVALID_AMOUNT', 'Webhook amount cannot have more than 2 decimal places');
    }
    const amountCents = toCents(payload.data.amount);

    const result = await withTransaction(this.db, async (client) => {
      // 1. Lock order first (ensures unknown order rolls back cleanly without recording event id)
      const orderRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [payload.data.order_id],
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for payment webhook');
      }

      // 2. Insert unique event id in the SAME transaction as the payment update
      const insertEventRes = await client.query(
        `INSERT INTO payment_events (id, order_id, event_type, amount_cents, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [payload.id, order.id, payload.type, amountCents, JSON.stringify(payload)],
      );

      if (insertEventRes.rowCount === 0) {
        return { received: true, duplicate: true };
      }

      // 3. Validate amount equals order total (mismatch throws -> rolls back event id too!)
      if (amountCents !== order.total_cents) {
        throw new AppError(
          400,
          'AMOUNT_MISMATCH',
          `Payment amount ${payload.data.amount} does not match order total ${fromCents(order.total_cents)}`,
          { expected: fromCents(order.total_cents), received: payload.data.amount },
        );
      }

      // 4. Second event for an already-paid/refund-pending/refunded order changes nothing
      if (order.payment_status !== 'PENDING') {
        return { received: true, duplicate: false, order_id: order.id, payment_status: order.payment_status };
      }

      // Payment arriving for a cancelled order marks refund_pending
      const nextPaymentStatus = order.status === 'CANCELLED' ? 'REFUND_PENDING' : 'PAID';
      const eventType = order.status === 'CANCELLED' ? 'PAYMENT_RECEIVED_AFTER_CANCEL' : 'PAYMENT_SUCCEEDED';

      await client.query(
        `UPDATE orders
         SET payment_status = $2, updated_at = now()
         WHERE id = $1`,
        [order.id, nextPaymentStatus],
      );

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
         VALUES ($1, $2, $2, NULL, 'system', $3, $4::jsonb)`,
        [
          order.id,
          order.status,
          eventType,
          JSON.stringify({ payment_event_id: payload.id, amount: payload.data.amount }),
        ],
      );

      return { received: true, duplicate: false, order_id: order.id, payment_status: nextPaymentStatus };
    });

    if (!result.duplicate && result.order_id && result.payment_status && this.hooks.onPaymentUpdated) {
      await this.hooks
        .onPaymentUpdated({
          order_id: result.order_id,
          payment_status: result.payment_status,
          status: result.payment_status,
        })
        .catch(() => {});
    }

    return result;
  }

  async createMockPaymentRequest(user: AuthUser, orderId: string): Promise<{ rawBody: Buffer; signature: string; eventId: string; amount: number }> {
    const orderRes = await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    if (user.role !== 'admin' && (user.role !== 'customer' || order.customer_id !== user.id)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the order customer or admin can pay this order');
    }
    if (user.role === 'admin' && user.isDemo) {
      const demoCheck = await this.db.query<{ is_demo: boolean }>(
        `SELECT (c.is_demo AND r.is_demo) AS is_demo FROM users c, users r WHERE c.id = $1 AND r.id = $2`,
        [order.customer_id, order.restaurant_id],
      );
      if (!demoCheck.rows[0]?.is_demo) {
        throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot pay non-demo orders');
      }
    }

    const eventId = `pay_${randomUUID()}`;
    const amount = fromCents(order.total_cents);
    const bodyObj: PaymentWebhookPayload = {
      id: eventId,
      type: 'payment.succeeded',
      data: {
        order_id: order.id,
        amount,
      },
    };
    const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const timestampSec = Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(this.webhookSecret, rawBody, timestampSec);

    return { rawBody, signature, eventId, amount };
  }
}
