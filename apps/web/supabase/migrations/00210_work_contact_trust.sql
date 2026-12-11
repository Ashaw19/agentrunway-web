-- ============================================================================
-- Migration 00210: which saved people may change a closing date by email
--
-- work_contacts gains two answers Andrew gives:
--   confirmed_at       he trusts this person's emails to change a closing
--                      date (the email assistant applies a change they state)
--   trust_declined_at  he said no: their emailed changes stay notes for him
-- Both null: not asked yet. The email assistant saves people it meets with
-- both null, so it never trusts someone it added itself; the morning list
-- asks Andrew about each one with a closing-date role and an email address.
--
-- Backfill: every person the email assistant did not create (no insert under
-- tool 'emailAssistant' in the AI ledger) was entered by Andrew, so counts as
-- confirmed from when it was saved. The updated_at trigger is held off for
-- the backfill so no row looks edited.
--
-- Idempotent: safe to run twice. The backfill runs only in the run that adds
-- the columns, never again: by a later run the ledger's insert rows may be
-- gone (13-month retention), and a person the assistant saved must never be
-- trusted without Andrew's answer.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'work_contacts' AND column_name = 'confirmed_at'
  ) THEN
    ALTER TABLE public.work_contacts
      ADD COLUMN confirmed_at timestamptz NULL,
      ADD COLUMN IF NOT EXISTS trust_declined_at timestamptz NULL;

    ALTER TABLE public.work_contacts DISABLE TRIGGER work_contacts_updated_at;

    UPDATE public.work_contacts wc
       SET confirmed_at = wc.created_at
     WHERE NOT EXISTS (
       SELECT 1
         FROM public.ai_run_writes w
        WHERE w.tool_name = 'emailAssistant'
          AND w.table_name = 'work_contacts'
          AND w.action = 'insert'
          AND w.row_id = wc.id::text
     );

    ALTER TABLE public.work_contacts ENABLE TRIGGER work_contacts_updated_at;
  END IF;
END $$;

ALTER TABLE public.work_contacts
  ADD COLUMN IF NOT EXISTS trust_declined_at timestamptz NULL;
