-- VACUUM must not lock these tables to give the empty pages at their end back to the disk: while the file system is slow it
-- holds that lock for seconds, and the service waits only 1.5 s for one. Calls between applications insert into all three
-- (PRD 0100). Old rows are deleted from them, and new rows use the empty pages again.
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE service_call SET (vacuum_truncate = false);
ALTER TABLE service_call_rate SET (vacuum_truncate = false);
ALTER TABLE service_event SET (vacuum_truncate = false);
