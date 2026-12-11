-- ============================================================================
-- Migration 00212: filed receipts (emailed bills already counted elsewhere)
--
-- Andrew wants every business receipt that arrives by email kept in Agent
-- Runway (docs/superpowers/specs/2026-12-11-emailed-receipt-files-design.md).
-- A bill a recurring expense already counts (QuickBooks, the phone bill) must
-- never become a second expense, so its file is kept here instead: proof,
-- not an expense. No expense total, T2125 line, GST34 figure or ITC reads
-- this table.
--
-- One row per email. Written by the server (service role) only; the agent
-- reads their own. recurring_expense_id is a plain uuid (no foreign key), so
-- a recurring entry can be deleted or undone without touching its proof.
--
-- Also: the receipts bucket accepts PDFs (it was images only, so a PDF
-- receipt attached to an email was never stored), and mail_receipts gains
-- filed_at / file_attempts so the receipt catch-up (lib/mail/receipt-catchup.ts)
-- reads only receipts still to file and gives up on one after 3 tries.
--
-- Idempotent: safe to run twice.
-- ============================================================================

UPDATE storage.buckets
   SET allowed_mime_types = array_append(allowed_mime_types, 'application/pdf')
 WHERE id = 'receipts'
   AND allowed_mime_types IS NOT NULL
   AND NOT ('application/pdf' = ANY (allowed_mime_types));

ALTER TABLE public.mail_receipts
  ADD COLUMN IF NOT EXISTS filed_at      timestamptz NULL,
  ADD COLUMN IF NOT EXISTS file_attempts integer     NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS mail_receipts_to_file_idx
  ON public.mail_receipts (created_at)
  WHERE decision = 'business' AND filed_at IS NULL;

CREATE TABLE IF NOT EXISTS public.filed_receipts (
  id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid          NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  mail_message_id      uuid          NOT NULL REFERENCES public.mail_messages(id) ON DELETE CASCADE,
  mail_receipt_id      uuid          NULL,
  vendor               text          NOT NULL,
  receipt_date         date          NULL,
  total                numeric(12,2) NULL,
  hst                  numeric(12,2) NULL,
  file_path            text          NULL,
  -- Why it is not an expense: a recurring expense counts it, it was already
  -- in Agent Runway, or no expense was made (no total could be read).
  counted_in           text          NOT NULL DEFAULT 'recurring'
                       CHECK (counted_in IN ('recurring', 'already_in_ar', 'not_added')),
  recurring_expense_id uuid          NULL,
  created_at           timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT filed_receipts_one_per_email UNIQUE (user_id, mail_message_id)
);

CREATE INDEX IF NOT EXISTS filed_receipts_user_date_idx
  ON public.filed_receipts (user_id, receipt_date DESC);
CREATE INDEX IF NOT EXISTS filed_receipts_mail_message_idx
  ON public.filed_receipts (mail_message_id);

ALTER TABLE public.filed_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "filed_receipts_select_own" ON public.filed_receipts;
CREATE POLICY "filed_receipts_select_own" ON public.filed_receipts
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.filed_receipts FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.filed_receipts FROM authenticated;
GRANT SELECT ON public.filed_receipts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.filed_receipts TO service_role;
