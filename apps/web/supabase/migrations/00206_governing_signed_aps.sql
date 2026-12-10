-- ============================================================================
-- Migration 00206: governing signed APS
--
-- Only the latest co-signed Agreement of Purchase and Sale governs a deal's
-- conditions. Drafts, offers and counter-offers don't.
--
-- deal_conditions.status gains 'replaced': a condition from an agreement that
-- no longer governs. Rows are never deleted; a replaced condition stays for
-- the record, never shows on the checklist and never alerts. The status check
-- was created inline in 00205, so Postgres named it
-- deal_conditions_status_check.
--
-- Every APS and amendment already read goes back to the read queue once, so
-- its reading carries coSigned. read_attempts restarts at 0 so the re-read
-- gets its full tries. Running this twice queues them again, which only
-- costs another read.
-- ============================================================================

-- ── deal_conditions: add 'replaced' ─────────────────────────────────────────

ALTER TABLE public.deal_conditions DROP CONSTRAINT IF EXISTS deal_conditions_status_check;
ALTER TABLE public.deal_conditions
  ADD CONSTRAINT deal_conditions_status_check
  CHECK (status IN ('open', 'fulfilled', 'waived', 'replaced'));

-- ── deal_documents: re-read the agreements once ─────────────────────────────

UPDATE public.deal_documents
   SET read_status = 'pending',
       read_attempts = 0
 WHERE read_status = 'read'
   AND doc_type IN ('aps', 'amendment');
