import type { AddressInfo } from 'node:net';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { requireAuth, requireRole } from '../auth/index.js';
import type { DbQueryResult, DbQueryable } from '../db/pool.js';

const TEST_JWT_SECRET = 'test-auth-secret-key-at-least-32-chars';

interface MockUser {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  role: 'admin' | 'engineer' | 'head_office';
  packages: string[];
}

function createMockAuthDb(): { db: DbQueryable; users: MockUser[] } {
  const passwordHash = bcrypt.hashSync('citeroad123', 4);
  const users: MockUser[] = [
    {
      id: 1,
      email: 'admin@citeroad.dev',
      name: 'CiteRoad Admin',
      password_hash: passwordHash,
      role: 'admin',
      packages: [],
    },
    {
      id: 2,
      email: 'eng1@citeroad.dev',
      name: 'Package 1 Engineer',
      password_hash: passwordHash,
      role: 'engineer',
      packages: ['PKG1'],
    },
    {
      id: 4,
      email: 'ho@citeroad.dev',
      name: 'Head Office Reviewer',
      password_hash: passwordHash,
      role: 'head_office',
      packages: [],
    },
  ];

  const db: DbQueryable = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<DbQueryResult<Row>> {
      if (text.includes('FROM users WHERE LOWER(email)')) {
        const email = String(values?.[0] ?? '').toLowerCase();
        const found = users.find((u) => u.email.toLowerCase() === email);
        if (!found) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              id: found.id,
              email: found.email,
              name: found.name,
              password_hash: found.password_hash,
              role: found.role,
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      if (text.includes('FROM users WHERE id = $1')) {
        const id = Number(values?.[0]);
        const found = users.find((u) => u.id === id);
        if (!found) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              id: found.id,
              email: found.email,
              name: found.name,
              role: found.role,
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      if (text.includes('FROM user_packages WHERE user_id = $1')) {
        const userId = Number(values?.[0]);
        const found = users.find((u) => u.id === userId);
        const rows = (found?.packages ?? []).map((pkg) => ({
          package_code: pkg,
        })) as unknown as Row[];
        return { rows, rowCount: rows.length };
      }

      throw new Error(`Unexpected SQL query in mock DB: ${text}`);
    },
  };

  return { db, users };
}

async function withServer(
  options: { loginRateLimitMax?: number } = {},
  run: (baseUrl: string, dbCtx: ReturnType<typeof createMockAuthDb>) => Promise<void>,
): Promise<void> {
  const dbCtx = createMockAuthDb();
  const app = createApp({
    db: dbCtx.db,
    jwtSecret: TEST_JWT_SECRET,
    loginRateLimitMax: options.loginRateLimitMax ?? 20,
    loginRateLimitWindowMs: 60_000,
  });

  const auth = requireAuth({ db: dbCtx.db, jwtSecret: TEST_JWT_SECRET });
  app.get('/api/test/context', auth, (req, res) => {
    res.status(200).json({ accessContext: req.accessContext, user: req.user });
  });
  app.get('/api/test/admin-only', auth, requireRole('admin'), (req, res) => {
    res.status(200).json({ ok: true, userId: req.accessContext?.userId });
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, dbCtx);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }
}

describe('Auth routes and middleware', () => {
  it('POST /api/auth/login validates input, returns 8h JWT and user profile without password_hash', async () => {
    await withServer({}, async (baseUrl) => {
      const badRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email', password: '' }),
      });
      expect(badRes.status).toBe(400);

      const wrongPassRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'eng1@citeroad.dev', password: 'wrong' }),
      });
      expect(wrongPassRes.status).toBe(401);

      const okRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'eng1@citeroad.dev', password: 'citeroad123' }),
      });
      expect(okRes.status).toBe(200);

      const payload = (await okRes.json()) as {
        token: string;
        user: { id: number; email: string; name: string; role: string; packages: string[] } & {
          password_hash?: string;
        };
      };

      expect(payload.user).toEqual({
        id: 2,
        email: 'eng1@citeroad.dev',
        name: 'Package 1 Engineer',
        role: 'engineer',
        packages: ['PKG1'],
      });
      expect(payload.user.password_hash).toBeUndefined();

      const decoded = jwt.verify(payload.token, TEST_JWT_SECRET) as jwt.JwtPayload;
      expect(decoded.sub).toBe('2');
      expect(typeof decoded.iat).toBe('number');
      expect(typeof decoded.exp).toBe('number');
      expect(decoded.exp! - decoded.iat!).toBe(8 * 3600);
    });
  });

  it('POST /api/auth/login enforces rate limiting', async () => {
    await withServer({ loginRateLimitMax: 2 }, async (baseUrl) => {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'eng1@citeroad.dev', password: 'wrong' }),
        });
        expect(res.status).toBe(401);
      }

      const limited = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'eng1@citeroad.dev', password: 'citeroad123' }),
      });
      expect(limited.status).toBe(429);
    });
  });

  it('requireAuth ignores spoofed role/packages in JWT or request and loads trusted AccessContext from DB', async () => {
    await withServer({}, async (baseUrl, dbCtx) => {
      // Token forged/augmented with elevated claims (even signed with the valid secret)
      const tokenWithSpoofedClaims = jwt.sign(
        { sub: '2', role: 'admin', packages: ['PKG1', 'PKG2', 'PKG3'] },
        TEST_JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '8h' },
      );

      const ctxRes = await fetch(`${baseUrl}/api/test/context?role=admin&packages=PKG2`, {
        headers: {
          authorization: `Bearer ${tokenWithSpoofedClaims}`,
          'x-role': 'admin',
        },
      });
      expect(ctxRes.status).toBe(200);

      const ctxPayload = (await ctxRes.json()) as {
        accessContext: { userId: number; role: string; packages: string[] };
      };
      expect(ctxPayload.accessContext).toEqual({
        userId: 2,
        role: 'engineer',
        packages: ['PKG1'],
      });

      // Simulate DB update: engineer's packages changed after token issuance
      const eng1 = dbCtx.users.find((u) => u.id === 2);
      eng1!.packages = ['PKG1', 'PKG3'];

      const updatedRes = await fetch(`${baseUrl}/api/test/context`, {
        headers: { authorization: `Bearer ${tokenWithSpoofedClaims}` },
      });
      expect(updatedRes.status).toBe(200);
      const updatedPayload = (await updatedRes.json()) as {
        accessContext: { userId: number; role: string; packages: string[] };
      };
      expect(updatedPayload.accessContext.packages).toEqual(['PKG1', 'PKG3']);

      // Unauthenticated or tampered token gets 401
      const noHeader = await fetch(`${baseUrl}/api/test/context`);
      expect(noHeader.status).toBe(401);

      const badSecretToken = jwt.sign({ sub: '2' }, 'wrong-secret', { expiresIn: '8h' });
      const badTokenRes = await fetch(`${baseUrl}/api/test/context`, {
        headers: { authorization: `Bearer ${badSecretToken}` },
      });
      expect(badTokenRes.status).toBe(401);
    });
  });

  it('requireRole("admin") permits admin and denies engineer and head_office with 403', async () => {
    await withServer({}, async (baseUrl) => {
      async function login(email: string): Promise<string> {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: 'citeroad123' }),
        });
        const body = (await res.json()) as { token: string };
        return body.token;
      }

      const adminToken = await login('admin@citeroad.dev');
      const engToken = await login('eng1@citeroad.dev');
      const hoToken = await login('ho@citeroad.dev');

      const adminRes = await fetch(`${baseUrl}/api/test/admin-only`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminRes.status).toBe(200);

      const engRes = await fetch(`${baseUrl}/api/test/admin-only`, {
        headers: { authorization: `Bearer ${engToken}` },
      });
      expect(engRes.status).toBe(403);

      const hoRes = await fetch(`${baseUrl}/api/test/admin-only`, {
        headers: { authorization: `Bearer ${hoToken}` },
      });
      expect(hoRes.status).toBe(403);
    });
  });
});
