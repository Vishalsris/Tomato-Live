import type { FastifyServerOptions } from 'fastify';
import type { AppConfig } from '../config.js';

function stripQueryToken(url: string): string {
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return url;
  const path = url.slice(0, qIndex);
  const params = new URLSearchParams(url.slice(qIndex + 1));
  if (params.has('token')) {
    params.set('token', '[REDACTED]');
  }
  return `${path}?${params.toString()}`;
}

export function buildLoggerOptions(cfg: AppConfig): FastifyServerOptions['logger'] {
  if (cfg.NODE_ENV === 'test' || cfg.LOG_LEVEL === 'silent') {
    return false;
  }

  return {
    level: cfg.LOG_LEVEL,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-signature"]',
        'headers.authorization',
        'token',
        'password',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req(req) {
        return {
          method: req.method,
          url: stripQueryToken(req.url),
          remoteAddress: req.ip,
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  };
}
