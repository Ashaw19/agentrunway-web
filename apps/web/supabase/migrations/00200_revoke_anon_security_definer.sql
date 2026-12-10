-- 00200: close signed-out access to SECURITY DEFINER functions.
--
-- 00160 revoked EXECUTE from anon, but Postgres also grants EXECUTE to
-- PUBLIC by default, and anon inherits PUBLIC. The 2026-12-10 security
-- advisor still listed 13 functions as callable via /rest/v1/rpc without
-- signing in. This revokes from both anon and PUBLIC.
--
-- No signed-out caller needs any of them: the public website lead hand-off
-- (/api/inbound/website) and the open-house sign-in (/api/open-house-signup)
-- use the service-role client and call none of these.
--
-- Grants kept or removed per function:
--  * Signed-in RPCs (web app, phone app, MCP edge function with the user's
--    JWT): authenticated + service_role keep EXECUTE.
--  * Seat locks: only /api/team-billing/update-seats calls them, with the
--    service-role client, so authenticated loses EXECUTE too.
--  * Trigger and event-trigger functions: Postgres does not check EXECUTE
--    when a trigger fires, and they cannot be called directly, so only
--    service_role keeps EXECUTE.
--
-- Every function already has search_path set (00160); bodies are unchanged.

-- ── Signed-in RPCs: drop anon + PUBLIC, keep authenticated ──────────────
REVOKE EXECUTE ON FUNCTION public.fn_advance_buyer_stage(p_deal_id uuid, p_stage text)                         FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.fn_mark_opportunity_lost(p_id uuid, p_source text, p_lost_reason text, p_notes text) FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.fn_org_crm_activity_summary(p_org_id uuid)                                   FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.fn_org_expense_filing_status(p_org_id uuid)                                  FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.fn_org_pending_deals_summary(p_org_id uuid)                                  FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.fn_promote_listing_appointment(p_listing_id uuid)                            FROM anon, public;
REVOKE EXECUTE ON FUNCTION public.fn_promote_referral(p_referral_id uuid, p_target text, p_buyer_stage text)   FROM anon, public;

GRANT EXECUTE ON FUNCTION public.fn_advance_buyer_stage(p_deal_id uuid, p_stage text)                         TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_mark_opportunity_lost(p_id uuid, p_source text, p_lost_reason text, p_notes text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_org_crm_activity_summary(p_org_id uuid)                                   TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_org_expense_filing_status(p_org_id uuid)                                  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_org_pending_deals_summary(p_org_id uuid)                                  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_promote_listing_appointment(p_listing_id uuid)                            TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_promote_referral(p_referral_id uuid, p_target text, p_buyer_stage text)   TO authenticated, service_role;

-- ── Seat locks: service role only ───────────────────────────────────────
REVOKE EXECUTE ON FUNCTION public.try_acquire_seat_lock(p_org_id uuid, p_ttl_seconds integer)                  FROM anon, public, authenticated;
REVOKE EXECUTE ON FUNCTION public.release_seat_lock(p_org_id uuid)                                             FROM anon, public, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_seat_lock(p_org_id uuid, p_ttl_seconds integer)                   TO service_role;
GRANT EXECUTE ON FUNCTION public.release_seat_lock(p_org_id uuid)                                              TO service_role;

-- ── Trigger and event-trigger functions: service role only ──────────────
REVOKE EXECUTE ON FUNCTION public.guard_org_member_self_update()                                               FROM anon, public, authenticated;
REVOKE EXECUTE ON FUNCTION public.handle_new_user()                                                            FROM anon, public, authenticated;
REVOKE EXECUTE ON FUNCTION public.sync_bank_statement_counts()                                                 FROM anon, public, authenticated;
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable()                                                            FROM anon, public, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_org_member_self_update()                                                TO service_role;
GRANT EXECUTE ON FUNCTION public.handle_new_user()                                                             TO service_role;
GRANT EXECUTE ON FUNCTION public.sync_bank_statement_counts()                                                  TO service_role;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable()                                                             TO service_role;
