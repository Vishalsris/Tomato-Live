import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { withTransaction } from '../../db/pool.js';
import { REDIS_KEYS } from '../../redis/client.js';
import { offsetPointNear, type LatLng } from '../../shared/geo.js';
import type { AuthService } from '../auth/auth.service.js';

export interface CreateEvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: LatLng;
  rider_capacity?: number;
}

export interface EvalActorsResult {
  riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }>;
  restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
  customers: Array<{ id: string; token: string }>;
}

// Non-usable placeholder hash for token-authenticated eval actors
const EVAL_PASSWORD_HASH = 'eval-no-password-login';

export class EvalService {
  constructor(
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly authService: AuthService,
  ) {}

  async createActors(input: CreateEvalActorsInput): Promise<EvalActorsResult> {
    const batchTag = randomUUID().slice(0, 8);
    const capacity = input.rider_capacity ?? 2;

    const riderIds: string[] = [];
    const riderEmails: string[] = [];
    const riderNames: string[] = [];
    const riderCaps: number[] = [];
    const riderPoints: LatLng[] = [];

    for (let i = 0; i < input.riders; i++) {
      riderIds.push(randomUUID());
      riderEmails.push(`eval-rider-${batchTag}-${i}@eval.local`);
      riderNames.push(`Eval Rider ${batchTag}-${i}`);
      riderCaps.push(capacity);
      riderPoints.push(offsetPointNear(input.near, 1.5, i + 1));
    }

    const restIds: string[] = [];
    const restEmails: string[] = [];
    const restNames: string[] = [];
    const restAddrs: string[] = [];
    const restLats: number[] = [];
    const restLngs: number[] = [];

    for (let i = 0; i < input.restaurants; i++) {
      const pt = offsetPointNear(input.near, 1.0, i + 1001);
      restIds.push(randomUUID());
      restEmails.push(`eval-rest-${batchTag}-${i}@eval.local`);
      restNames.push(`Eval Kitchen ${batchTag}-${i}`);
      restAddrs.push(`Eval Block ${i + 1}`);
      restLats.push(pt.lat);
      restLngs.push(pt.lng);
    }

    const custIds: string[] = [];
    const custEmails: string[] = [];
    const custNames: string[] = [];

    for (let i = 0; i < input.customers; i++) {
      custIds.push(randomUUID());
      custEmails.push(`eval-cust-${batchTag}-${i}@eval.local`);
      custNames.push(`Eval Customer ${batchTag}-${i}`);
    }

    // Bulk inserts inside a single transaction
    await withTransaction(this.db, async (client) => {
      const allIds = [...riderIds, ...restIds, ...custIds];
      const allEmails = [...riderEmails, ...restEmails, ...custEmails];
      const allNames = [...riderNames, ...restNames, ...custNames];
      const allRoles = [
        ...riderIds.map(() => 'rider'),
        ...restIds.map(() => 'restaurant'),
        ...custIds.map(() => 'customer'),
      ];

      if (allIds.length > 0) {
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, role, is_eval, is_demo)
           SELECT u.id, u.email, $5, u.name, u.role, true, false
           FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[])
             AS u(id, email, name, role)`,
          [allIds, allEmails, allNames, allRoles, EVAL_PASSWORD_HASH],
        );
      }

      if (riderIds.length > 0) {
        await client.query(
          `INSERT INTO riders (id, capacity, active_load, pending_offers, vehicle_type, is_online, smoothed_speed_kmh)
           SELECT r.id, r.capacity, 0, 0, 'bike', true, 20
           FROM UNNEST($1::uuid[], $2::int[]) AS r(id, capacity)`,
          [riderIds, riderCaps],
        );
      }

      if (restIds.length > 0) {
        await client.query(
          `INSERT INTO restaurants (id, name, address, lat, lng, avg_prep_minutes, is_open)
           SELECT r.id, r.name, r.address, r.lat, r.lng, 10, true
           FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::double precision[], $5::double precision[])
             AS r(id, name, address, lat, lng)`,
          [restIds, restNames, restAddrs, restLats, restLngs],
        );
      }
    });

    // Seed initial rider locations in Redis GEO + lastseen in a single pipeline
    if (riderIds.length > 0) {
      const nowMs = Date.now();
      const pipeline = this.redis.pipeline();
      for (let i = 0; i < riderIds.length; i++) {
        const pt = riderPoints[i];
        pipeline.geoadd(REDIS_KEYS.ridersGeo, pt.lng, pt.lat, riderIds[i]);
        pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderIds[i]);
        pipeline.hset(REDIS_KEYS.riderMeta(riderIds[i]), {
          lat: String(pt.lat),
          lng: String(pt.lng),
          ts: String(nowMs),
          speed_kmh: '20',
          is_eval: '1',
        });
      }
      await pipeline.exec();
    }

    // Issue JWTs concurrently
    const [riders, restaurants, customers] = await Promise.all([
      Promise.all(
        riderIds.map(async (id, i) => ({
          id,
          capacity: riderCaps[i],
          lat: riderPoints[i].lat,
          lng: riderPoints[i].lng,
          token: await this.authService.signToken({
            id,
            role: 'rider',
            name: riderNames[i],
            email: riderEmails[i],
            isEval: true,
            isDemo: false,
          }),
        })),
      ),
      Promise.all(
        restIds.map(async (id, i) => ({
          id,
          lat: restLats[i],
          lng: restLngs[i],
          token: await this.authService.signToken({
            id,
            role: 'restaurant',
            name: restNames[i],
            email: restEmails[i],
            isEval: true,
            isDemo: false,
          }),
        })),
      ),
      Promise.all(
        custIds.map(async (id, i) => ({
          id,
          token: await this.authService.signToken({
            id,
            role: 'customer',
            name: custNames[i],
            email: custEmails[i],
            isEval: true,
            isDemo: false,
          }),
        })),
      ),
    ]);

    return { riders, restaurants, customers };
  }
}
