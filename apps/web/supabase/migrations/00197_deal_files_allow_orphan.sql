-- ============================================================================
-- Migration 00197: let a deal file outlive its deals
--
-- 00195 required every deal file to point at a pipeline deal or a
-- transaction (deal_files_has_deal). With ON DELETE SET NULL on both
-- references, deleting the only deal a file pointed at would fail that check,
-- so a deal with a deal file could not be deleted. Deleting a deal must never
-- fail because of its deal file, and the documents must survive (kept at
-- least seven years after the trade). The check is dropped: a deal file whose
-- deals are deleted stays, with both ids null, and keeps its documents. A
-- later task can show these as documents from deleted deals.
-- ============================================================================

ALTER TABLE public.deal_files DROP CONSTRAINT IF EXISTS deal_files_has_deal;
