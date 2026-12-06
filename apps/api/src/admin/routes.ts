import { Router } from 'express';
import { requireAuth, requireRole } from '../auth/middleware.js';
import type { DbQueryable } from '../db/pool.js';

export interface AdminRouterDeps {
  db: DbQueryable;
  jwtSecret: string;
}

interface AdminFeedbackRow {
  id: number;
  message_id: number;
  rating: 'up' | 'down';
  comment: string | null;
  created_at: string;
  user_id: number;
  user_email: string;
  user_name: string;
  user_role: string;
  question: string | null;
  answer: string;
  conversation_id: number;
}

interface StageLatencies {
  rewrite: number;
  retrieve: number;
  grade: number;
  generate: number;
}

interface AdminQueryStatRow {
  id: number;
  user_id: number | null;
  conversation_id: number | null;
  question: string;
  latency_ms: number | null;
  stage_latencies?: Partial<StageLatencies> | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: string | number | null;
  outcome: 'answered' | 'not_found';
  created_at: string;
}

interface AdminStatsAverageRow {
  total_queries: number;
  avg_latency_ms: number | null;
  total_latency_ms?: number | null;
  avg_tokens_in: number | null;
  avg_tokens_out: number | null;
  total_tokens_in?: number | null;
  total_tokens_out?: number | null;
  avg_cost_usd: number | null;
  total_cost_usd: number | null;
  total_rewrite_ms?: number | null;
  total_retrieve_ms?: number | null;
  total_grade_ms?: number | null;
  total_generate_ms?: number | null;
  answered_count: number;
  not_found_count: number;
}

function normalizeStageLatencies(raw: Partial<StageLatencies> | null | undefined): StageLatencies {
  return {
    rewrite: Number(raw?.rewrite ?? 0),
    retrieve: Number(raw?.retrieve ?? 0),
    grade: Number(raw?.grade ?? 0),
    generate: Number(raw?.generate ?? 0),
  };
}

interface AdminUserRow {
  id: number;
  email: string;
  name: string;
  role: 'admin' | 'engineer' | 'head_office';
  created_at: string;
  packages: string[];
}

/**
 * Builds `/api/admin` router (`GET /feedback`, `GET /stats`, `GET /users`).
 */
