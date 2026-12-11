-- ============================================================================
-- Migration 00207: act on mail (email assistant part 5)
--
-- The assistant now acts on each email it has understood: files documents,
-- raises condition flags, and records receipts.
--
-- mail_messages gains apply tracking:
--   applied_at      when the assistant finished acting on the message.
--   apply_error     the last reason acting failed.
--   apply_attempts  how many times acting was tried, to stop retrying.
-- Mail already understood before this migration is stamped applied so the
-- assistant does not act on old mail. The partial index finds the queue.
--
-- mail_receipts holds one receipt per message: what the assistant read, who
-- decided business or personal, and the expense it created (if any).
-- vendor_rules holds a standing business or personal answer per vendor.
--
-- WHO WRITES. The server only (service role). The agent can read their own
-- rows. There is no INSERT, UPDATE or DELETE policy or grant for
-- authenticated on either table.
--
-- assistant_flags gains the kind 'condition_email'. The kind check is named
-- assistant_flags_kind_check (see 00205).
--
-- Idempotent: safe to run twice.
-- ============================================================================

-- ── mail_messages: apply tracking ───────────────────────────────────────────

ALTER TABLE public.mail_messages
  ADD COLUMN IF NOT EXISTS applied_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS apply_error text NULL,
  ADD COLUMN IF NOT EXISTS apply_attempts int NOT NULL DEFAULT 0;

-- Old understood mail is not acted on.
UPDATE public.mail_messages SET applied_at = now() WHERE status = 'understood' AND applied_at IS NULL;

CREATE INDEX IF NOT EXISTS mail_messages_unapplied_idx
  ON public.mail_messages (user_id, understood_at)
  WHERE status = 'understood' AND applied_at IS NULL;

-- ── mail_receipts ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.mail_receipts (
  id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid          NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  mail_message_id  uuid          NOT NULL REFERENCES public.mail_messages(id) ON DELETE CASCADE,
  vendor           text          NOT NULL,
  vendor_key       text          NOT NULL,
  total            numeric(12,2) NOT NULL,
  hst              numeric(12,2) NULL,
  receipt_date     date          NULL,
  category_key     text          NULL,
  quote            text          NOT NULL,
  decision         text          NOT NULL CHECK (decision IN ('business', 'personal', 'ask')),
  decided_by       text          NOT NULL CHECK (decided_by IN ('assistant', 'vendor_rule', 'andrew')),
  -- Deliberately NO foreign key to receipt_expenses: the AI undo function
  -- fn_ai_row_references (00182) refuses to undo-delete a row that any foreign
  -- key points at, so an FK here would make every automatic expense impossible
  -- to undo. The link is a plain uuid; a deleted expense leaves a stale id.
  expense_id       uuid          NULL,
  created_at       timestamptz   NOT NULL DEFAULT now(),
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (user_id, mail_message_id)
);

-- Foreign key lookups.
CREATE INDEX IF NOT EXISTS mail_receipts_mail_message_idx
  ON public.mail_receipts (mail_message_id);
CREATE INDEX IF NOT EXISTS mail_receipts_expense_idx
  ON public.mail_receipts (expense_id) WHERE expense_id IS NOT NULL;

DROP TRIGGER IF EXISTS mail_receipts_updated_at ON public.mail_receipts;
CREATE TRIGGER mail_receipts_updated_at
  BEFORE UPDATE ON public.mail_receipts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.mail_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "mail_receipts_select_own" ON public.mail_receipts;
CREATE POLICY "mail_receipts_select_own" ON public.mail_receipts
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.mail_receipts FROM anon, authenticated, service_role;
GRANT SELECT ON public.mail_receipts TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.mail_receipts TO service_role;

-- ── vendor_rules ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.vendor_rules (
  user_id     uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  vendor_key  text        NOT NULL,
  decision    text        NOT NULL CHECK (decision IN ('business', 'personal')),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, vendor_key)
);

DROP TRIGGER IF EXISTS vendor_rules_updated_at ON public.vendor_rules;
CREATE TRIGGER vendor_rules_updated_at
  BEFORE UPDATE ON public.vendor_rules
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.vendor_rules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "vendor_rules_select_own" ON public.vendor_rules;
CREATE POLICY "vendor_rules_select_own" ON public.vendor_rules
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.vendor_rules FROM anon, authenticated, service_role;
GRANT SELECT ON public.vendor_rules TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.vendor_rules TO service_role;

-- ── assistant_flags: add 'condition_email' ──────────────────────────────────

ALTER TABLE public.assistant_flags DROP CONSTRAINT IF EXISTS assistant_flags_kind_check;
ALTER TABLE public.assistant_flags
  ADD CONSTRAINT assistant_flags_kind_check
  CHECK (kind IN ('discrepancy', 'signing_link', 'unsure_match', 'document_change', 'condition_email'));
