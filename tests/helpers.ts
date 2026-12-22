import 'dotenv/config';
import type { FastifyInstance } from 'fastify';
import { Client, type Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { runMigrations } from '../src/db/migrate.js';
import { runSeed } from '../src/db/seed.js';
import { createRedisClient, REDIS_KEYS } from '../src/redis/client.js';
import { buildApp, type BuiltApp } from '../src/api.js';

export interface TestContext {
  cfg: AppConfig;
  db: Pool;
  redis: Redis;
  built: BuiltApp;
  app: FastifyInstance;
}

function getRedisDbIndex(redisUrl: string): number {
  const parsed = new URL(redisUrl);
  const path = parsed.pathname.replace(/^\//, '');
  if (!path) return 0;
  const idx = Number(path);
  return Number.isInteger(idx) ? idx : 0;
}

function getPostgresDbName(dbUrl: string): string {
  const parsed = new URL(dbUrl);
  return parsed.pathname.replace(/^\//, '');
}

async function ensureTestDatabaseExists(testDatabaseUrl: string): Promise<void> {
  const parsed = new URL(testDatabaseUrl);
  const targetDb = parsed.pathname.replace(/^\//, '');
  if (!targetDb.endsWith('_test')) {
    throw new Error(`Refusing to use non-test database '${targetDb}'. TEST_DATABASE_URL must end with '_test'.`);
  }

  // Connect to the default 'postgres' admin DB on the same host/user/password
  const adminUrl = new URL(testDatabaseUrl);
  adminUrl.pathname = '/postgres';

  const adminClient = new Client({ connectionString: adminUrl.toString() });
  await adminClient.connect();
  try {
    const exists = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [targetDb]);
    if (exists.rowCount === 0) {
      const safeIdent = `"${targetDb.replace(/"/g, '""')}"`;
      await adminClient.query(`CREATE DATABASE ${safeIdent}`);
    }
  } finally {
    await adminClient.end();
  }
}

export async function createTestContext(overrides: Record<string, string> = {}): Promise<TestContext> {
  const testDbUrl = process.env.TEST_DATABASE_URL;
  const testRedisUrl = process.env.TEST_REDIS_URL;

  if (!testDbUrl) {
    throw new Error('TEST_DATABASE_URL must be set to run integration tests.');
  }
  if (!testRedisUrl) {
    throw new Error('TEST_REDIS_URL must be set to run integration tests.');
  }

  const dbName = getPostgresDbName(testDbUrl);
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against '${dbName}'. TEST_DATABASE_URL DB name must end with '_test'.`);
  }
  const redisDbIndex = getRedisDbIndex(testRedisUrl);
  if (redisDbIndex === 0) {
    throw new Error('Refusing to run tests against Redis DB 0. Use a separate DB index (e.g. /1) in TEST_REDIS_URL.');
  }

  await ensureTestDatabaseExists(testDbUrl);

  const cfg = loadConfig({
    ...process.env,
    DATABASE_URL: testDbUrl,
    REDIS_URL: testRedisUrl,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    EVAL_ENABLED: 'true',
    DEMO_RUSH_ENABLED: 'false',
    ...overrides,
  });

  const db = createPool(cfg.DATABASE_URL);
  const redis = createRedisClient(cfg.REDIS_URL);

  await runMigrations(db);
  await runSeed(db);

  const built = await buildApp({ db, redis, cfg });
  await built.app.ready();

  return { cfg, db, redis, built, app: built.app };
}

export async function resetTestData(db: Pool, redis: Redis): Promise<void> {
  // Hard safety guard so tests can never wipe live or demo data
  const dbCheck = await db.query<{ db: string }>('SELECT current_database() AS db');
  const currentDb = dbCheck.rows[0]?.db ?? '';
  if (!currentDb.endsWith('_test')) {
    throw new Error(`SAFETY ABORT: resetTestData refused to truncate non-test database '${currentDb}'`);
  }
  if (redis.options.db === 0 || redis.options.db === undefined) {
    throw new Error(`SAFETY ABORT: resetTestData refused to clean Redis DB 0`);
  }

  await db.query(`
    TRUNCATE TABLE
      payment_events,
      dispatch_offers,
      order_events,
      idempotency_keys,
      orders
    RESTART IDENTITY CASCADE;
  `);

  // Delete non-demo users (cascades to eval riders/restaurants) and reset demo rider counters
  await db.query(`DELETE FROM users WHERE is_demo = false`);
  await db.query(`UPDATE riders SET active_load = 0, pending_offers = 0, is_online = false`);

  // Flush only the isolated test Redis DB (guaranteed != 0 above)
  await redis.flushdb();
  // Confirm riders keys absent
  await redis.del(REDIS_KEYS.ridersGeo, REDIS_KEYS.ridersLastSeen);
}

export async function destroyTestContext(ctx: TestContext): Promise<void> {
  await ctx.app.close();
  await ctx.redis.quit();
  await ctx.db.end();
}
