-- ============================================================================
-- Migration 00205: deal document reading (email assistant part 4)
--
-- The assistant reads each deal document with an AI model, keeps a short
-- summary, and for an Agreement of Purchase and Sale lists its conditions.
--
-- deal_documents gains the read queue and what was read:
--   read_status      pending -> read, failed or skipped. Pending rows are the
--                    queue, so a small partial index finds them.
--   read_attempts    how many times a read was tried, to stop retrying.
--   read_at          when the last read finished.
--   summary          a short plain description of the document.
--   doc_date         the date the document itself carries, when it has one.
--   doc_type_source  user or assistant. A type the agent chose is never
--                    overwritten by the assistant.
--   reading          the validated model reading (jsonb), so a later document
--                    can re-apply it without another model call.
--
-- deal_conditions holds the conditions of an Agreement of Purchase and Sale,
-- one row per condition, with the clause quoted word for word.
--
-- WHO WRITES deal_conditions. The server only (service role). The agent can
-- read their own rows. There is no INSERT, UPDATE or DELETE grant or policy
-- for authenticated. Deleting a deal document never deletes a condition: the
-- document references use ON DELETE SET NULL.
--
-- assistant_flags gains the kind 'document_change' (a later document changed
-- something an earlier one said). The kind check was created inline in 00203,
-- so Postgres named it assistant_flags_kind_check.
--
-- Idempotent: safe to run twice.
-- ============================================================================

-- ── deal_documents: read queue and reading ──────────────────────────────────

ALTER TABLE public.deal_documents
  ADD COLUMN IF NOT EXISTS read_status text NOT NULL DEFAULT 'pending'
    CHECK (read_status IN ('pending', 'read', 'failed', 'skipped')),
  ADD COLUMN IF NOT EXISTS read_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS read_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS summary text NULL,
  ADD COLUMN IF NOT EXISTS doc_date date NULL,
  ADD COLUMN IF NOT EXISTS doc_type_source text NOT NULL DEFAULT 'assistant'
    CHECK (doc_type_source IN ('user', 'assistant')),
  ADD COLUMN IF NOT EXISTS reading jsonb NULL;

-- A type the agent picked by hand stays theirs.
UPDATE public.deal_documents
   SET doc_type_source = 'user'
 WHERE source = 'manual'
   AND doc_type <> 'other'
   AND doc_type_source <> 'user';

CREATE INDEX IF NOT EXISTS deal_documents_pending_read_idx
  ON public.deal_documents (read_status) WHERE read_status = 'pending';

-- ── deal_conditions ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.deal_conditions (
  id                        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                   uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  deal_file_id              uuid        NOT NULL REFERENCES public.deal_files(id),
  kind                      text        NOT NULL CHECK (kind IN (
    'inspection', 'financing', 'insurance', 'appraisal', 'water', 'septic',
    'wett', 'radon', 'condo_documents', 'survey', 'lawyer_review',
    'sale_of_buyer_property', 'other'
  )),
  label                     text        NOT NULL,
  benefits                  text        NOT NULL CHECK (benefits IN ('buyer', 'seller', 'both')),
  deadline                  date        NULL,
  deadline_text             text        NULL,
  clause_quote              text        NOT NULL,
  status                    text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fulfilled', 'waived')),
  source_document_id        uuid        NULL REFERENCES public.deal_documents(id) ON DELETE SET NULL,
  satisfied_by_document_id  uuid        NULL REFERENCES public.deal_documents(id) ON DELETE SET NULL,
  satisfied_on              date        NULL,
  alert_sent_at             timestamptz NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (deal_file_id, kind, label)
);

CREATE INDEX IF NOT EXISTS deal_conditions_deal_file_idx
  ON public.deal_conditions (deal_file_id);
CREATE INDEX IF NOT EXISTS deal_conditions_user_idx
  ON public.deal_conditions (user_id);
CREATE INDEX IF NOT EXISTS deal_conditions_open_deadline_idx
  ON public.deal_conditions (status, deadline) WHERE status = 'open';
-- Foreign key lookups (ON DELETE SET NULL).
CREATE INDEX IF NOT EXISTS deal_conditions_source_document_idx
  ON public.deal_conditions (source_document_id) WHERE source_document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS deal_conditions_satisfied_by_document_idx
  ON public.deal_conditions (satisfied_by_document_id) WHERE satisfied_by_document_id IS NOT NULL;

DROP TRIGGER IF EXISTS deal_conditions_updated_at ON public.deal_conditions;
CREATE TRIGGER deal_conditions_updated_at
  BEFORE UPDATE ON public.deal_conditions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.deal_conditions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "deal_conditions_select_own" ON public.deal_conditions;
CREATE POLICY "deal_conditions_select_own" ON public.deal_conditions
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.deal_conditions FROM anon, authenticated, service_role;
GRANT SELECT ON public.deal_conditions TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.deal_conditions TO service_role;

-- ── assistant_flags: add 'document_change' ──────────────────────────────────

ALTER TABLE public.assistant_flags DROP CONSTRAINT IF EXISTS assistant_flags_kind_check;
ALTER TABLE public.assistant_flags
  ADD CONSTRAINT assistant_flags_kind_check
  CHECK (kind IN ('discrepancy', 'signing_link', 'unsure_match', 'document_change'));
