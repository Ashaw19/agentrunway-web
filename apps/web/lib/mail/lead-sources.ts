/**
 * Lead sources: which emails may plant a new client from a lead named in the
 * email's text. Everywhere else a person read from an email body is never made
 * a client (apply-plan.ts raises an unsure_match instead), so only these pass:
 *  - a lead-notice service (Follow Up Boss, the Ellis Realty site form,
 *    Andrew's own site form), by its from address;
 *  - a forward ("Fw:" / "Fwd:") from someone Andrew trusts: a stored work
 *    contact he entered or said Yes to (confirmed_at set), any role.
 * The helpers are pure. readTrustedForwarders reads the user's work contacts
 * and throws on an error; loadTrustedForwarders fails closed (an empty set).
 * Logs and errors carry error codes only.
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
 * (confirmed_at set), any role. Throws on a database error (the error
 * carries the code only), so a caller can retry rather than treat every lead
 * as untrusted.
 */
export async function readTrustedForwarders(admin: SupabaseClient, userId: string): Promise<Set<string>> {
  const { data, error } = await admin.from("work_contacts").select("email, confirmed_at").eq("user_id", userId);
  if (error) {
    const code = (error as { code?: string }).code ?? "db";
    throw Object.assign(new Error(`work_contacts read failed: ${code}`), { code });
  }
  const out = new Set<string>();
  for (const c of (data ?? []) as Array<{ email?: unknown; confirmed_at?: unknown }>) {
    if (!c.confirmed_at || typeof c.email !== "string") continue;
    const e = norm(c.email);
    if (e) out.add(e);
  }
  return out;
}

/** readTrustedForwarders, failing closed: an empty set on any error, logging the code only. */
export async function loadTrustedForwarders(admin: SupabaseClient, userId: string): Promise<Set<string>> {
  try {
    return await readTrustedForwarders(admin, userId);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    console.warn("[lead-sources] work_contacts load failed:", typeof code === "string" ? code : err instanceof Error ? err.name : "unknown");
    return new Set();
  }
}
