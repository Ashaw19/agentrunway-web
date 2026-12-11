"use server";

/**
 * Allow or refuse an app's request to connect (Supabase Auth OAuth server).
 * Both run as the signed-in user. Allow re-reads the request and approves it
 * only when it returns to Claude's connector callback (consent-rules.ts); the
 * browser is only ever sent on to that callback, never to another address.
 */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { AUTHORIZATION_ID_COOKIE, cleanAuthorizationId, isAllowedRedirect } from "@/lib/oauth/consent-rules";

export type ConsentProblem = "missing" | "signed_out" | "expired" | "not_claude" | "failed" | "refused";

/** Clears the kept id, then goes back to Claude, or to this page with a problem. */
async function finish(redirectUrl: string | null | undefined, problem: ConsentProblem): Promise<void> {
  (await cookies()).delete({ name: AUTHORIZATION_ID_COOKIE, path: "/oauth/consent" });
  if (redirectUrl && isAllowedRedirect(redirectUrl)) redirect(redirectUrl);
  redirect(`/oauth/consent?problem=${problem}`);
}

export async function allowConnection(formData: FormData): Promise<void> {
  const id = cleanAuthorizationId(formData.get("authorization_id"));
  if (!id) return finish(null, "missing");
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return finish(null, "signed_out");

  const details = await supabase.auth.oauth.getAuthorizationDetails(id);
  if (details.error || !details.data) return finish(null, "expired");
  if (!("authorization_id" in details.data)) return finish(details.data.redirect_url, "expired");
  if (!isAllowedRedirect(details.data.redirect_uri)) return finish(null, "not_claude");

  const approved = await supabase.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true });
  return finish(approved.error ? null : approved.data?.redirect_url, "failed");
}

export async function refuseConnection(formData: FormData): Promise<void> {
  const id = cleanAuthorizationId(formData.get("authorization_id"));
  if (!id) return finish(null, "refused");
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return finish(null, "signed_out");
  const denied = await supabase.auth.oauth.denyAuthorization(id, { skipBrowserRedirect: true });
  return finish(denied.error ? null : denied.data?.redirect_url, "refused");
}
