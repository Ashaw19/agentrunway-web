/**
 * Andrew's answer on the morning list to "Let <person> update closing dates?"
 * for someone the email assistant saved. Yes sets work_contacts.confirmed_at
 * (their emailed closing-date changes are then applied); No sets
 * trust_declined_at (they stay notes). Only a person not yet answered is
 * changed, so a second press, or the other device, never flips an answer.
 * Admin client scoped by the user's id. The People page can change the answer
 * later (saveWorkContact).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type ContactTrustResult = "answered" | "already" | "gone";

export async function answerContactTrust(
  admin: SupabaseClient,
  userId: string,
  contactId: string,
  trust: boolean,
  now: Date = new Date(),
): Promise<ContactTrustResult> {
  const stamp = now.toISOString();
  const { data, error } = await admin
    .from("work_contacts")
    .update(trust ? { confirmed_at: stamp } : { trust_declined_at: stamp })
    .eq("id", contactId)
    .eq("user_id", userId)
    .is("confirmed_at", null)
    .is("trust_declined_at", null)
    .select("id");
  if (error) throw new Error(`work_contacts trust update failed: ${error.code ?? "refused"}`);
  if (data && data.length > 0) return "answered";
  const { data: row, error: readError } = await admin
    .from("work_contacts")
    .select("id")
    .eq("id", contactId)
    .eq("user_id", userId)
    .maybeSingle();
  if (readError) throw new Error(`work_contacts read failed: ${readError.code ?? "refused"}`);
  return row ? "already" : "gone";
}
