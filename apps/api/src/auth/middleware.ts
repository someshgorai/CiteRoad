import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import type { DbQueryable } from '../db/pool.js';
import { type UserRole, userRoleSchema } from './types.js';

export interface AuthDeps {
  db: DbQueryable;
  jwtSecret: string;
}

interface UserDbRow {
  id: number;
  email: string;
  name: string;
  role: string;
}

interface PackageDbRow {
  package_code: string;
}

const BEARER_RE = /^Bearer\s+(\S+)$/i;

/**
 * Verifies the Bearer JWT, extracts only `sub`, and loads the user's current role and
 * assigned packages from PostgreSQL to construct a trusted `AccessContext`.
 */
export function requireAuth(deps: AuthDeps): RequestHandler {
  return async (req, res, next) => {
    try {
      const authHeader = req.headers.authorization;
      const match = authHeader ? BEARER_RE.exec(authHeader) : null;
      const token = match?.[1];

      if (!token) {
        res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
        return;
      }

      let decoded: string | jwt.JwtPayload;
      try {
        decoded = jwt.verify(token, deps.jwtSecret, { algorithms: ['HS256'] });
      } catch {
        res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
        return;
      }

      if (typeof decoded !== 'object' || decoded === null || typeof decoded.sub !== 'string') {
        res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
        return;
      }

      if (!/^\d+$/.test(decoded.sub)) {
        res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
        return;
      }

      const userId = Number(decoded.sub);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
        return;
      }

      const userResult = await deps.db.query<UserDbRow>(
        'SELECT id, email, name, role FROM users WHERE id = $1',
        [userId],
      );
      const userRow = userResult.rows[0];
      if (!userRow) {
        res.status(401).json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' });
        return;
      }

      const parsedRole = userRoleSchema.safeParse(userRow.role);
      if (!parsedRole.success) {
        res.status(401).json({ error: 'Invalid user role', code: 'INVALID_ROLE' });
        return;
      }

      const pkgResult = await deps.db.query<PackageDbRow>(
        'SELECT package_code FROM user_packages WHERE user_id = $1 ORDER BY package_code ASC',
        [userRow.id],
      );
      const packages = pkgResult.rows.map((row) => row.package_code);

      req.accessContext = {
        userId: userRow.id,
        role: parsedRole.data,
        packages,
      };
      req.user = {
        id: userRow.id,
        email: userRow.email,
        name: userRow.name,
        role: parsedRole.data,
        packages,
      };

      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Alias matching factory naming convention.
 */
export const createRequireAuth = requireAuth;

/**
 * Restricts route access to callers whose DB-loaded `AccessContext.role` is allowed.
 */
export function requireRole(...allowedRoles: [UserRole, ...UserRole[]]): RequestHandler {
  return (req, res, next) => {
    if (!req.accessContext) {
      res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
      return;
    }

    if (!allowedRoles.includes(req.accessContext.role)) {
      res.status(403).json({ error: 'Forbidden: insufficient role', code: 'FORBIDDEN' });
      return;
    }

    next();
  };
}
