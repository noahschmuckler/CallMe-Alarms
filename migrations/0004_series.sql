-- Recurring calls ("series"). Apply once, after saving a D1 restore point:
--   npx wrangler d1 execute callme-alarms --remote --file=migrations/0004_series.sql
CREATE TABLE IF NOT EXISTS series (
 series_id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
 repeats INTEGER NOT NULL, snooze_minutes INTEGER NOT NULL, max_snoozes INTEGER NOT NULL,
 retry_minutes INTEGER NOT NULL, max_retries INTEGER NOT NULL, until_ack INTEGER NOT NULL, late_ok INTEGER NOT NULL,
 days TEXT NOT NULL, at TEXT NOT NULL, at_by_day TEXT NOT NULL DEFAULT '', start_date TEXT NOT NULL, end_date TEXT,
 pushover_alert INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active',
 revision INTEGER NOT NULL DEFAULT 1, command_id TEXT NOT NULL, content_hash TEXT NOT NULL, checkin_due TEXT NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- One row per series date ever materialized; never recreated, so a skipped or moved day stays that way.
CREATE TABLE IF NOT EXISTS occurrences (
 series_id TEXT NOT NULL, occurrence_date TEXT NOT NULL, reminder_id TEXT NOT NULL UNIQUE, schedule_id TEXT,
 state TEXT NOT NULL, created_at TEXT NOT NULL, alerted_at TEXT, PRIMARY KEY (series_id, occurrence_date)
);
ALTER TABLE schedules ADD COLUMN series_id TEXT;
ALTER TABLE schedules ADD COLUMN occurrence_date TEXT;
ALTER TABLE schedules ADD COLUMN kind TEXT;
ALTER TABLE schedules ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reminders ADD COLUMN series_id TEXT;
CREATE INDEX IF NOT EXISTS schedule_series ON schedules(series_id, enabled);
