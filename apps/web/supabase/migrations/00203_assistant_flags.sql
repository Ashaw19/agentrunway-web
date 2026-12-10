-- ============================================================================
-- Migration 00203: assistant_flags (email assistant part 3)
--
-- Things the Outlook assistant noticed while backfilling a deal file and
-- wants the agent to look at, without changing anything on the deal:
--   discrepancy   a price, date or address in the mail differs from the deal
--   signing_link  a signing request (DocuSign and the like) was seen
--   unsure_match  mail that may belong to this deal but was not sure enough
--
-- WHO WRITES. The server only (service role). The agent can read their own
-- flags and dismiss one (status open -> dismissed). There is no INSERT or
-- DELETE grant or policy for authenticated, and authenticated can update the
-- status column only, so a flag cannot be re-pointed at another account's
-- deal file or message.
--
-- ONE FLAG ONCE. Unique on (user_id, kind, mail_message_id, title) with
-- NULLS NOT DISTINCT (Postgres 15), so a flag with no message is unique too
-- and a re-run of the backfill never duplicates a flag.
--
-- Undo (00182) is generic and deny-list based: it needs no change here.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.assistant_flags (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind             text        NOT NULL CHECK (kind IN ('discrepancy', 'signing_link', 'unsure_match')),
  deal_file_id     uuid        NULL REFERENCES public.deal_files(id) ON DELETE SET NULL,
  mail_message_id  uuid        NULL REFERENCES public.mail_messages(id) ON DELETE SET NULL,
  title            text        NOT NULL,
  details          jsonb       NOT NULL DEFAULT '{}',
  status           text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS assistant_flags_user_kind_message_title_key
  ON public.assistant_flags (user_id, kind, mail_message_id, title) NULLS NOT DISTINCT;
-- Foreign key lookups (ON DELETE SET NULL) and the deal file's open flags.
CREATE INDEX IF NOT EXISTS assistant_flags_deal_file_idx
  ON public.assistant_flags (deal_file_id) WHERE deal_file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS assistant_flags_mail_message_idx
  ON public.assistant_flags (mail_message_id) WHERE mail_message_id IS NOT NULL;

CREATE TRIGGER assistant_flags_updated_at
  BEFORE UPDATE ON public.assistant_flags
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.assistant_flags ENABLE ROW LEVEL SECURITY;

CREATE POLICY "assistant_flags_select_own" ON public.assistant_flags
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

CREATE POLICY "assistant_flags_update_own" ON public.assistant_flags
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (user_id = (select auth.uid()));

REVOKE ALL ON public.assistant_flags FROM anon, authenticated, service_role;
GRANT SELECT ON public.assistant_flags TO authenticated;
GRANT UPDATE (status) ON public.assistant_flags TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.assistant_flags TO service_role;
