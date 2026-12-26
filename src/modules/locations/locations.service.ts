import type { Redis } from 'ioredis';
import { REDIS_KEYS } from '../../redis/client.js';
import { AppError } from '../../shared/errors.js';
import { DEFAULT_SPEED_KMH, roadDistanceKm, smoothSpeedKmh } from '../../shared/geo.js';
import type { AuthUser } from '../auth/auth.service.js';

export interface RiderLocationPing {
  lat: number;
  lng: number;
  ts?: number;
}

export interface RiderLocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  ts: number;
  speed_kmh: number;
}

export interface LocationsHooks {
  onLocationUpdated?: (snapshot: RiderLocationSnapshot) => Promise<void>;
}

export class LocationsService {
  constructor(
    private readonly redis: Redis,
    private hooks: LocationsHooks = {},
  ) {}

  setHooks(hooks: LocationsHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  async recordPing(user: AuthUser, riderId: string, ping: RiderLocationPing): Promise<RiderLocationSnapshot> {
    if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
    }
    if (user.role === 'admin' && user.isDemo) {
      throw new AppError(403, 'FORBIDDEN', 'Demo admin cannot update rider locations');
    }

    const nowMs = ping.ts !== undefined ? this.normalizeTimestampMs(ping.ts) : Date.now();
    const metaKey = REDIS_KEYS.riderMeta(riderId);

    const prev = await this.redis.hgetall(metaKey);
    let speedKmh = DEFAULT_SPEED_KMH;

    if (prev.lat && prev.lng && prev.ts) {
      const prevLat = Number(prev.lat);
      const prevLng = Number(prev.lng);
      const prevTs = Number(prev.ts);
      const prevSpeed = Number(prev.speed_kmh || DEFAULT_SPEED_KMH);
      const dtSec = (nowMs - prevTs) / 1000;
      if (dtSec > 0.5 && dtSec < 300) {
        const distKm = roadDistanceKm({ lat: prevLat, lng: prevLng }, { lat: ping.lat, lng: ping.lng });
        const measuredKmh = distKm / (dtSec / 3600);
        speedKmh = smoothSpeedKmh(prevSpeed, measuredKmh);
      } else {
        speedKmh = Number.isFinite(prevSpeed) ? prevSpeed : DEFAULT_SPEED_KMH;
      }
    }

    // Zero database write per ping: Redis GEO + lastseen ZSET + small meta hash only
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(REDIS_KEYS.ridersGeo, ping.lng, ping.lat, riderId);
    pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
    pipeline.hset(metaKey, {
      lat: String(ping.lat),
      lng: String(ping.lng),
      ts: String(nowMs),
      speed_kmh: String(Number(speedKmh.toFixed(2))),
    });
    await pipeline.exec();

    const snapshot: RiderLocationSnapshot = {
      rider_id: riderId,
      lat: ping.lat,
      lng: ping.lng,
      ts: nowMs,
      speed_kmh: Number(speedKmh.toFixed(2)),
    };

    if (this.hooks.onLocationUpdated) {
      await this.hooks.onLocationUpdated(snapshot).catch(() => {});
    }

    return snapshot;
  }

  async sweepSilentRiders(staleMs: number, nowMs: number = Date.now()): Promise<{ removed: number; riderIds: string[] }> {
    const cutoffMs = nowMs - staleMs;
    const staleIds = await this.redis.zrangebyscore(REDIS_KEYS.ridersLastSeen, '-inf', cutoffMs);
    if (staleIds.length === 0) {
      return { removed: 0, riderIds: [] };
    }

    const pipeline = this.redis.pipeline();
    pipeline.zrem(REDIS_KEYS.ridersGeo, ...staleIds);
    pipeline.zrem(REDIS_KEYS.ridersLastSeen, ...staleIds);
    await pipeline.exec();

    return { removed: staleIds.length, riderIds: staleIds };
  }

  async isRiderOnline(riderId: string, staleMs: number, nowMs: number = Date.now()): Promise<boolean> {
    const lastSeen = await this.redis.zscore(REDIS_KEYS.ridersLastSeen, riderId);
    if (!lastSeen) return false;
    return Number(lastSeen) >= nowMs - staleMs;
  }

  async filterOnlineRiderIds(riderIds: string[], staleMs: number, nowMs: number = Date.now()): Promise<string[]> {
    if (riderIds.length === 0) return [];
    const cutoffMs = nowMs - staleMs;
    const pipeline = this.redis.pipeline();
    for (const id of riderIds) {
      pipeline.zscore(REDIS_KEYS.ridersLastSeen, id);
    }
    const results = await pipeline.exec();
    const online: string[] = [];
    for (let i = 0; i < riderIds.length; i++) {
      const score = results?.[i]?.[1];
      if (score !== null && score !== undefined && Number(score) >= cutoffMs) {
        online.push(riderIds[i]);
      }
    }
    return online;
  }

  private normalizeTimestampMs(ts: number): number {
    // Support unix seconds or milliseconds
    return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
  }
}