export function createAdminRouter(deps: AdminRouterDeps): Router {
  const router = Router();
  const auth = requireAuth({ db: deps.db, jwtSecret: deps.jwtSecret });
  const adminOnly = requireRole('admin');

  router.get('/feedback', auth, adminOnly, async (_req, res, next) => {
    try {
      const result = await deps.db.query<AdminFeedbackRow>(
        `SELECT
           f.id,
           f.message_id,
           f.rating,
           f.comment,
           f.created_at,
           u.id AS user_id,
           u.email AS user_email,
           u.name AS user_name,
           u.role AS user_role,
           m.content AS answer,
           m.conversation_id,
           (
             SELECT um.content
             FROM messages um
             WHERE um.conversation_id = m.conversation_id
               AND um.role = 'user'
               AND um.id < m.id
             ORDER BY um.id DESC
             LIMIT 1
           ) AS question
         FROM feedback f
         INNER JOIN messages m ON m.id = f.message_id
         INNER JOIN users u ON u.id = f.user_id
         ORDER BY f.created_at DESC, f.id DESC`,
      );

      res.status(200).json({ feedback: result.rows });
    } catch (err) {
      next(err);
    }
  });

  router.get('/stats', auth, adminOnly, async (_req, res, next) => {
    try {
      const [perAnswerRes, avgRes] = await Promise.all([
        deps.db.query<AdminQueryStatRow>(
          `SELECT id, user_id, conversation_id, question, latency_ms, stage_latencies,
                  tokens_in, tokens_out, cost_usd, outcome, created_at
           FROM query_log
           ORDER BY created_at DESC, id DESC
           LIMIT 200`,
        ),
        deps.db.query<AdminStatsAverageRow>(
          `SELECT
             COUNT(*)::int AS total_queries,
             COALESCE(AVG(latency_ms), 0)::float AS avg_latency_ms,
             COALESCE(SUM(latency_ms), 0)::float AS total_latency_ms,
             COALESCE(AVG(tokens_in), 0)::float AS avg_tokens_in,
             COALESCE(AVG(tokens_out), 0)::float AS avg_tokens_out,
             COALESCE(SUM(tokens_in), 0)::float AS total_tokens_in,
             COALESCE(SUM(tokens_out), 0)::float AS total_tokens_out,
             COALESCE(AVG(cost_usd), 0)::float AS avg_cost_usd,
             COALESCE(SUM(cost_usd), 0)::float AS total_cost_usd,
             COALESCE(SUM((stage_latencies->>'rewrite')::float), 0)::float AS total_rewrite_ms,
             COALESCE(SUM((stage_latencies->>'retrieve')::float), 0)::float AS total_retrieve_ms,
             COALESCE(SUM((stage_latencies->>'grade')::float), 0)::float AS total_grade_ms,
             COALESCE(SUM((stage_latencies->>'generate')::float), 0)::float AS total_generate_ms,
             COUNT(*) FILTER (WHERE outcome = 'answered')::int AS answered_count,
             COUNT(*) FILTER (WHERE outcome = 'not_found')::int AS not_found_count
           FROM query_log`,
        ),
      ]);

      const queries = perAnswerRes.rows.map((row) => ({
        ...row,
        stage_latencies: normalizeStageLatencies(row.stage_latencies),
        cost_usd: row.cost_usd !== null ? Number(row.cost_usd) : 0,
      }));

      const avg = avgRes.rows[0] ?? {
        total_queries: 0,
        avg_latency_ms: 0,
        total_latency_ms: 0,
        avg_tokens_in: 0,
        avg_tokens_out: 0,
        total_tokens_in: 0,
        total_tokens_out: 0,
        avg_cost_usd: 0,
        total_cost_usd: 0,
        total_rewrite_ms: 0,
        total_retrieve_ms: 0,
        total_grade_ms: 0,
        total_generate_ms: 0,
        answered_count: 0,
        not_found_count: 0,
      };

      const totalQueries = Number(avg.total_queries ?? 0);
      const totalTokensIn =
        avg.total_tokens_in !== undefined
          ? Number(avg.total_tokens_in)
          : queries.reduce((sum, q) => sum + Number(q.tokens_in ?? 0), 0);
      const totalTokensOut =
        avg.total_tokens_out !== undefined
          ? Number(avg.total_tokens_out)
          : queries.reduce((sum, q) => sum + Number(q.tokens_out ?? 0), 0);
      const totalLatencyMs =
        avg.total_latency_ms !== undefined
          ? Number(avg.total_latency_ms)
          : queries.reduce((sum, q) => sum + Number(q.latency_ms ?? 0), 0);

      const stageTotalsMs: StageLatencies = {
        rewrite:
          avg.total_rewrite_ms !== undefined
            ? Number(avg.total_rewrite_ms)
            : queries.reduce((sum, q) => sum + q.stage_latencies.rewrite, 0),
        retrieve:
          avg.total_retrieve_ms !== undefined
            ? Number(avg.total_retrieve_ms)
            : queries.reduce((sum, q) => sum + q.stage_latencies.retrieve, 0),
        grade:
          avg.total_grade_ms !== undefined
            ? Number(avg.total_grade_ms)
            : queries.reduce((sum, q) => sum + q.stage_latencies.grade, 0),
        generate:
          avg.total_generate_ms !== undefined
            ? Number(avg.total_generate_ms)
            : queries.reduce((sum, q) => sum + q.stage_latencies.generate, 0),
      };

      const avgStageLatenciesMs: StageLatencies = {
        rewrite: totalQueries > 0 ? stageTotalsMs.rewrite / totalQueries : 0,
        retrieve: totalQueries > 0 ? stageTotalsMs.retrieve / totalQueries : 0,
        grade: totalQueries > 0 ? stageTotalsMs.grade / totalQueries : 0,
        generate: totalQueries > 0 ? stageTotalsMs.generate / totalQueries : 0,
      };

      res.status(200).json({
        queries,
        averages: {
          total_queries: totalQueries,
          avg_latency_ms: Number(avg.avg_latency_ms ?? 0),
          total_latency_ms: totalLatencyMs,
          avg_tokens_in: Number(avg.avg_tokens_in ?? 0),
          avg_tokens_out: Number(avg.avg_tokens_out ?? 0),
          total_tokens_in: totalTokensIn,
          total_tokens_out: totalTokensOut,
          avg_cost_usd: Number(avg.avg_cost_usd ?? 0),
          total_cost_usd: Number(avg.total_cost_usd ?? 0),
          stage_totals_ms: stageTotalsMs,
          avg_stage_latencies_ms: avgStageLatenciesMs,
          answered_count: Number(avg.answered_count ?? 0),
          not_found_count: Number(avg.not_found_count ?? 0),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/users', auth, adminOnly, async (_req, res, next) => {
    try {
      const result = await deps.db.query<AdminUserRow>(
        `SELECT
           u.id,
           u.email,
           u.name,
           u.role,
           u.created_at,
           COALESCE(
             ARRAY_AGG(up.package_code ORDER BY up.package_code)
               FILTER (WHERE up.package_code IS NOT NULL),
             '{}'
           ) AS packages
         FROM users u
         LEFT JOIN user_packages up ON up.user_id = u.id
         GROUP BY u.id
         ORDER BY u.id ASC`,
      );

      res.status(200).json({ users: result.rows });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
