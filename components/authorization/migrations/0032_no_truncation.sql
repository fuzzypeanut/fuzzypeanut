-- VACUUM must not lock these tables to give the empty pages at their end back to the disk, see Identity's migration 0029:
-- while the file system is slow it holds that lock for seconds, and the service waits only 1.5 s for one. Calls between
-- applications insert into the first three (PRD 0100), and every change of a policy into the last one while a hold is open
-- (PRD 0103). Old rows are deleted from all of them. New rows use the empty pages again.
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE service_call SET (vacuum_truncate = false);
ALTER TABLE service_call_rate SET (vacuum_truncate = false);
ALTER TABLE service_event SET (vacuum_truncate = false);
-- PostgreSQL keeps large policies in a second table, which has the setting for itself.
ALTER TABLE access_hold_policy SET (vacuum_truncate = false, toast.vacuum_truncate = false);
