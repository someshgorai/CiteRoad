import type { AccessContext } from '../../auth/types.js';

export interface AccessWhereClause {
  sql: string;
  params: unknown[];
}

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Canonical retrieval SQL visibility filter. Every retrieval query MUST use this function
 * rather than duplicating status or package predicates elsewhere.
 */
export function accessWhereClause(
  ctx: AccessContext,
  alias = 'd',
  startParamIndex = 1,
): AccessWhereClause {
  if (!IDENTIFIER_RE.test(alias)) {
    throw new Error(`Invalid SQL table alias: ${alias}`);
  }
  if (!Number.isInteger(startParamIndex) || startParamIndex < 1) {
    throw new RangeError(
      `startParamIndex must be a positive integer; received ${String(startParamIndex)}`,
    );
  }

  if (ctx.role === 'admin' || ctx.role === 'head_office') {
    return {
      sql: `${alias}.status = 'ready'`,
      params: [],
    };
  }

  if (ctx.role === 'engineer') {
    const packages = ctx.packages.filter((code) => code.length > 0);
    if (packages.length === 0) {
      return {
        sql: `${alias}.status = 'ready' AND ${alias}.package_code = 'all'`,
        params: [],
      };
    }

    return {
      sql: `${alias}.status = 'ready' AND (${alias}.package_code = 'all' OR ${alias}.package_code = ANY($${startParamIndex}::text[]))`,
      params: [packages],
    };
  }

  throw new Error(`Unsupported role in AccessContext: ${String(ctx.role)}`);
}
