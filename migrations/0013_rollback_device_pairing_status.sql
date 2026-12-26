-- Stop the newer service before rollback. Original hash/expiry/single-use records remain.
BEGIN;
ALTER TABLE device_pairing_codes DROP COLUMN IF EXISTS code_id;
ALTER TABLE device_pairing_codes DROP COLUMN IF EXISTS invalidated_at;
COMMIT;
