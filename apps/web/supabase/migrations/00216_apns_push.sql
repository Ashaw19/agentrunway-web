-- ============================================================================
-- Migration 00216: push notifications to the iPhone app, sent straight to Apple
--
-- push_tokens gains the phone's own Apple (APNs) token. Expo's push service
-- needs an Expo account; Apple's needs only the developer account. The old
-- expo_push_token column is kept (now nullable) and no longer written.
--   apns_token        the device token, hex.
--   apns_environment  production (TestFlight, App Store) | development (Xcode).
--   disabled_at       set when Apple says the token is gone; never sent to again.
--   last_error        Apple's reason for the last failure, for support only.
--
-- WHO WRITES push_tokens. The server only (service role), through
-- /api/push/devices. The agent can read their own rows. Before this the phone
-- wrote rows itself; the table was empty in prod when this ran.
--
-- assistant_alerts gains a channel. 'calendar' alerts are Outlook events, as
-- before. 'push' alerts go to the phone: alert_at is when to send (now, or
-- 7:30 the next morning at night), push_* hold what to show, and the mail-sync
-- run sends them. A push that can't be sent turns back into a calendar alert.
--
-- Idempotent: safe to run twice.
-- ============================================================================

ALTER TABLE public.push_tokens
  ALTER COLUMN expo_push_token DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS apns_token text NULL,
  ADD COLUMN IF NOT EXISTS apns_environment text NULL,
  ADD COLUMN IF NOT EXISTS disabled_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_error text NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'push_tokens_apns_environment_check') THEN
    ALTER TABLE public.push_tokens
      ADD CONSTRAINT push_tokens_apns_environment_check
      CHECK (apns_environment IS NULL OR apns_environment IN ('production', 'development'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS push_tokens_user_apns_token_key
  ON public.push_tokens (user_id, apns_token);

-- Server-only writes; the agent reads their own rows (RLS policy from 00077).
REVOKE ALL ON public.push_tokens FROM anon, authenticated;
GRANT SELECT ON public.push_tokens TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.push_tokens TO service_role;

ALTER TABLE public.assistant_alerts
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'calendar',
  ADD COLUMN IF NOT EXISTS push_title text NULL,
  ADD COLUMN IF NOT EXISTS push_body text NULL,
  ADD COLUMN IF NOT EXISTS push_url text NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assistant_alerts_channel_check') THEN
    ALTER TABLE public.assistant_alerts
      ADD CONSTRAINT assistant_alerts_channel_check CHECK (channel IN ('calendar', 'push'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS assistant_alerts_push_due_idx
  ON public.assistant_alerts (user_id, alert_at)
  WHERE channel = 'push' AND status = 'pending';
