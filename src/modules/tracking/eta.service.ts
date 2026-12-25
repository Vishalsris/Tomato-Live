import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { REDIS_KEYS } from '../../redis/client.js';
import { clampSpeedKmh, DEFAULT_SPEED_KMH, roadDistanceKm, travelMinutes } from '../../shared/geo.js';
import { evaluateBatchDetour } from '../dispatch/batching.js';
import type { OrderStatus } from '../orders/orders.service.js';

export interface RiderLivePosition {
  lat: number;
  lng: number;
  ts: number;
  speed_kmh: number;
}

export interface EtaResult {
  order_id: string;
  status: OrderStatus;
  eta_minutes: number | null;
  eta_seconds: number | null;
  eta_at: string | null;
  speed_kmh: number;
  distance_km: number;
  has_rider_location: boolean;
  rider_location: RiderLivePosition | null;
  breakdown: {
    remaining_prep_minutes: number;
    rider_to_restaurant_minutes: number;
    pickup_wait_minutes: number;
    restaurant_to_customer_minutes: number;
    batched_stop_detour_minutes: number;
  };
  computed_at: string;
}

const PICKUP_WAIT_MINUTES = 2;

export class EtaService {
  constructor(
    private readonly db: Pool,
    private readonly redis: Redis,
  ) {}

