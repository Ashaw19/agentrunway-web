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
-- Every APS and amendment whose stored reading is from before coSigned goes
-- back to the read queue once (read, or failed with the reading it kept), so
-- its reading carries coSigned. read_attempts restarts at 0 so the re-read
-- gets its full tries. Until it is read again its deal file is held: the read
-- queue writes no conditions there and alerts go out as before. Applied after
-- the code deploys; safe to run again (a reading with coSigned is left alone).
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
 WHERE doc_type IN ('aps', 'amendment')
   AND read_status IN ('read', 'failed')
   AND reading IS NOT NULL
   AND NOT (reading ? 'coSigned');
