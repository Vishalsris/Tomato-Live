import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { withTransaction } from '../../db/pool.js';
import { REDIS_KEYS } from '../../redis/client.js';
import { AppError } from '../../shared/errors.js';
import { DEFAULT_SPEED_KMH } from '../../shared/geo.js';
import type { AuthUser } from '../auth/auth.service.js';
import type { LocationsService } from '../locations/locations.service.js';
import type { OrderRow } from '../orders/orders.service.js';
import { evaluateBatchDetour } from './batching.js';
import type { DispatchQueues } from './dispatch.queue.js';

export interface DispatchOptions {
  startRadiusKm: number;
  maxRadiusKm: number;
  offerTtlMs: number;
  retryCooldownMs: number;
  riderStaleMs: number;
  noRiderBaseDelayMs: number;
  maxBackoffMs: number;
  batchMaxPickupKm?: number;
  batchMaxDetourMinutes?: number;
}

export interface DispatchResult {
  created: boolean;
  offer_id?: string;
  rider_id?: string;
  is_batched?: boolean;
  detour_minutes?: number;
  reason?: string;
  retry_delay_ms?: number;
}

export interface OfferActionResult {
  offer_id: string;
  order_id: string;
  status: string;
  rider_id: string;
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';
  round: number;
  distance_km: number;
  is_batched: boolean;
  expires_at: Date;
  responded_at: Date | null;
  created_at: Date;
  is_unexpired?: boolean;
  is_expired?: boolean;
}

export interface DispatchHooks {
  onRiderAssigned?: (event: { order_id: string; rider_id: string; offer_id: string }) => Promise<void>;
}

export class DispatchService {
  constructor(
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly locationsService: LocationsService,
    private readonly queues: DispatchQueues,
    private readonly options: DispatchOptions,
    private hooks: DispatchHooks = {},
  ) {}

