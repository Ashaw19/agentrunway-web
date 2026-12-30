-- 00224: calendar sync can save events.
--
-- WHY. The Google and Outlook syncs upsert calendar_events ON CONFLICT
-- (user_id, google_event_id) and (user_id, outlook_event_id). Both unique
-- indexes were partial (WHERE ... IS NOT NULL), and Postgres won't match a
-- plain ON CONFLICT to a partial index (42P10), so no save could succeed.
-- Nothing had ever been saved (0 rows on 2026-12-30).
--
-- A full unique index keeps the same rule: null ids never conflict.

DROP INDEX IF EXISTS public.idx_calendar_events_user_google;
CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_user_google
  ON public.calendar_events (user_id, google_event_id);

DROP INDEX IF EXISTS public.idx_calendar_events_user_outlook;
CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_user_outlook
  ON public.calendar_events (user_id, outlook_event_id);
