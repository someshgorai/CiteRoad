import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import { loadConfig, loadEnvFiles } from '../config.js';
import type { MigrationPool } from '../db/migrate.js';
import { createPool } from '../db/pool.js';
import { logger } from '../logger.js';

export const SEED_PACKAGES = ['PKG1', 'PKG2', 'PKG3'] as const;
export const DEFAULT_SEED_PASSWORD = 'citeroad123';
const BCRYPT_ROUNDS = 10;

export type SeedUserRole = 'admin' | 'engineer' | 'head_office';

export interface SeedUserDefinition {
  email: string;
  name: string;
  role: SeedUserRole;
  packages: readonly string[];
}

export const SEED_USERS: readonly SeedUserDefinition[] = [
  {
    email: 'admin@citeroad.dev',
    name: 'CiteRoad Admin',
    role: 'admin',
    packages: [],
  },
  {
    email: 'eng1@citeroad.dev',
    name: 'Package 1 Engineer',
    role: 'engineer',
    packages: ['PKG1'],
  },
  {
    email: 'eng2@citeroad.dev',
    name: 'Package 2 Engineer',
    role: 'engineer',
    packages: ['PKG2'],
  },
  {
    email: 'ho@citeroad.dev',
    name: 'Head Office Reviewer',
    role: 'head_office',
    packages: [],
  },
];

export interface SeedUsersOptions {
  password?: string;
  pool?: MigrationPool;
}

/**
 * Seeds packages (PKG1, PKG2, PKG3) and default users idempotently using bcrypt password hashes.
 */
export async function seedUsers(
  databaseUrl: string,
  options: SeedUsersOptions = {},
): Promise<void> {
  const password = options.password ?? process.env.SEED_USER_PASSWORD ?? DEFAULT_SEED_PASSWORD;
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  const ownsPool = options.pool === undefined;
  const pool: MigrationPool = options.pool ?? createPool(databaseUrl);

  try {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      for (const packageCode of SEED_PACKAGES) {
        await client.query('INSERT INTO packages (code) VALUES ($1) ON CONFLICT (code) DO NOTHING', [
          packageCode,
        ]);
      }

      for (const user of SEED_USERS) {
        const result = await client.query<{ id: number }>(
          `INSERT INTO users (email, name, password_hash, role)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (email) DO UPDATE
             SET name = EXCLUDED.name,
                 password_hash = EXCLUDED.password_hash,
                 role = EXCLUDED.role
           RETURNING id`,
          [user.email, user.name, passwordHash, user.role],
        );

        const insertedUser = result.rows[0];
        if (!insertedUser) {
          throw new Error(`Failed to upsert seed user ${user.email}`);
        }

        await client.query('DELETE FROM user_packages WHERE user_id = $1', [insertedUser.id]);

        for (const packageCode of user.packages) {
          await client.query(
            `INSERT INTO user_packages (user_id, package_code)
             VALUES ($1, $2)
             ON CONFLICT (user_id, package_code) DO NOTHING`,
            [insertedUser.id, packageCode],
          );
        }
      }

      await client.query('COMMIT');
      logger.info(
        { packages: SEED_PACKAGES.length, users: SEED_USERS.length },
        'Seeded packages and users',
      );
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadEnvFiles();
  const config = loadConfig();
  seedUsers(config.DATABASE_URL, { password: config.SEED_USER_PASSWORD }).catch((err: unknown) => {
    logger.error({ err }, 'User seeding failed');
    process.exit(1);
  });
}
