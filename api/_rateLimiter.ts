import { createHash } from 'node:crypto';
import { database } from './_db/client.js';

type RateLimitRow = { request_count: number | string; window_started_at: number | string };

const RATE_LIMIT_RETENTION_MS = 24 * 60 * 60_000;
const RATE_LIMIT_CLEANUP_INTERVAL_MS = 5 * 60_000;
const RATE_LIMIT_CLEANUP_BATCH_SIZE = 500;
let tableSetup: Promise<void> | null = null;
let lastCleanupAt = 0;

export type RateLimitOptions = {
  windowMs: number;
  maxRequests: number;
  now?: () => number;
};

export type RateLimitDecision = {
  allowed: boolean;
  retryAfterMs: number;
};

export const WRITE_TIER_EXEMPT_POST_ACTIONS = new Set([
  'plugin-pair-status',
  'plugin-bootstrap',
  'plugin-viewer-heartbeat',
  'device-heartbeat',
]);

export function isWriteTierExemptAction(action: string): boolean {
  return WRITE_TIER_EXEMPT_POST_ACTIONS.has(action);
}

export function readRateLimitSetting(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function rateLimitDecision(
  count: number,
  windowStartedAt: number,
  now: number,
  options: RateLimitOptions,
): RateLimitDecision {
  const retryAfterMs = Math.max(0, options.windowMs - (now - windowStartedAt));
  return { allowed: count <= options.maxRequests, retryAfterMs: count <= options.maxRequests ? 0 : retryAfterMs };
}

async function ensureRateLimitTable(): Promise<void> {
  if (!tableSetup) {
    tableSetup = (async () => {
      const sql = database();
      await sql`CREATE TABLE IF NOT EXISTS api_rate_limit_buckets (
        bucket_hash TEXT PRIMARY KEY,
        window_started_at BIGINT NOT NULL,
        request_count BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )`;
      await sql`CREATE INDEX IF NOT EXISTS api_rate_limit_buckets_updated_idx ON api_rate_limit_buckets(updated_at)`;
    })().catch((error) => {
      tableSetup = null;
      throw error;
    });
  }
  await tableSetup;
}

async function cleanExpiredRateLimitBuckets(now: number): Promise<void> {
  if (now - lastCleanupAt < RATE_LIMIT_CLEANUP_INTERVAL_MS) return;
  lastCleanupAt = now;
  await database()`
    WITH expired AS (
      SELECT bucket_hash FROM api_rate_limit_buckets
      WHERE updated_at < ${now - RATE_LIMIT_RETENTION_MS}
      ORDER BY updated_at
      LIMIT ${RATE_LIMIT_CLEANUP_BATCH_SIZE}
    )
    DELETE FROM api_rate_limit_buckets AS buckets USING expired
    WHERE buckets.bucket_hash = expired.bucket_hash
  `;
}

/** Atomically consumes a fixed-window request budget shared by all server instances. */
export async function consumeRateLimit(key: string, options: RateLimitOptions): Promise<RateLimitDecision> {
  const now = (options.now ?? Date.now)();
  const windowMs = Math.max(1, Math.floor(options.windowMs));
  const maxRequests = Math.max(1, Math.floor(options.maxRequests));
  const bucketHash = createHash('sha256').update(key).digest('hex');
  await ensureRateLimitTable();
  const rows = (await database()`
    INSERT INTO api_rate_limit_buckets (bucket_hash, window_started_at, request_count, updated_at)
    VALUES (${bucketHash}, ${now}, 1, ${now})
    ON CONFLICT (bucket_hash) DO UPDATE SET
      window_started_at = CASE
        WHEN api_rate_limit_buckets.window_started_at + ${windowMs} <= EXCLUDED.window_started_at
        THEN EXCLUDED.window_started_at
        ELSE api_rate_limit_buckets.window_started_at
      END,
      request_count = CASE
        WHEN api_rate_limit_buckets.window_started_at + ${windowMs} <= EXCLUDED.window_started_at THEN 1
        ELSE api_rate_limit_buckets.request_count + 1
      END,
      updated_at = EXCLUDED.updated_at
    RETURNING request_count, window_started_at
  `) as unknown as RateLimitRow[];
  const row = rows[0];
  if (!row) throw new Error('Rate limiter did not return its shared bucket');
  await cleanExpiredRateLimitBuckets(now).catch(() => {
    lastCleanupAt = 0;
  });
  return rateLimitDecision(Number(row.request_count), Number(row.window_started_at), now, {
    ...options,
    windowMs,
    maxRequests,
  });
}

export async function __resetRateLimiterForTests(): Promise<void> {
  await ensureRateLimitTable();
  await database()`DELETE FROM api_rate_limit_buckets`;
  lastCleanupAt = 0;
}

type RateLimitRequest = {
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  socket?: { remoteAddress?: string | null };
};

function boundedString(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 128) : '';
}

function tokenKey(token: string): string {
  return `token:${createHash('sha256').update(token).digest('hex')}`;
}

export async function consumeRequestRateLimit(
  namespace: string,
  req: RateLimitRequest,
  options: RateLimitOptions,
  ipMultiplier = 100,
): Promise<RateLimitDecision> {
  const sourceKey = getRateLimitKey(req);
  const ipKey = getRateLimitKey({ ...req, headers: { ...req.headers, authorization: undefined } });
  // Keep a wider shared ceiling for schools behind NAT; arbitrary bearer rotation still consumes it.
  const ipLimit = await consumeRateLimit(`${namespace}:ip:${ipKey}`, {
    ...options,
    maxRequests: sourceKey.startsWith('token:') ? options.maxRequests * ipMultiplier : options.maxRequests,
  });
  if (!ipLimit.allowed || sourceKey === ipKey) return ipLimit;
  return consumeRateLimit(`${namespace}:source:${sourceKey}`, options);
}

export function getRateLimitKey(req: RateLimitRequest): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (
    req.method === 'POST' &&
    (body.action === 'device-pair' || body.action === 'device-binding' || body.action === 'guest-login')
  ) {
    const forwarded = req.headers['x-forwarded-for'];
    const header = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const ip = boundedString(header?.split(',')[0]) || boundedString(req.socket?.remoteAddress) || 'unknown';
    return `device-public-ip:${ip}`;
  }
  const authorization = req.headers.authorization;
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  const match = value?.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (token) return tokenKey(token);

  const forwarded = req.headers['x-forwarded-for'];
  const header = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const ip = boundedString(header?.split(',')[0]) || boundedString(req.socket?.remoteAddress) || 'unknown';
  return `ip:${ip}`;
}
