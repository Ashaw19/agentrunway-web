-- ============================================================================
-- Migration 00196: tighten table grants on the deal file tables (00195)
--
-- After 00195 the project's default privileges still left:
--   service_role   DELETE and TRUNCATE on deal_files and deal_documents
--   authenticated  TRUNCATE, REFERENCES and TRIGGER on work_contacts and
--                  deal_parties (TRUNCATE is not subject to RLS)
-- Deal documents are kept at least seven years after the trade, so no role
-- may delete or truncate deal_files or deal_documents directly. The one path
-- that removes rows is fn_link_deal_file_to_transaction (SECURITY DEFINER,
-- runs as the owner). Deleting an account still cascades: foreign key
-- actions run as the table owner and need no DELETE grant
-- (apps/web/app/api/account/route.ts relies on auth.admin.deleteUser).
-- ============================================================================

REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.deal_files     FROM service_role;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.deal_documents FROM service_role;

REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.work_contacts FROM authenticated, service_role;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON public.deal_parties  FROM authenticated, service_role;
