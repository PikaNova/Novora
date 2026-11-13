-- exams component version 10; file 0010 is reserved for runtime logs.
-- Old devices deliberately receive no credential and must be registered again.
BEGIN;
ALTER TABLE device_instances ADD COLUMN IF NOT EXISTS device_credential_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE device_instances ADD COLUMN IF NOT EXISTS guest_token_version BIGINT NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS device_pairing_codes (
  code_hash TEXT PRIMARY KEY,
  grade_id TEXT NOT NULL DEFAULT '',
  class_id TEXT NOT NULL DEFAULT '',
  created_by BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  consumed_at BIGINT
);
CREATE INDEX IF NOT EXISTS device_pairing_codes_expiry_idx ON device_pairing_codes(expires_at);
COMMIT;
