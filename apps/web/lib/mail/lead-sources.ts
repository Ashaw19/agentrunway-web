/**
 * Lead sources: which emails may plant a new client from a lead named in the
 * email's text. Everywhere else a person read from an email body is never made
 * a client (apply-plan.ts raises an unsure_match instead), so only these pass:
 *  - a lead-notice service (Follow Up Boss, the Ellis Realty site form,
 *    Andrew's own site form), by its from address;
 *  - a forward ("Fw:" / "Fwd:") from someone Andrew trusts: a stored work
 *    contact he entered or said Yes to (confirmed_at set), any role.
 * The helpers are pure; the loader reads the user's work contacts and fails
 * closed (an empty set) on any error. Logs carry error codes only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const LEAD_NOTICE_SENDERS: ReadonlySet<string> = new Set([
  "leads@followupboss.com",
  "leads@ellisrealty.ca",
  "realtor-site@agentrunway.ca",
]);

const FORWARD_PREFIX = /^\s*fwd?\s*:/i;

const norm = (a: string | null | undefined): string => (a ?? "").trim().toLowerCase();

export function isLeadNoticeSender(address: string | null): boolean {
  const a = norm(address);
  return !!a && LEAD_NOTICE_SENDERS.has(a);
}

/**
 * True for mail from a lead-notice sender, or a forward from a trusted
 * forwarder. A trusted person's own mail (no forward prefix) is not a lead
 * source: a lead named in it is still only flagged.
 */
export function isLeadSource(
  msg: { from_address: string | null; subject: string | null },
  trustedForwarders: ReadonlySet<string>,
): boolean {
  if (isLeadNoticeSender(msg.from_address)) return true;
  const from = norm(msg.from_address);
  return !!from && trustedForwarders.has(from) && FORWARD_PREFIX.test(msg.subject ?? "");
}

/**
 * The lowercased emails of the user's work contacts Andrew trusts
 * (confirmed_at set), any role. Empty on any error, so nothing is trusted.
 */
export async function loadTrustedForwarders(admin: SupabaseClient, userId: string): Promise<Set<string>> {
  try {
    const { data, error } = await admin.from("work_contacts").select("email, confirmed_at").eq("user_id", userId);
    if (error) {
      console.warn("[lead-sources] work_contacts load failed:", (error as { code?: string }).code ?? "");
      return new Set();
    }
    const out = new Set<string>();
    for (const c of (data ?? []) as Array<{ email?: unknown; confirmed_at?: unknown }>) {
      if (!c.confirmed_at || typeof c.email !== "string") continue;
      const e = norm(c.email);
      if (e) out.add(e);
    }
    return out;
  } catch (err) {
    console.warn("[lead-sources] work_contacts load threw:", err instanceof Error ? err.name : "unknown");
    return new Set();
  }
}
