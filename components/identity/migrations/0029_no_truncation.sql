-- After deletions, VACUUM gives the empty pages at the end of a table back to the disk. Meanwhile it locks the table
-- against everything, and while the file system is slow it does not let go, not even when it is cancelled. Every
-- request inserts into consumed_proof and reads platform_session, and the service waits 1.5 s for a lock. An automatic
-- VACUUM of consumed_proof stopped every application for seven seconds in this way. Both tables now keep their empty
-- pages, which new rows use again.

-- A VACUUM that runs now holds the lock that this needs. The service's own 1.5 s could be too short.
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE consumed_proof SET (vacuum_truncate = false);
ALTER TABLE platform_session SET (vacuum_truncate = false);
