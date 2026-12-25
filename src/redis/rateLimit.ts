import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { formatError } from '../shared/errors.js';

export interface RateLimitOptions {
  keyPrefix: string;
  max: number;
  windowMs: number;
  keyGenerator?: (req: FastifyRequest) => string;
}

// Atomic INCR + conditional PEXPIRE so rate limit keys never leak without a TTL
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return { current, ttl }
`;

export function createRedisRateLimiter(redis: Redis, opts: RateLimitOptions) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const id = opts.keyGenerator
      ? opts.keyGenerator(req)
      : (req.authUser?.id ? `user:${req.authUser.id}` : `ip:${req.ip || 'unknown'}`);

    const key = `ratelimit:${opts.keyPrefix}:${id}`;
    const raw = (await redis.eval(RATE_LIMIT_LUA, 1, key, String(opts.windowMs))) as [number, number];
    const count = Number(raw[0]);
    const ttlMs = Math.max(1000, Number(raw[1] > 0 ? raw[1] : opts.windowMs));
    const remaining = Math.max(0, opts.max - count);
    const retryAfterSec = Math.ceil(ttlMs / 1000);

    reply.header('X-RateLimit-Limit', String(opts.max));
    reply.header('X-RateLimit-Remaining', String(remaining));

    if (count > opts.max) {
      reply.header('Retry-After', String(retryAfterSec));
      return reply.code(429).send(
        formatError('RATE_LIMITED', 'Too many requests, please try again later', {
          limit: opts.max,
          window_ms: opts.windowMs,
          retry_after_seconds: retryAfterSec,
        }),
      );
    }
  };
}
