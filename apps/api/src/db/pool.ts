import { Pool } from 'pg';

export interface DbQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount: number | null;
}

export interface DbQueryable {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<DbQueryResult<Row>>;
}

export interface DbClient extends DbQueryable {
  release(err?: Error | boolean): void;
}

export interface DbPool extends DbQueryable {
  connect(): Promise<DbClient>;
  end(): Promise<void>;
}

export function isDbPool(db: DbQueryable | undefined): db is DbPool {
  return db !== undefined && typeof (db as Partial<DbPool>).connect === 'function';
}

/**
 * Creates a PostgreSQL connection pool from the supplied connection string.
 */
export function createPool(databaseUrl: string): Pool {
  return new Pool({ connectionString: databaseUrl });
}
