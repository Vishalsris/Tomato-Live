import 'dotenv/config';
import { z } from 'zod';

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((v) => {
    if (typeof v === 'boolean') return v;
    return ['true', '1', 'yes', 'on'].includes(v.trim().toLowerCase());
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  RUN_WORKER: booleanFromEnv.default(true),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL must be set'),
  REDIS_URL: z.string().min(1, 'REDIS_URL must be set'),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8, 'PAYMENT_WEBHOOK_SECRET must be at least 8 characters'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  EVAL_ENABLED: booleanFromEnv.default(false),
  DEMO_RUSH_ENABLED: booleanFromEnv.default(false),

  DISPATCH_START_RADIUS_KM: z.coerce.number().positive().default(3),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(20),
  DISPATCH_RETRY_COOLDOWN_MS: z.coerce.number().int().nonnegative().default(30000),
  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_OFFER_TTL_MS: z.coerce.number().int().positive().optional(),
  DISPATCH_SWEEPER_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  DISPATCH_NO_RIDER_BASE_DELAY_MS: z.coerce.number().int().positive().default(1500),
  DISPATCH_MAX_BACKOFF_MS: z.coerce.number().int().positive().default(15000),
  BATCH_MAX_PICKUP_KM: z.coerce.number().positive().default(1.5),
  BATCH_MAX_DETOUR_MINUTES: z.coerce.number().positive().default(5),
  RIDER_STALE_SECONDS: z.coerce.number().int().positive().default(60),
  RIDER_STALE_MS: z.coerce.number().int().positive().optional(),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15000),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_SUPPORT_MAX: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_PUBLIC_MAX: z.coerce.number().int().positive().default(180),

  LLM_API_KEY: z.string().optional().default(''),
  LLM_BASE_URL: z.string().default('https://api.openai.com/v1'),
  LLM_MODEL: z.string().default('gpt-4o-mini'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(6000),
});

export type AppConfig = z.infer<typeof envSchema>;

export function getOfferTtlMs(cfg: AppConfig): number {
  return cfg.DISPATCH_OFFER_TTL_MS ?? cfg.DISPATCH_OFFER_TTL_SECONDS * 1000;
}

export function getRiderStaleMs(cfg: AppConfig): number {
  return cfg.RIDER_STALE_MS ?? cfg.RIDER_STALE_SECONDS * 1000;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  if (parsed.data.DISPATCH_MAX_RADIUS_KM < parsed.data.DISPATCH_START_RADIUS_KM) {
    throw new Error('DISPATCH_MAX_RADIUS_KM must be >= DISPATCH_START_RADIUS_KM');
  }
  return parsed.data;
}

export const config = loadConfig();
