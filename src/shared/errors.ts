import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details: unknown;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatError(code: string, message: string, details: unknown = null): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      details,
    },
  };
}

export function toCents(amount: number): number {
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

export function registerErrorHandlers(
  app: {
    setErrorHandler: (
      handler: (err: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) => void,
    ) => void;
    setNotFoundHandler: (handler: (req: FastifyRequest, reply: FastifyReply) => void) => void;
  },
  options: { registerNotFound?: boolean } = {},
): void {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      reply.code(err.statusCode).send(formatError(err.code, err.message, err.details));
      return;
    }

    if (err instanceof ZodError) {
      reply.code(400).send(
        formatError(
          'VALIDATION_ERROR',
          'Request validation failed',
          err.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          })),
        ),
      );
      return;
    }

    const maybeFastify = err as FastifyError;
    if (maybeFastify.validation) {
      reply
        .code(400)
        .send(formatError('VALIDATION_ERROR', 'Request validation failed', maybeFastify.validation));
      return;
    }

    if (maybeFastify.statusCode && maybeFastify.statusCode >= 400 && maybeFastify.statusCode < 500) {
      const code = maybeFastify.code || 'BAD_REQUEST';
      reply.code(maybeFastify.statusCode).send(formatError(code, maybeFastify.message, null));
      return;
    }

    // Never leak stack traces or internal details
    req.log.error({ err, reqId: req.id }, 'Unhandled server error');
    reply.code(500).send(formatError('INTERNAL_ERROR', 'An unexpected error occurred', null));
  });

  if (options.registerNotFound !== false) {
    app.setNotFoundHandler((req, reply) => {
      reply
        .code(404)
        .send(formatError('NOT_FOUND', `Route ${req.method} ${req.url.split('?')[0]} not found`, null));
    });
  }
}
