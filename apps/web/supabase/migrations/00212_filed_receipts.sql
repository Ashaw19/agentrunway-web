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
-- Idempotent: safe to run twice.
-- ============================================================================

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

ALTER TABLE public.filed_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "filed_receipts_select_own" ON public.filed_receipts;
CREATE POLICY "filed_receipts_select_own" ON public.filed_receipts
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));

REVOKE ALL ON public.filed_receipts FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.filed_receipts FROM authenticated;
GRANT SELECT ON public.filed_receipts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.filed_receipts TO service_role;
