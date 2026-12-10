-- ============================================================================
-- Migration 00201: mail_messages 'processing' status (email assistant part 2)
--
--   status 'processing'  a run has claimed the row for a model call. The
--                        claim is one UPDATE ... WHERE status = 'pending', so
--                        two overlapping runs never understand the same mail.
--   claimed_at           when the row was claimed. A row still 'processing'
--                        15 minutes later (a run that died) goes back to
--                        'pending' at the start of the next run. Rows claimed
--                        since the start of the Atlantic day count toward the
--                        per-account daily cap of model calls.
--
-- DISCONNECT. Disconnecting Outlook deletes the account's mail_sync_state
-- rows (service role, filtered to the verified user), so a reconnect starts
-- intake fresh. 00198 gave service_role no DELETE on that table; granted
-- here. authenticated still holds SELECT only.
-- ============================================================================

ALTER TABLE public.mail_messages
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

ALTER TABLE public.mail_messages
  DROP CONSTRAINT IF EXISTS mail_messages_status_check;

ALTER TABLE public.mail_messages
  ADD CONSTRAINT mail_messages_status_check
  CHECK (status IN ('pending', 'processing', 'skipped', 'understood', 'error'));

-- The daily cap counts an account's claims since the start of today.
CREATE INDEX IF NOT EXISTS mail_messages_user_claimed_idx
  ON public.mail_messages (user_id, claimed_at)
  WHERE claimed_at IS NOT NULL;

-- The disconnect route clears an account's sync state.
GRANT DELETE ON public.mail_sync_state TO service_role;
