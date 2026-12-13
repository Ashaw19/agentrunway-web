-- resolve_inbound_alias (00106) maps an email-forwarding alias to a user id.
-- It was meant for the server only (00106 granted service_role alone), but
-- Supabase's default privileges left it callable by signed-in users through
-- /rest/v1/rpc (security advisor, 2026-12-13). Nothing in the app calls it.
-- Server only again. Re-runnable.
REVOKE EXECUTE ON FUNCTION public.resolve_inbound_alias(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_inbound_alias(text) TO service_role;
