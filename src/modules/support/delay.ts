import { roadDistanceKm, travelMinutes, DEFAULT_SPEED_KMH } from '../../shared/geo.js';
import type { OrderEventRow, OrderRow } from '../orders/orders.service.js';

export type DelayReason =
  | 'PREP_DELAY'
  | 'NO_RIDER'
  | 'OFFER_TIMEOUTS'
  | 'TRAVEL_DELAY'
  | 'PAYMENT_PENDING'
  | 'ON_TIME';

export interface DelayClassification {
  reason: DelayReason;
  explanation: string;
  metrics: {
    prep_elapsed_minutes: number | null;
    prep_promised_minutes: number;
    dispatch_wait_minutes: number | null;
    expired_offers: number;
    rejected_offers: number;
    travel_elapsed_minutes: number | null;
    travel_expected_minutes: number;
  };
}

export interface DelayInput {
  order: Pick<
    OrderRow,
    | 'status'
    | 'payment_status'
    | 'rider_id'
    | 'prep_minutes'
    | 'created_at'
    | 'accepted_at'
    | 'ready_at'
    | 'assigned_at'
    | 'picked_up_at'
    | 'delivered_at'
    | 'delivery_lat'
    | 'delivery_lng'
  >;
  restaurant: { lat: number; lng: number };
  events: Array<Pick<OrderEventRow, 'event_type' | 'created_at'>>;
  nowMs?: number;
}

const PREP_GRACE_MINUTES = 3;
const NO_RIDER_THRESHOLD_MINUTES = 2;
const TRAVEL_GRACE_MINUTES = 5;

export function classifyOrderDelay(input: DelayInput): DelayClassification {
  const nowMs = input.nowMs ?? Date.now();
  const { order, restaurant, events } = input;

  const expiredOffers = events.filter((e) => e.event_type === 'OFFER_EXPIRED').length;
  const rejectedOffers = events.filter((e) => e.event_type === 'OFFER_REJECTED').length;

  const prepElapsedMin = order.accepted_at
    ? Math.max(0, ((order.ready_at ? order.ready_at.getTime() : nowMs) - order.accepted_at.getTime()) / 60_000)
    : null;

  const dispatchWaitMin = order.ready_at
    ? Math.max(0, ((order.assigned_at ? order.assigned_at.getTime() : nowMs) - order.ready_at.getTime()) / 60_000)
    : null;

  const travelDistKm = roadDistanceKm(restaurant, { lat: order.delivery_lat, lng: order.delivery_lng });
  const travelExpectedMin = travelMinutes(travelDistKm, DEFAULT_SPEED_KMH);

  const travelElapsedMin = order.picked_up_at
    ? Math.max(0, ((order.delivered_at ? order.delivered_at.getTime() : nowMs) - order.picked_up_at.getTime()) / 60_000)
    : null;

  const metrics = {
    prep_elapsed_minutes: prepElapsedMin !== null ? Number(prepElapsedMin.toFixed(1)) : null,
    prep_promised_minutes: order.prep_minutes,
    dispatch_wait_minutes: dispatchWaitMin !== null ? Number(dispatchWaitMin.toFixed(1)) : null,
    expired_offers: expiredOffers,
    rejected_offers: rejectedOffers,
    travel_elapsed_minutes: travelElapsedMin !== null ? Number(travelElapsedMin.toFixed(1)) : null,
    travel_expected_minutes: Number(travelExpectedMin.toFixed(1)),
  };

  // Rule 1: Payment still pending on a live order
  if (order.payment_status === 'PENDING' && order.status !== 'CANCELLED') {
    return {
      reason: 'PAYMENT_PENDING',
      explanation: 'Order is awaiting payment confirmation before the restaurant can accept it.',
      metrics,
    };
  }

  // Rule 2: Repeated offer timeouts or rejections slowed dispatch
  if (expiredOffers >= 2 || (expiredOffers >= 1 && (order.rider_id === null || (dispatchWaitMin ?? 0) >= NO_RIDER_THRESHOLD_MINUTES))) {
    return {
      reason: 'OFFER_TIMEOUTS',
      explanation: `${expiredOffers} dispatch offer(s) timed out${rejectedOffers > 0 ? ` and ${rejectedOffers} were rejected` : ''}.`,
      metrics,
    };
  }

  // Rule 3: No rider assigned promptly after READY
  if (
    order.status !== 'CANCELLED' &&
    order.ready_at &&
    ((order.rider_id === null && (dispatchWaitMin ?? 0) >= NO_RIDER_THRESHOLD_MINUTES) ||
      (dispatchWaitMin !== null && dispatchWaitMin >= NO_RIDER_THRESHOLD_MINUTES + 1))
  ) {
    return {
      reason: 'NO_RIDER',
      explanation: `Order waited ${metrics.dispatch_wait_minutes} min after READY for an available rider.`,
      metrics,
    };
  }

  // Rule 4: Kitchen prep exceeded promised prep time + grace
  if (prepElapsedMin !== null && prepElapsedMin > order.prep_minutes + PREP_GRACE_MINUTES) {
    return {
      reason: 'PREP_DELAY',
      explanation: `Preparation took ${metrics.prep_elapsed_minutes} min vs ${order.prep_minutes} min target.`,
      metrics,
    };
  }

  // Rule 5: Delivery leg took longer than road estimate + grace
  if (travelElapsedMin !== null && travelElapsedMin > travelExpectedMin + TRAVEL_GRACE_MINUTES) {
    return {
      reason: 'TRAVEL_DELAY',
      explanation: `Delivery travel took ${metrics.travel_elapsed_minutes} min vs ${metrics.travel_expected_minutes} min expected.`,
      metrics,
    };
  }

  return {
    reason: 'ON_TIME',
    explanation: 'Order progression is within expected timing targets.',
    metrics,
  };
}