  setHooks(hooks: DispatchHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  private radiusForAttempt(attempt: number): number {
    const start = this.options.startRadiusKm;
    const max = this.options.maxRadiusKm;
    if (attempt <= 0) return start;
    const expanded = start * Math.pow(2, attempt);
    return Math.min(max, expanded);
  }

  async dispatchOrder(orderId: string, attempt = 0): Promise<DispatchResult> {
    // Quick pre-check before querying Redis
    const preRes = await this.db.query<{
      id: string;
      status: string;
      rider_id: string | null;
      restaurant_id: string;
      dispatch_round: number;
      lat: number;
      lng: number;
      is_demo: boolean;
    }>(
      `SELECT o.id, o.status, o.rider_id, o.restaurant_id, o.dispatch_round, r.lat, r.lng,
              (cu.is_demo AND ru.is_demo) AS is_demo
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       JOIN users cu ON cu.id = o.customer_id
       JOIN users ru ON ru.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    const pre = preRes.rows[0];
    if (!pre || pre.status !== 'READY' || pre.rider_id !== null) {
      return { created: false, reason: 'NOT_ELIGIBLE' };
    }

    const radiusKm = this.radiusForAttempt(attempt);
    const geoRaw = (await this.redis.geosearch(
      REDIS_KEYS.ridersGeo,
      'FROMLONLAT',
      pre.lng,
      pre.lat,
      'BYRADIUS',
      radiusKm,
      'km',
      'ASC',
      'COUNT',
      100,
      'WITHDIST',
    )) as Array<[string, string]>;

    const geoCandidates = geoRaw.map(([riderId, distStr]) => ({
      riderId,
      distanceKm: Number(distStr),
    }));

    const onlineIds = new Set(
      await this.locationsService.filterOnlineRiderIds(
        geoCandidates.map((c) => c.riderId),
        this.options.riderStaleMs,
      ),
    );
    const onlineCandidates = geoCandidates.filter((c) => onlineIds.has(c.riderId));

    // Read previous offers for this order (for round tracking & cooldown enforcement)
    const prevOffersRes = await this.db.query<{
      rider_id: string;
      round: number;
      status: string;
      in_cooldown: boolean;
    }>(
      `SELECT
         rider_id,
         round,
         status,
         (
           status IN ('EXPIRED', 'REJECTED')
           AND COALESCE(responded_at, expires_at) > now() - ($2 * interval '1 millisecond')
         ) AS in_cooldown
       FROM dispatch_offers
       WHERE order_id = $1`,
      [orderId, this.options.retryCooldownMs],
    );

    const cooldownRiders = new Set<string>();
    const triedInCurrentRound = new Set<string>();
    for (const row of prevOffersRes.rows) {
      if (row.in_cooldown) cooldownRiders.add(row.rider_id);
      if (row.round === pre.dispatch_round) triedInCurrentRound.add(row.rider_id);
    }

    let chosenRound = pre.dispatch_round;
    let eligible = onlineCandidates.filter(
      (c) => !cooldownRiders.has(c.riderId) && !triedInCurrentRound.has(c.riderId),
    );

    // After all online riders within max radius have been tried in this round, allow non-cooldown riders in a new round
    if (eligible.length === 0 && radiusKm >= this.options.maxRadiusKm) {
      const nonCooldown = onlineCandidates.filter((c) => !cooldownRiders.has(c.riderId));
      if (nonCooldown.length > 0) {
        eligible = nonCooldown;
        chosenRound = pre.dispatch_round + 1;
      }
    }

    if (eligible.length === 0) {
      const retryDelayMs = Math.min(
        this.options.maxBackoffMs,
        Math.round(this.options.noRiderBaseDelayMs * Math.pow(1.5, Math.min(attempt, 8))),
      );
      await this.queues.enqueueDispatch(orderId, attempt + 1, retryDelayMs);
      return { created: false, reason: 'NO_RIDER_FOUND', retry_delay_ms: retryDelayMs };
    }

    // Prefer idle riders (active_load === 0) before batching onto busy riders (active_load === 1), nearest-first within each group
    // Also strictly isolate demo riders to demo orders so demo data can never intercept eval orders.
    const loadRes = await this.db.query<{
      id: string;
      active_load: number;
      pending_offers: number;
      capacity: number;
      is_demo: boolean;
    }>(
      `SELECT r.id, r.active_load, r.pending_offers, r.capacity, u.is_demo
       FROM riders r
       JOIN users u ON u.id = r.id
       WHERE r.id = ANY($1::uuid[])`,
      [eligible.map((c) => c.riderId)],
    );
    const loadMap = new Map(loadRes.rows.map((r) => [r.id, r]));
    const prioritized = [...eligible]
      .filter((c) => {
        const info = loadMap.get(c.riderId);
        if (!info) return false;
        if (info.is_demo !== pre.is_demo) return false;
        return info.active_load + info.pending_offers < info.capacity && info.active_load < 2;
      })
      .sort((a, b) => {
        const la = loadMap.get(a.riderId)?.active_load ?? 0;
        const lb = loadMap.get(b.riderId)?.active_load ?? 0;
        if (la !== lb) return la - lb;
        return a.distanceKm - b.distanceKm;
      });

    if (prioritized.length === 0) {
      const retryDelayMs = Math.min(
        this.options.maxBackoffMs,
        Math.round(this.options.noRiderBaseDelayMs * Math.pow(1.5, Math.min(attempt, 8))),
      );
      await this.queues.enqueueDispatch(orderId, attempt + 1, retryDelayMs);
      return { created: false, reason: 'ALL_CANDIDATES_AT_CAPACITY', retry_delay_ms: retryDelayMs };
    }

    // Create offer inside ONE transaction with strict lock order: order -> offer -> rider
    const txResult = await withTransaction(this.db, async (client) => {
      // 1. Lock ORDER first
      const orderRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const order = orderRes.rows[0];
      if (!order || order.status !== 'READY' || order.rider_id !== null) {
        return { created: false, reason: 'NOT_ELIGIBLE' } as DispatchResult;
      }

      // 2. Check/lock PENDING OFFER second
      const existingPending = await client.query<{ id: string }>(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' FOR UPDATE`,
        [orderId],
      );
      if (existingPending.rowCount && existingPending.rowCount > 0) {
        return { created: false, reason: 'ALREADY_HAS_PENDING_OFFER' } as DispatchResult;
      }

      // 3. Try reserving capacity slot on candidates (idle first, then eligible batched 2nd order)
      for (const candidate of prioritized) {
        const candLoad = loadMap.get(candidate.riderId);
        let isBatched = false;
        let detourMinutes = 0;

        if (candLoad && candLoad.active_load >= 1) {
          // Check batching eligibility: max 2 orders on 1 route, close pickups, < 5 min detour for first customer
          const activeOrdersRes = await client.query<{
            status: 'READY' | 'PICKED_UP';
            delivery_lat: number;
            delivery_lng: number;
            rest_lat: number;
            rest_lng: number;
          }>(
            `SELECT o.status, o.delivery_lat, o.delivery_lng, r.lat AS rest_lat, r.lng AS rest_lng
             FROM orders o
             JOIN restaurants r ON r.id = o.restaurant_id
             WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
            [candidate.riderId],
          );

          if (activeOrdersRes.rows.length !== 1) {
            continue;
          }
          const activeOrd = activeOrdersRes.rows[0];
          const riderMeta = await this.redis.hgetall(REDIS_KEYS.riderMeta(candidate.riderId));
          const riderPt =
            riderMeta.lat && riderMeta.lng
              ? { lat: Number(riderMeta.lat), lng: Number(riderMeta.lng) }
              : null;
          const speedKmh = Number(riderMeta.speed_kmh || DEFAULT_SPEED_KMH);

          const batchCheck = evaluateBatchDetour({
            activeOrderStatus: activeOrd.status,
            activeRestaurant: { lat: activeOrd.rest_lat, lng: activeOrd.rest_lng },
            activeCustomer: { lat: activeOrd.delivery_lat, lng: activeOrd.delivery_lng },
            newRestaurant: { lat: pre.lat, lng: pre.lng },
            riderLocation: riderPt,
            speedKmh,
            maxPickupKm: this.options.batchMaxPickupKm ?? 1.5,
            maxDetourMinutes: this.options.batchMaxDetourMinutes ?? 5,
          });
          if (!batchCheck.eligible) {
            continue;
          }
          isBatched = true;
          detourMinutes = batchCheck.detour_minutes;
        }

        const reserveRes = await client.query<{ id: string }>(
          `UPDATE riders
           SET pending_offers = pending_offers + 1
           WHERE id = $1
             AND active_load + pending_offers < capacity
           RETURNING id`,
          [candidate.riderId],
        );
        if (reserveRes.rowCount === 0) {
          continue;
        }

        const offerId = randomUUID();
        try {
          await client.query(
            `INSERT INTO dispatch_offers (
               id, order_id, rider_id, status, round, distance_km, is_batched, expires_at
             )
             VALUES ($1, $2, $3, 'PENDING', $4, $5, $7, now() + ($6 * interval '1 millisecond'))`,
            [
              offerId,
              orderId,
              candidate.riderId,
              chosenRound,
              Number(candidate.distanceKm.toFixed(3)),
              this.options.offerTtlMs,
              isBatched,
            ],
          );
        } catch (err: unknown) {
          // Partial unique index safety net for concurrent workers
          if ((err as { code?: string }).code === '23505') {
            throw new Error('CONCURRENT_PENDING_OFFER');
          }
          throw err;
        }

        await client.query(
          `UPDATE orders
           SET dispatch_attempts = dispatch_attempts + 1,
               dispatch_round = $2,
               updated_at = now()
           WHERE id = $1`,
          [orderId, chosenRound],
        );

        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
           VALUES ($1, 'READY', 'READY', NULL, 'system', 'OFFER_CREATED', $2::jsonb)`,
          [
            orderId,
            JSON.stringify({
              offer_id: offerId,
              rider_id: candidate.riderId,
              round: chosenRound,
              distance_km: Number(candidate.distanceKm.toFixed(3)),
              radius_km: radiusKm,
              is_batched: isBatched,
              detour_minutes: detourMinutes,
            }),
          ],
        );

        return {
          created: true,
          offer_id: offerId,
          rider_id: candidate.riderId,
          is_batched: isBatched,
          detour_minutes: detourMinutes,
        } as DispatchResult;
      }

      return { created: false, reason: 'ALL_CANDIDATES_AT_CAPACITY' } as DispatchResult;
    }).catch((err: unknown) => {
      if (err instanceof Error && err.message === 'CONCURRENT_PENDING_OFFER') {
        return { created: false, reason: 'ALREADY_HAS_PENDING_OFFER' } as DispatchResult;
      }
      throw err;
    });

    if (txResult.created && txResult.offer_id) {
      await this.queues.enqueueExpireOffer(txResult.offer_id, this.options.offerTtlMs);
      return txResult;
    }

    if (txResult.reason === 'ALL_CANDIDATES_AT_CAPACITY') {
      const retryDelayMs = Math.min(
        this.options.maxBackoffMs,
        Math.round(this.options.noRiderBaseDelayMs * Math.pow(1.5, Math.min(attempt, 8))),
      );
      await this.queues.enqueueDispatch(orderId, attempt + 1, retryDelayMs);
      return { ...txResult, retry_delay_ms: retryDelayMs };
    }

    return txResult;
  }

