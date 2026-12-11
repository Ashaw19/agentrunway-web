-- ============================================================================
-- Migration 00209: the morning list's "Done" (email assistant part 5)
--
-- user_settings gains assistant_list_done_at: when Andrew last pressed Done
-- on "What I did since yesterday". The list shows the last 24 hours or
-- everything since this time, whichever starts earlier. Null until the first
-- Done. Written by the server for the signed-in user (POST
-- /api/assistant/morning-list/done); user_settings' existing row level
-- security already limits it to the agent's own row.
--
-- Idempotent: safe to run twice.
-- ============================================================================

ALTER TABLE public.user_settings
  ADD COLUMN IF NOT EXISTS assistant_list_done_at timestamptz NULL;
