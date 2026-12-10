-- Migration 00202: switch the mail sync schedule on.
--
-- 00198 created the pg_cron job `mail-sync-every-5-min` inactive, so nothing
-- called /api/cron/mail-sync before the route shipped. This turns it on.
--
-- Note: re-running 00198 unschedules and recreates the job inactive; if 00198
-- is ever re-applied, re-apply this migration afterwards.

SELECT cron.alter_job(jobid, active := true)
FROM cron.job
WHERE jobname = 'mail-sync-every-5-min';