  async getRiderPosition(riderId: string): Promise<RiderLivePosition | null> {
    const meta = await this.redis.hgetall(REDIS_KEYS.riderMeta(riderId));
    if (meta.lat && meta.lng) {
      const lat = Number(meta.lat);
      const lng = Number(meta.lng);
      const ts = Number(meta.ts || Date.now());
      const speedKmh = clampSpeedKmh(Number(meta.speed_kmh || DEFAULT_SPEED_KMH));
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { lat, lng, ts, speed_kmh: Number(speedKmh.toFixed(2)) };
      }
    }
    return null;
  }

  async getActiveOrderIdsForRider(riderId: string): Promise<string[]> {
    const res = await this.db.query<{ id: string }>(
      `SELECT id
       FROM orders
       WHERE rider_id = $1
         AND status IN ('READY', 'PICKED_UP')`,
      [riderId],
    );
    return res.rows.map((r) => r.id);
  }

  async computeOrderEta(orderId: string, riderPosOverride?: RiderLivePosition | null): Promise<EtaResult | null> {
    const res = await this.db.query<{
      id: string;
      status: OrderStatus;
      rider_id: string | null;
      prep_minutes: number;
      accepted_at: Date | null;
      delivery_lat: number;
      delivery_lng: number;
      restaurant_lat: number;
      restaurant_lng: number;
    }>(
      `SELECT
         o.id,
         o.status,
         o.rider_id,
         o.prep_minutes,
         o.accepted_at,
         o.delivery_lat,
         o.delivery_lng,
         r.lat AS restaurant_lat,
         r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    const row = res.rows[0];
    if (!row) return null;

    const now = Date.now();
    const restaurantPt = { lat: row.restaurant_lat, lng: row.restaurant_lng };
    const customerPt = { lat: row.delivery_lat, lng: row.delivery_lng };

    const riderPos =
      riderPosOverride !== undefined
        ? riderPosOverride
        : row.rider_id
          ? await this.getRiderPosition(row.rider_id)
          : null;

    const speedKmh = riderPos ? clampSpeedKmh(riderPos.speed_kmh) : DEFAULT_SPEED_KMH;

    if (row.status === 'DELIVERED' || row.status === 'CANCELLED') {
      return {
        order_id: row.id,
        status: row.status,
        eta_minutes: 0,
        eta_seconds: 0,
        eta_at: null,
        speed_kmh: Number(speedKmh.toFixed(2)),
        distance_km: 0,
        has_rider_location: Boolean(riderPos),
        rider_location: riderPos,
        breakdown: {
          remaining_prep_minutes: 0,
          rider_to_restaurant_minutes: 0,
          pickup_wait_minutes: 0,
          restaurant_to_customer_minutes: 0,
          batched_stop_detour_minutes: 0,
        },
        computed_at: new Date(now).toISOString(),
      };
    }

    let remainingPrepMin = 0;
    if (row.status === 'PLACED') {
      remainingPrepMin = row.prep_minutes;
    } else if (row.status === 'ACCEPTED') {
      const elapsedMin = row.accepted_at ? Math.max(0, (now - row.accepted_at.getTime()) / 60_000) : 0;
      remainingPrepMin = Math.max(0, row.prep_minutes - elapsedMin);
    }

    let riderToRestaurantMin = 0;
    let pickupWaitMin = 0;
    let restToCustomerMin = 0;
    let totalDistanceKm = 0;

    if (row.status === 'PICKED_UP') {
      const origin = riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : restaurantPt;
      const dist = roadDistanceKm(origin, customerPt);
      totalDistanceKm = dist;
      restToCustomerMin = travelMinutes(dist, speedKmh);
    } else {
      pickupWaitMin = PICKUP_WAIT_MINUTES;
      const toCustomerDist = roadDistanceKm(restaurantPt, customerPt);
      restToCustomerMin = travelMinutes(toCustomerDist, speedKmh);
      totalDistanceKm = toCustomerDist;

      if (riderPos) {
        const toRestDist = roadDistanceKm({ lat: riderPos.lat, lng: riderPos.lng }, restaurantPt);
        riderToRestaurantMin = travelMinutes(toRestDist, speedKmh);
        totalDistanceKm += toRestDist;
      }
    }

    // Brief formula: remaining prep + rider to restaurant + pickup wait + restaurant to customer + batched stop detour
    let batchedDetourMin = 0;
    if (row.rider_id && (row.status === 'READY' || row.status === 'PICKED_UP')) {
      const siblingRes = await this.db.query<{
        id: string;
        status: 'READY' | 'PICKED_UP';
        delivery_lat: number;
        delivery_lng: number;
        restaurant_lat: number;
        restaurant_lng: number;
      }>(
        `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng, r.lat AS restaurant_lat, r.lng AS restaurant_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.rider_id = $1
           AND o.id <> $2
           AND o.status IN ('READY', 'PICKED_UP')
         LIMIT 1`,
        [row.rider_id, row.id],
      );
      const sibling = siblingRes.rows[0];
      if (sibling) {
        const check = evaluateBatchDetour({
          activeOrderStatus: row.status,
          activeRestaurant: restaurantPt,
          activeCustomer: customerPt,
          newRestaurant: { lat: sibling.restaurant_lat, lng: sibling.restaurant_lng },
          riderLocation: riderPos ? { lat: riderPos.lat, lng: riderPos.lng } : null,
          speedKmh,
          maxPickupKm: Number.POSITIVE_INFINITY,
          maxDetourMinutes: Number.POSITIVE_INFINITY,
        });
        batchedDetourMin = check.detour_minutes;
      }
    }

    const totalMinutes =
      remainingPrepMin + riderToRestaurantMin + pickupWaitMin + restToCustomerMin + batchedDetourMin;
    const roundedMin = Number(totalMinutes.toFixed(1));
    const etaSeconds = Math.max(0, Math.round(totalMinutes * 60));

    return {
      order_id: row.id,
      status: row.status,
      eta_minutes: roundedMin,
      eta_seconds: etaSeconds,
      eta_at: new Date(now + etaSeconds * 1000).toISOString(),
      speed_kmh: Number(speedKmh.toFixed(2)),
      distance_km: Number(totalDistanceKm.toFixed(2)),
      has_rider_location: Boolean(riderPos),
      rider_location: riderPos,
      breakdown: {
        remaining_prep_minutes: Number(remainingPrepMin.toFixed(1)),
        rider_to_restaurant_minutes: Number(riderToRestaurantMin.toFixed(1)),
        pickup_wait_minutes: Number(pickupWaitMin.toFixed(1)),
        restaurant_to_customer_minutes: Number(restToCustomerMin.toFixed(1)),
        batched_stop_detour_minutes: batchedDetourMin,
      },
      computed_at: new Date(now).toISOString(),
    };
  }
}
