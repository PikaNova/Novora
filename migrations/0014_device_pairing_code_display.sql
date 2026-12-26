-- Exams schema version 13. Legacy hashes remain usable; their digits cannot be recovered.
BEGIN;
ALTER TABLE device_pairing_codes ADD COLUMN IF NOT EXISTS code_encrypted TEXT NOT NULL DEFAULT '';
COMMIT;
