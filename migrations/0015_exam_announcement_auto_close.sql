-- Exams schema version 14: school announcements can close their display window automatically.
BEGIN;
ALTER TABLE exam_announcements ADD COLUMN IF NOT EXISTS auto_close_seconds INTEGER;
COMMIT;
