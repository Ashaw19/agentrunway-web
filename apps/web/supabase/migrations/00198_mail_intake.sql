-- ============================================================================
-- Migration 00198: mail intake (email assistant part 2)
--
--   mail_messages    one row per Outlook message pulled from Microsoft Graph
--                    (inbox and sent), with what the model understood of it.
--                    Unique per account on the Graph id, so a re-pulled
--                    message is stored once.
--   mail_sync_state  one row per account and folder: the Graph delta link and
--                    when intake started (only mail after that is pulled).
--
-- WRITES. Only the service role writes these tables (the mail-sync route).
-- Signed-in users can read their own rows and nothing else: there are no
-- INSERT, UPDATE or DELETE policies, and authenticated holds SELECT only.
-- Deleting an account still cascades: foreign key actions run as the table
-- owner and need no DELETE grant.
--
-- TOKEN. The cron job calls /api/cron/mail-sync with a random token kept in
-- Vault as mail_sync_token. The route checks it with fn_check_mail_sync_token,
-- which only the service role may run. The token is made here, inside the
-- database, and never appears in this file or in the app's code.
--
-- SCHEDULE. mail-sync-every-5-min is created switched OFF, because the route
-- does not exist yet. The migration that ships the route switches it on.
--
-- Data API: new tables need explicit grants (supabase.com/changelog/45329).
-- ============================================================================

-- ── mail_messages ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.mail_messages (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  graph_id         text        NOT NULL,
  conversation_id  text,
  folder           text        NOT NULL CHECK (folder IN ('inbox', 'sent')),
  from_address     text,
  from_name        text,
  to_addresses     text[]      NOT NULL DEFAULT '{}',
  cc_addresses     text[]      NOT NULL DEFAULT '{}',
  subject          text,
  received_at      timestamptz NOT NULL,
  body_text        text,
  has_attachments  boolean     NOT NULL DEFAULT false,
  -- Array of { id, name, contentType, size, isInline }. Metadata only.
  attachments      jsonb       NOT NULL DEFAULT '[]'::jsonb,
  status           text        NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'skipped', 'understood', 'error')),
  skip_reason      text,
  understanding    jsonb,
  model            text,
  error            text,
  understood_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_messages_user_graph_key UNIQUE (user_id, graph_id)
);

-- The understand step reads pending messages oldest first, per account.
CREATE INDEX IF NOT EXISTS mail_messages_user_status_received_idx
  ON public.mail_messages (user_id, status, received_at);

ALTER TABLE public.mail_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "mail_messages_select_own" ON public.mail_messages;
CREATE POLICY "mail_messages_select_own" ON public.mail_messages
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.mail_messages FROM anon, authenticated, service_role;
GRANT SELECT ON public.mail_messages TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.mail_messages TO service_role;

-- ── mail_sync_state ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.mail_sync_state (
  user_id      uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  folder       text        NOT NULL CHECK (folder IN ('inbox', 'sent')),
  delta_link   text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  last_run_at  timestamptz,
  PRIMARY KEY (user_id, folder)
);

ALTER TABLE public.mail_sync_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "mail_sync_state_select_own" ON public.mail_sync_state;
CREATE POLICY "mail_sync_state_select_own" ON public.mail_sync_state
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.mail_sync_state FROM anon, authenticated, service_role;
GRANT SELECT ON public.mail_sync_state TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.mail_sync_state TO service_role;

-- ── Vault token ─────────────────────────────────────────────────────────────
-- Made once, from random bytes inside the database. Re-running keeps it.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'mail_sync_token') THEN
    PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'mail_sync_token');
  END IF;
END
$$;

-- ── Token check ─────────────────────────────────────────────────────────────
-- True only when p_token equals the Vault token. Never returns the token.

CREATE OR REPLACE FUNCTION public.fn_check_mail_sync_token(p_token text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, vault
AS $$
  SELECT coalesce(
    p_token IS NOT NULL
    AND p_token <> ''
    AND p_token = (
      SELECT decrypted_secret FROM vault.decrypted_secrets
       WHERE name = 'mail_sync_token'
       LIMIT 1
    ),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.fn_check_mail_sync_token(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_check_mail_sync_token(text) TO service_role;

-- ── Schedule (held) ─────────────────────────────────────────────────────────
-- Every 5 minutes, POST to the mail-sync route with the Vault token in a
-- header. The token is read from Vault when the job runs, not stored in the
-- job. Created inactive; the migration that ships the route turns it on.

DO $$
DECLARE
  v_job bigint;
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'mail-sync-every-5-min';

  v_job := cron.schedule(
    'mail-sync-every-5-min',
    '*/5 * * * *',
    $cmd$
    SELECT net.http_post(
      url := 'https://agentrunway.ca/api/cron/mail-sync',
      headers := jsonb_build_object(
        'x-mail-sync-token', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'mail_sync_token'),
        'content-type', 'application/json'
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 290000
    );
    $cmd$
  );

  PERFORM cron.alter_job(job_id := v_job, active := false);
END
$$;
