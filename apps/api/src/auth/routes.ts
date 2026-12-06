import bcrypt from 'bcrypt';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import type { DbQueryable } from '../db/pool.js';
import { requireAuth } from './middleware.js';
import { userRoleSchema } from './types.js';

export const loginBodySchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

export interface AuthRouterDeps {
  db: DbQueryable;
  jwtSecret: string;
  loginRateLimitMax?: number;
  loginRateLimitWindowMs?: number;
}

interface LoginUserRow {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  role: string;
}

interface PackageRow {
  package_code: string;
}

// Constant-time fallback hash used when an email is not found so timing matches a failed password check.
const DUMMY_BCRYPT_HASH = bcrypt.hashSync('citeroad-dummy-timing-guard', 10);

/**
 * Builds the authentication router (`POST /login`, `GET /me`).
 */
export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();

  const loginLimiter = rateLimit({
    windowMs: deps.loginRateLimitWindowMs ?? 15 * 60_000,
    limit: deps.loginRateLimitMax ?? 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many login attempts, please try again later.', code: 'RATE_LIMITED' },
  });

  router.post('/login', loginLimiter, async (req, res, next) => {
    try {
      const parsed = loginBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid login payload',
          code: 'VALIDATION_ERROR',
          issues: parsed.error.issues,
        });
        return;
      }

      const userResult = await deps.db.query<LoginUserRow>(
        'SELECT id, email, name, password_hash, role FROM users WHERE LOWER(email) = LOWER($1)',
        [parsed.data.email],
      );
      const userRow = userResult.rows[0];

      if (!userRow) {
        await bcrypt.compare(parsed.data.password, DUMMY_BCRYPT_HASH);
        res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
        return;
      }

      const passwordMatches = await bcrypt.compare(parsed.data.password, userRow.password_hash);
      if (!passwordMatches) {
        res.status(401).json({ error: 'Invalid email or password', code: 'INVALID_CREDENTIALS' });
        return;
      }

      const parsedRole = userRoleSchema.safeParse(userRow.role);
      if (!parsedRole.success) {
        res.status(500).json({ error: 'Invalid user role configuration', code: 'INTERNAL_ERROR' });
        return;
      }

      const pkgResult = await deps.db.query<PackageRow>(
        'SELECT package_code FROM user_packages WHERE user_id = $1 ORDER BY package_code ASC',
        [userRow.id],
      );
      const packages = pkgResult.rows.map((row) => row.package_code);

      const token = jwt.sign({ sub: String(userRow.id) }, deps.jwtSecret, {
        algorithm: 'HS256',
        expiresIn: '8h',
      });

      res.status(200).json({
        token,
        user: {
          id: userRow.id,
          email: userRow.email,
          name: userRow.name,
          role: parsedRole.data,
          packages,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret }), (req, res) => {
    res.status(200).json({ user: req.user });
  });

  return router;
}
