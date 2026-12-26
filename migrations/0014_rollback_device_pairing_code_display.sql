BEGIN;
ALTER TABLE device_pairing_codes DROP COLUMN IF EXISTS code_encrypted;
COMMIT;
