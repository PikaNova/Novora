-- exams component version 11: shared API rate limits for multi-instance deployments.
BEGIN;
CREATE TABLE IF NOT EXISTS api_rate_limit_buckets (
  bucket_hash TEXT PRIMARY KEY,
  window_started_at BIGINT NOT NULL,
  request_count BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS api_rate_limit_buckets_updated_idx ON api_rate_limit_buckets(updated_at);
COMMIT;
