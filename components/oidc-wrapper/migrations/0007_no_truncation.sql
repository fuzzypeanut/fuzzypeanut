-- Every sign-in inserts a row here and deletes it again. VACUUM must not lock the table to give its empty pages back,
-- see Identity's migration 0029: the service waits only 1.5 s for a lock.
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE authentication_flow SET (vacuum_truncate = false);
