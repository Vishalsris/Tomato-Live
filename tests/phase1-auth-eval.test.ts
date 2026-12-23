import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_IDS } from '../src/db/seed.js';
import { REDIS_KEYS } from '../src/redis/client.js';
import { buildApp } from '../src/api.js';
import { loadConfig } from '../src/config.js';
import { createTestContext, destroyTestContext, resetTestData, type TestContext } from './helpers.js';

describe('Phase 1: Health, Swagger, Errors, Auth & Eval Actors', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  beforeEach(async () => {
    await resetTestData(ctx.db, ctx.redis);
  });

  afterAll(async () => {
    await destroyTestContext(ctx);
  });

  it('reports healthy postgres and redis', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.postgres).toBe('up');
    expect(body.redis).toBe('up');
    expect(body.eval_enabled).toBe(true);
    expect(body.demo_rush_enabled).toBe(false);
  });

  it('serves Swagger UI and OpenAPI JSON at /docs', async () => {
    const uiRes = await ctx.app.inject({ method: 'GET', url: '/docs/' });
    expect(uiRes.statusCode).toBe(200);
    expect(uiRes.headers['content-type']).toContain('text/html');

    const specRes = await ctx.app.inject({ method: 'GET', url: '/docs/json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths['/api/orders']).toBeDefined();
    expect(spec.paths['/api/eval/actors']).toBeDefined();
  });

  it('uses the standard error envelope for 404, 400, and 401', async () => {
    const notFound = await ctx.app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: expect.any(String),
        details: null,
      },
    });

    const unauth = await ctx.app.inject({ method: 'GET', url: '/api/orders' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe('UNAUTHORIZED');
    expect(unauth.json().error).toHaveProperty('details');

    const badLogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'not-an-email', password: '' },
    });
    expect(badLogin.statusCode).toBe(400);
    expect(badLogin.json().error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(badLogin.json().error.details)).toBe(true);
  });

  it('registers, logs in, prevents duplicate email, and validates JWT', async () => {
    const reg = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'Alice@Example.com', password: 'strong-password-1', name: 'Alice' },
    });
    expect(reg.statusCode).toBe(201);
    const regBody = reg.json();
    expect(regBody.user.email).toBe('alice@example.com');
    expect(regBody.user.role).toBe('customer');
    expect(typeof regBody.token).toBe('string');

    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice@example.com', password: 'strong-password-1', name: 'Alice 2' },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('EMAIL_EXISTS');

    const badPw = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'wrong' },
    });
    expect(badPw.statusCode).toBe(401);
    expect(badPw.json().error.code).toBe('INVALID_CREDENTIALS');

    const login = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: 'strong-password-1' },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().token;

    const me = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.role).toBe('customer');
  });

  it('keeps demo riders offline and absent from Redis GEO/lastseen', async () => {
    const riders = await ctx.db.query<{ id: string; is_online: boolean }>(
      `SELECT id, is_online FROM riders WHERE id = ANY($1::uuid[])`,
      [[DEMO_IDS.rider1, DEMO_IDS.rider2, DEMO_IDS.rider3]],
    );
    expect(riders.rows).toHaveLength(3);
    for (const r of riders.rows) {
      expect(r.is_online).toBe(false);
      const score = await ctx.redis.zscore(REDIS_KEYS.ridersLastSeen, r.id);
      expect(score).toBeNull();
    }
  });

  it('bulk creates eval actors with nearby Redis locations and DB rows', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 5,
        restaurants: 2,
        customers: 3,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 3,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.riders).toHaveLength(5);
    expect(body.restaurants).toHaveLength(2);
    expect(body.customers).toHaveLength(3);

    for (const r of body.riders) {
      expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
      expect(r.capacity).toBe(3);
      expect(typeof r.token).toBe('string');
      const score = await ctx.redis.zscore(REDIS_KEYS.ridersLastSeen, r.id);
      expect(score).not.toBeNull();
    }
    for (const rest of body.restaurants) {
      expect(Object.keys(rest).sort()).toEqual(['id', 'token']);
    }
    for (const cust of body.customers) {
      expect(Object.keys(cust).sort()).toEqual(['id', 'token']);
    }

    const nearby = (await ctx.redis.geosearch(
      REDIS_KEYS.ridersGeo,
      'FROMLONLAT',
      77.5946,
      12.9716,
      'BYRADIUS',
      5,
      'km',
    )) as string[];
    expect(nearby.length).toBe(5);
  });

  it('does not expose /api/eval/actors when EVAL_ENABLED=false', async () => {
    const disabledCfg = loadConfig({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent', EVAL_ENABLED: 'false' });
    const { app } = await buildApp({ db: ctx.db, redis: ctx.redis, cfg: disabledCfg });
    await app.ready();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    } finally {
      await app.close();
    }
  });
});
