import bcrypt from 'bcrypt';
import { describe, expect, it } from 'vitest';
import type { MigrationPool, MigrationQueryClient, MigrationQueryResult } from '../db/migrate.js';
import { DEFAULT_SEED_PASSWORD, SEED_PACKAGES, seedUsers } from '../scripts/seed-users.js';

interface UpsertedUserRow {
  id: number;
  email: string;
  name: string;
  passwordHash: string;
  role: string;
}

function createSeedMockPool(): {
  pool: MigrationPool;
  packages: Set<string>;
  users: Map<string, UpsertedUserRow>;
  getUserPackages: () => Array<{ userId: number; packageCode: string }>;
  queries: string[];
} {
  let nextUserId = 1;
  const packages = new Set<string>();
  const users = new Map<string, UpsertedUserRow>();
  let userPackages: Array<{ userId: number; packageCode: string }> = [];
  const queries: string[] = [];

  const client: MigrationQueryClient = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<MigrationQueryResult<Row>> {
      queries.push(text);

      if (text.startsWith('INSERT INTO packages')) {
        packages.add(String(values?.[0] ?? ''));
        return { rows: [], rowCount: 1 };
      }

      if (text.startsWith('INSERT INTO users')) {
        const email = String(values?.[0] ?? '');
        const name = String(values?.[1] ?? '');
        const passwordHash = String(values?.[2] ?? '');
        const role = String(values?.[3] ?? '');
        const existing = users.get(email);
        const id = existing?.id ?? nextUserId++;
        users.set(email, { id, email, name, passwordHash, role });
        return { rows: [{ id }] as unknown as Row[], rowCount: 1 };
      }

      if (text.startsWith('DELETE FROM user_packages')) {
        const userId = Number(values?.[0]);
        userPackages = userPackages.filter((row) => row.userId !== userId);
        return { rows: [], rowCount: 0 };
      }

      if (text.startsWith('INSERT INTO user_packages')) {
        const userId = Number(values?.[0]);
        const packageCode = String(values?.[1] ?? '');
        userPackages.push({ userId, packageCode });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  const pool: MigrationPool = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<MigrationQueryResult<Row>> {
      return client.query<Row>(text, values);
    },
    async connect(): Promise<MigrationQueryClient> {
      return client;
    },
    async end(): Promise<void> {},
  };

  return { pool, packages, users, getUserPackages: () => [...userPackages], queries };
}

describe('seedUsers', () => {
  it('seeds PKG1/PKG2/PKG3, 4 users with valid bcrypt hashes, and package assignments', async () => {
    const mock = createSeedMockPool();

    await seedUsers('postgresql://unused:unused@localhost:5432/test', {
      password: DEFAULT_SEED_PASSWORD,
      pool: mock.pool,
    });

    expect(Array.from(mock.packages).sort()).toEqual([...SEED_PACKAGES].sort());
    expect(mock.users.size).toBe(4);

    const admin = mock.users.get('admin@citeroad.dev');
    const eng1 = mock.users.get('eng1@citeroad.dev');
    const eng2 = mock.users.get('eng2@citeroad.dev');
    const ho = mock.users.get('ho@citeroad.dev');

    expect(admin?.role).toBe('admin');
    expect(eng1?.role).toBe('engineer');
    expect(eng2?.role).toBe('engineer');
    expect(ho?.role).toBe('head_office');

    expect(await bcrypt.compare(DEFAULT_SEED_PASSWORD, admin!.passwordHash)).toBe(true);
    expect(await bcrypt.compare(DEFAULT_SEED_PASSWORD, eng1!.passwordHash)).toBe(true);
    expect(await bcrypt.compare(DEFAULT_SEED_PASSWORD, eng2!.passwordHash)).toBe(true);
    expect(await bcrypt.compare(DEFAULT_SEED_PASSWORD, ho!.passwordHash)).toBe(true);

    const eng1Id = eng1!.id;
    const eng2Id = eng2!.id;
    const adminId = admin!.id;
    const hoId = ho!.id;

    expect(mock.getUserPackages()).toEqual([
      { userId: eng1Id, packageCode: 'PKG1' },
      { userId: eng2Id, packageCode: 'PKG2' },
    ]);

    // Re-read current state via another idempotent run to verify user_packages cleanup works
    await seedUsers('postgresql://unused:unused@localhost:5432/test', {
      password: DEFAULT_SEED_PASSWORD,
      pool: mock.pool,
    });

    expect(mock.queries.filter((q) => q === 'COMMIT').length).toBe(2);
    expect(mock.getUserPackages()).toEqual([
      { userId: eng1Id, packageCode: 'PKG1' },
      { userId: eng2Id, packageCode: 'PKG2' },
    ]);
    expect(adminId).not.toBe(eng1Id);
    expect(eng2Id).not.toBe(hoId);
  });
});
