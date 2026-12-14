-- ============================================================================
-- Migration 00214: assistant_alerts kind 'notice'
--
-- A 'notice' alert is the phone reminder that an email from a notice-only
-- service came in (Touchbase showing notices, lib/mail/notice-senders.ts).
-- Such mail never gets a reply, so it gets this alert instead of a reply
-- alert. source_id is the mail_messages.id, as for 'reply' and 'unanswered'.
--
-- Replaces the kind check (00208, inline, so named assistant_alerts_kind_check)
-- with one that also allows 'notice'. Re-runnable.
-- ============================================================================

ALTER TABLE public.assistant_alerts
  DROP CONSTRAINT IF EXISTS assistant_alerts_kind_check;

ALTER TABLE public.assistant_alerts
  ADD CONSTRAINT assistant_alerts_kind_check
  CHECK (kind IN ('reply', 'unanswered', 'flag', 'receipt_question', 'notice'));
