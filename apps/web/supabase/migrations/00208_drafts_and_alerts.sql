-- ============================================================================
-- Migration 00208: reply drafts and phone alerts (email assistant part 5)
--
-- mail_messages gains draft tracking:
--   draft_state     none | requesting | created | failed | skipped. The state
--                   is set to 'requesting' before Graph is asked, so a call
--                   that died mid-way is found and never drafted twice.
--   draft_graph_id  the Outlook draft's message id.
--   draft_web_link  the link that opens the draft in Outlook.
--   draft_attempts  how many times drafting was tried, to stop retrying.
--   replied_at      when Andrew's own reply was seen in the same conversation.
--
-- assistant_alerts holds one phone alert (an Outlook calendar event) per
-- thing worth a nudge. kind says what it is about; source_id points at
-- mail_messages (reply, unanswered), assistant_flags (flag) or mail_receipts
-- (receipt_question). source_id has no foreign key because it points at a
-- different table by kind.
--
-- WHO WRITES. The server only (service role). The agent can read their own
-- rows. There is no INSERT, UPDATE or DELETE policy or grant for authenticated.
--
-- Idempotent: safe to run twice.
-- ============================================================================

-- ── mail_messages: draft tracking ───────────────────────────────────────────

ALTER TABLE public.mail_messages
  ADD COLUMN IF NOT EXISTS draft_state text NOT NULL DEFAULT 'none'
    CHECK (draft_state IN ('none', 'requesting', 'created', 'failed', 'skipped')),
  ADD COLUMN IF NOT EXISTS draft_graph_id text NULL,
  ADD COLUMN IF NOT EXISTS draft_web_link text NULL,
  ADD COLUMN IF NOT EXISTS draft_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS replied_at timestamptz NULL;

-- ── assistant_alerts ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.assistant_alerts (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind        text        NOT NULL CHECK (kind IN ('reply', 'unanswered', 'flag', 'receipt_question')),
  source_id   uuid        NOT NULL,
  event_id    text        NULL,
  alert_at    timestamptz NOT NULL,
  status      text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'cleared')),
  attempts    int         NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, source_id)
);

CREATE INDEX IF NOT EXISTS assistant_alerts_user_status_idx
  ON public.assistant_alerts (user_id, status);

DROP TRIGGER IF EXISTS assistant_alerts_updated_at ON public.assistant_alerts;
CREATE TRIGGER assistant_alerts_updated_at
  BEFORE UPDATE ON public.assistant_alerts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.assistant_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "assistant_alerts_select_own" ON public.assistant_alerts;
CREATE POLICY "assistant_alerts_select_own" ON public.assistant_alerts
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.assistant_alerts FROM anon, authenticated, service_role;
GRANT SELECT ON public.assistant_alerts TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.assistant_alerts TO service_role;