  async getRiderOffers(user: AuthUser, riderId: string): Promise<{ offers: Array<{ offer_id: string; order_id: string }> }> {
    if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view your own offers');
    }
    if (user.role === 'admin' && user.isDemo) {
      const check = await this.db.query<{ is_demo: boolean }>(`SELECT is_demo FROM users WHERE id = $1`, [riderId]);
      if (!check.rows[0]?.is_demo) {
        throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot access non-demo riders');
      }
    }

    const res = await this.db.query<{ id: string; order_id: string }>(
      `SELECT id, order_id
       FROM dispatch_offers
       WHERE rider_id = $1
         AND status = 'PENDING'
         AND expires_at > now()
       ORDER BY created_at DESC`,
      [riderId],
    );

    return {
      offers: res.rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
      })),
    };
  }

  async getRiderOfferDetails(user: AuthUser, riderId: string) {
    if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view your own offers');
    }
    if (user.role === 'admin' && user.isDemo) {
      const check = await this.db.query<{ is_demo: boolean }>(`SELECT is_demo FROM users WHERE id = $1`, [riderId]);
      if (!check.rows[0]?.is_demo) {
        throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot access non-demo riders');
      }
    }
    const res = await this.db.query<{
      id: string;
      order_id: string;
      distance_km: number;
      is_batched: boolean;
      expires_at: Date;
      created_at: Date;
      total_cents: number;
      restaurant_name: string;
      restaurant_lat: number;
      restaurant_lng: number;
      delivery_lat: number;
      delivery_lng: number;
    }>(
      `SELECT
         d.id, d.order_id, d.distance_km, d.is_batched, d.expires_at, d.created_at,
         o.total_cents,
         r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         o.delivery_lat, o.delivery_lng
       FROM dispatch_offers d
       JOIN orders o ON o.id = d.order_id
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE d.rider_id = $1
         AND d.status = 'PENDING'
         AND d.expires_at > now()
       ORDER BY d.created_at DESC`,
      [riderId],
    );
    return {
      offers: res.rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
        distance_km: Number(r.distance_km),
        is_batched: r.is_batched,
        expires_at: r.expires_at.toISOString(),
        created_at: r.created_at.toISOString(),
        total: Number((r.total_cents / 100).toFixed(2)),
        restaurant_name: r.restaurant_name,
        restaurant_lat: r.restaurant_lat,
        restaurant_lng: r.restaurant_lng,
        delivery_lat: r.delivery_lat,
        delivery_lng: r.delivery_lng,
      })),
    };
  }

  async acceptOffer(user: AuthUser, riderId: string, offerId: string): Promise<OfferActionResult> {
    if (user.role !== 'rider' || user.id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Only the offered rider can accept this offer');
    }

    // Read order_id WITHOUT a lock so we lock strictly in order: order -> offer -> rider
    const lookupRes = await this.db.query<{ order_id: string; rider_id: string }>(
      `SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`,
      [offerId],
    );
    const lookup = lookupRes.rows[0];
    if (!lookup) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    if (lookup.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }

    const result = await withTransaction(this.db, async (client) => {
      // 1. Lock ORDER first
      const orderRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [lookup.order_id],
      );
      const order = orderRes.rows[0];

      // 2. Lock and re-check OFFER second (using database time now())
      const offerRes = await client.query<OfferRow>(
        `SELECT *, (expires_at > now()) AS is_unexpired
         FROM dispatch_offers
         WHERE id = $1 AND rider_id = $2
         FOR UPDATE`,
        [offerId, riderId],
      );
      const offer = offerRes.rows[0];
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
      }

      // Repeating a successful accept returns 200 idempotently
      if (offer.status === 'ACCEPTED') {
        return {
          result: {
            offer_id: offer.id,
            order_id: offer.order_id,
            status: 'ACCEPTED',
            rider_id: riderId,
          },
          newlyAssigned: false,
        };
      }

      if (offer.status !== 'PENDING' || !offer.is_unexpired) {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer is no longer pending or has expired');
      }

      if (!order || order.status !== 'READY' || order.rider_id !== null) {
        throw new AppError(409, 'ORDER_TAKEN', 'Order is no longer available for assignment');
      }

      // 3. Lock RIDER third and move slot from pending_offers -> active_load
      const riderRes = await client.query<{
        id: string;
        capacity: number;
        active_load: number;
        pending_offers: number;
      }>(
        `SELECT id, capacity, active_load, pending_offers
         FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [riderId],
      );
      const rider = riderRes.rows[0];
      if (
        !rider ||
        rider.pending_offers < 1 ||
        rider.active_load >= rider.capacity ||
        rider.active_load + rider.pending_offers > rider.capacity
      ) {
        throw new AppError(409, 'AT_CAPACITY', 'Rider has no available reserved capacity for this offer');
      }

      const offerUpd = await client.query(
        `UPDATE dispatch_offers
         SET status = 'ACCEPTED', responded_at = now()
         WHERE id = $1 AND status = 'PENDING' AND expires_at > now()`,
        [offerId],
      );
      if (offerUpd.rowCount === 0) {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired before acceptance completed');
      }

      const orderUpd = await client.query(
        `UPDATE orders
         SET rider_id = $2, assigned_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
        [order.id, riderId],
      );
      if (orderUpd.rowCount === 0) {
        throw new AppError(409, 'ORDER_TAKEN', 'Order was already taken');
      }

      const riderUpd = await client.query(
        `UPDATE riders
         SET pending_offers = pending_offers - 1,
             active_load = active_load + 1
         WHERE id = $1
           AND pending_offers >= 1
           AND active_load + pending_offers <= capacity`,
        [riderId],
      );
      if (riderUpd.rowCount === 0) {
        throw new AppError(409, 'AT_CAPACITY', 'Rider is at capacity');
      }

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
         VALUES ($1, 'READY', 'READY', $2, 'rider', 'RIDER_ASSIGNED', $3::jsonb)`,
        [order.id, riderId, JSON.stringify({ offer_id: offerId, rider_id: riderId })],
      );

      return {
        result: {
          offer_id: offer.id,
          order_id: offer.order_id,
          status: 'ACCEPTED',
          rider_id: riderId,
        },
        newlyAssigned: true,
      };
    });

    if (result.newlyAssigned && this.hooks.onRiderAssigned) {
      await this.hooks
        .onRiderAssigned({
          order_id: result.result.order_id,
          rider_id: riderId,
          offer_id: result.result.offer_id,
        })
        .catch(() => {});
    }

    return result.result;
  }

  async rejectOffer(user: AuthUser, riderId: string, offerId: string): Promise<OfferActionResult> {
    if (user.role !== 'rider' || user.id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Only the offered rider can reject this offer');
    }

    // Read order_id WITHOUT a lock (lock order: order -> offer -> rider)
    const lookupRes = await this.db.query<{ order_id: string; rider_id: string }>(
      `SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`,
      [offerId],
    );
    const lookup = lookupRes.rows[0];
    if (!lookup) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    }
    if (lookup.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }

    const result = await withTransaction(this.db, async (client) => {
      // 1. Lock ORDER
      const orderRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [lookup.order_id],
      );
      const order = orderRes.rows[0];

      // 2. Lock OFFER
      const offerRes = await client.query<OfferRow>(
        `SELECT * FROM dispatch_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE`,
        [offerId, riderId],
      );
      const offer = offerRes.rows[0];
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
      }
      if (offer.status === 'REJECTED') {
        return {
          result: { offer_id: offer.id, order_id: offer.order_id, status: 'REJECTED', rider_id: riderId },
          redispatch: false,
        };
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_EXPIRED', `Cannot reject offer in status ${offer.status}`);
      }

      // 3. Lock RIDER
      await client.query(`SELECT id FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);

      await client.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`,
        [offerId],
      );
      await client.query(
        `UPDATE riders SET pending_offers = GREATEST(0, pending_offers - 1) WHERE id = $1`,
        [riderId],
      );
      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
         VALUES ($1, $2, $2, $3, 'rider', 'OFFER_REJECTED', $4::jsonb)`,
        [offer.order_id, order?.status ?? 'READY', riderId, JSON.stringify({ offer_id: offerId, rider_id: riderId })],
      );

      return {
        result: { offer_id: offer.id, order_id: offer.order_id, status: 'REJECTED', rider_id: riderId },
        redispatch: Boolean(order && order.status === 'READY' && order.rider_id === null),
      };
    });

    if (result.redispatch) {
      await this.queues.enqueueDispatch(result.result.order_id, 0);
    }
    return result.result;
  }

  async expireOffer(offerId: string): Promise<{ expired: boolean; order_id?: string }> {
    // Read order_id WITHOUT a lock (lock order: order -> offer -> rider)
    const lookupRes = await this.db.query<{ order_id: string }>(
      `SELECT order_id FROM dispatch_offers WHERE id = $1`,
      [offerId],
    );
    const lookup = lookupRes.rows[0];
    if (!lookup) {
      return { expired: false };
    }

    const tx = await withTransaction(this.db, async (client) => {
      // 1. Lock ORDER
      const orderRes = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [lookup.order_id],
      );
      const order = orderRes.rows[0];

      // 2. Lock OFFER and check expiry with DB time
      const offerRes = await client.query<OfferRow>(
        `SELECT *, (expires_at <= now()) AS is_expired
         FROM dispatch_offers
         WHERE id = $1
         FOR UPDATE`,
        [offerId],
      );
      const offer = offerRes.rows[0];
      if (!offer || offer.status !== 'PENDING' || !offer.is_expired) {
        return { expired: false, redispatch: false };
      }

      // 3. Lock RIDER
      await client.query(`SELECT id FROM riders WHERE id = $1 FOR UPDATE`, [offer.rider_id]);

      const upd = await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = now()
         WHERE id = $1 AND status = 'PENDING' AND expires_at <= now()`,
        [offerId],
      );
      if (upd.rowCount === 0) {
        return { expired: false, redispatch: false };
      }

      await client.query(
        `UPDATE riders SET pending_offers = GREATEST(0, pending_offers - 1) WHERE id = $1`,
        [offer.rider_id],
      );

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, event_type, metadata)
         VALUES ($1, $2, $2, NULL, 'system', 'OFFER_EXPIRED', $3::jsonb)`,
        [offer.order_id, order?.status ?? 'READY', JSON.stringify({ offer_id: offerId, rider_id: offer.rider_id })],
      );

      return {
        expired: true,
        order_id: offer.order_id,
        redispatch: Boolean(order && order.status === 'READY' && order.rider_id === null),
      };
    });

    if (tx.expired && tx.redispatch && tx.order_id) {
      await this.queues.enqueueDispatch(tx.order_id, 0);
    }

    return { expired: tx.expired, order_id: tx.order_id };
  }

  async sweepOnce(): Promise<{
    stale_riders_removed: number;
    offers_expired: number;
    stuck_orders_recovered: number;
  }> {
    const stale = await this.locationsService.sweepSilentRiders(this.options.riderStaleMs);

    // Expire overdue pending offers whose delayed BullMQ job may have been lost
    const overdueRes = await this.db.query<{ id: string }>(
      `SELECT id
       FROM dispatch_offers
       WHERE status = 'PENDING' AND expires_at <= now()
       ORDER BY expires_at ASC
       LIMIT 100`,
    );
    let offersExpired = 0;
    for (const row of overdueRes.rows) {
      const res = await this.expireOffer(row.id);
      if (res.expired) offersExpired++;
    }

    // Recover stuck READY unassigned orders with no PENDING offer
    const stuckRes = await this.db.query<{ id: string; dispatch_attempts: number }>(
      `SELECT o.id, o.dispatch_attempts
       FROM orders o
       LEFT JOIN dispatch_offers d ON d.order_id = o.id AND d.status = 'PENDING'
       WHERE o.status = 'READY'
         AND o.rider_id IS NULL
         AND d.id IS NULL
       ORDER BY o.ready_at ASC NULLS FIRST
       LIMIT 100`,
    );
    for (const row of stuckRes.rows) {
      await this.queues.enqueueDispatch(row.id, row.dispatch_attempts);
    }

    return {
      stale_riders_removed: stale.removed,
      offers_expired: offersExpired,
      stuck_orders_recovered: stuckRes.rows.length,
    };
  }
}
