import { config } from './config.js';
import { pool } from './db/pool.js';
import { createRedisClient } from './redis/client.js';
import { buildApp } from './api.js';

async function main(): Promise<void> {
  const redis = createRedisClient(config.REDIS_URL);
  const { app } = await buildApp({ db: pool, redis, cfg: config });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down Tomato Live...');
    await app.close();
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
