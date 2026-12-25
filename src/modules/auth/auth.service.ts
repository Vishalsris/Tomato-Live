import { randomBytes, scrypt, timingSafeEqual, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { config } from '../../config.js';
import { AppError } from '../../shared/errors.js';

const scryptAsync = promisify(scrypt);

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  id: string;
  role: UserRole;
  name: string;
  email: string;
  isEval?: boolean;
  isDemo?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const derivedBuf = (await scryptAsync(password, salt, 64)) as Buffer;
  if (expectedBuf.length !== derivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, derivedBuf);
}

export class AuthService {
  private readonly secretKey: Uint8Array;
  private readonly expiresIn: string;

  constructor(
    private readonly db: Pool,
    jwtSecret: string = config.JWT_SECRET,
    expiresIn: string = config.JWT_EXPIRES_IN,
  ) {
    this.secretKey = new TextEncoder().encode(jwtSecret);
    this.expiresIn = expiresIn;
  }

  async signToken(user: AuthUser): Promise<string> {
    return new SignJWT({
      role: user.role,
      name: user.name,
      email: user.email,
      isEval: Boolean(user.isEval),
      isDemo: Boolean(user.isDemo),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuedAt()
      .setExpirationTime(this.expiresIn)
      .sign(this.secretKey);
  }

  async verifyToken(token: string): Promise<AuthUser> {
    try {
      const { payload } = await jwtVerify(token, this.secretKey, { algorithms: ['HS256'] });
      const sub = payload.sub;
      const role = payload.role as UserRole | undefined;
      if (!sub || !role || !['customer', 'restaurant', 'rider', 'admin'].includes(role)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Invalid token payload');
      }
      return {
        id: sub,
        role,
        name: String(payload.name ?? ''),
        email: String(payload.email ?? ''),
        isEval: Boolean(payload.isEval),
        isDemo: Boolean(payload.isDemo),
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
    }
  }

  async login(email: string, password: string): Promise<{ token: string; user: AuthUser }> {
    const res = await this.db.query<{
      id: string;
      email: string;
      password_hash: string;
      name: string;
      role: UserRole;
      is_eval: boolean;
      is_demo: boolean;
    }>(
      `SELECT id, email, password_hash, name, role, is_eval, is_demo
       FROM users
       WHERE email = $1`,
      [email.trim().toLowerCase()],
    );

    const row = res.rows[0];
    if (!row) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const user: AuthUser = {
      id: row.id,
      role: row.role,
      name: row.name,
      email: row.email,
      isEval: row.is_eval,
      isDemo: row.is_demo,
    };
    const token = await this.signToken(user);
    return { token, user };
  }

  async listDemoAccounts(): Promise<Array<{ id: string; email: string; name: string; role: UserRole }>> {
    const res = await this.db.query<{ id: string; email: string; name: string; role: UserRole }>(
      `SELECT id, email, name, role
       FROM users
       WHERE is_demo = true
       ORDER BY CASE role
         WHEN 'customer' THEN 1
         WHEN 'restaurant' THEN 2
         WHEN 'rider' THEN 3
         WHEN 'admin' THEN 4
       END, name ASC`,
    );
    return res.rows;
  }

  async demoLogin(email: string): Promise<{ token: string; user: AuthUser }> {
    const res = await this.db.query<{
      id: string;
      email: string;
      name: string;
      role: UserRole;
      is_eval: boolean;
      is_demo: boolean;
    }>(
      `SELECT id, email, name, role, is_eval, is_demo
       FROM users
       WHERE email = $1 AND is_demo = true`,
      [email.trim().toLowerCase()],
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError(404, 'DEMO_ACCOUNT_NOT_FOUND', 'Demo account not found');
    }
    const user: AuthUser = {
      id: row.id,
      role: row.role,
      name: row.name,
      email: row.email,
      isEval: row.is_eval,
      isDemo: row.is_demo,
    };
    const token = await this.signToken(user);
    return { token, user };
  }

  async registerCustomer(input: {
    email: string;
    password: string;
    name: string;
  }): Promise<{ token: string; user: AuthUser }> {
    const id = randomUUID();
    const email = input.email.trim().toLowerCase();
    const passwordHash = await hashPassword(input.password);

    try {
      await this.db.query(
        `INSERT INTO users (id, email, password_hash, name, role, is_eval, is_demo)
         VALUES ($1, $2, $3, $4, 'customer', false, false)`,
        [id, email, passwordHash, input.name.trim()],
      );
    } catch (err: unknown) {
      if ((err as { code?: string }).code === '23505') {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }
      throw err;
    }

    const user: AuthUser = { id, role: 'customer', name: input.name.trim(), email, isEval: false, isDemo: false };
    const token = await this.signToken(user);
    return { token, user };
  }

  authenticate(options: { allowQueryToken?: boolean } = {}) {
    return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      let token: string | undefined;
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        token = authHeader.slice(7).trim();
      } else if (options.allowQueryToken) {
        const query = req.query as Record<string, unknown> | undefined;
        if (typeof query?.token === 'string' && query.token.trim().length > 0) {
          token = query.token.trim();
        }
      }

      if (!token) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication token is required');
      }
      req.authUser = await this.verifyToken(token);
    };
  }
}

export function requireRole(...roles: UserRole[]) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!req.authUser) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication token is required');
    }
    if (!roles.includes(req.authUser.role)) {
      throw new AppError(403, 'FORBIDDEN', `Role '${req.authUser.role}' is not allowed to access this resource`);
    }
  };
}
