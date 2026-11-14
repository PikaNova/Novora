-- Exams schema version 12. Safe to run more than once; code IDs reveal no secret hash.
BEGIN;
ALTER TABLE device_pairing_codes ADD COLUMN IF NOT EXISTS code_id TEXT NOT NULL DEFAULT md5(random()::text || clock_timestamp()::text);
ALTER TABLE device_pairing_codes ADD COLUMN IF NOT EXISTS invalidated_at BIGINT;
ALTER TABLE device_pairing_codes ALTER COLUMN code_id SET DEFAULT md5(random()::text || clock_timestamp()::text);
UPDATE device_pairing_codes SET code_id=md5(random()::text || clock_timestamp()::text || code_hash) WHERE code_id='';
CREATE UNIQUE INDEX IF NOT EXISTS device_pairing_codes_code_id_idx ON device_pairing_codes(code_id);
COMMIT;
