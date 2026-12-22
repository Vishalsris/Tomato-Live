import { Redis } from 'ioredis';
import { config } from '../config.js';

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:lastseen',
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  orderEventsChannel: (orderId: string) => `order:${orderId}:events`,
  opsEventsChannel: 'ops:events',
} as const;

export function createRedisClient(url: string = config.REDIS_URL, maxRetriesPerRequest: number | null = 3): Redis {
  return new Redis(url, {
    maxRetriesPerRequest,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}
