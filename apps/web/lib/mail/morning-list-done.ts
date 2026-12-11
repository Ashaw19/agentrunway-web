/**
 * "Done" on the morning list: user_settings.assistant_list_done_at becomes
 * now (see morning-list.ts for what that hides). Shared by
 * POST /api/assistant/morning-list/done and the markMorningListDone tool.
 * Throws when the save is refused.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export async function markMorningListDone(admin: SupabaseClient, userId: string, now: Date = new Date()): Promise<string> {
  const doneAt = now.toISOString();
  const { data, error } = await admin
    .from("user_settings")
    .update({ assistant_list_done_at: doneAt })
    .eq("user_id", userId)
    .select("user_id");
  if (error) throw new Error(`user_settings update failed: ${error.code ?? "refused"}`);
  if (!data || data.length === 0) {
    const { error: insertError } = await admin
      .from("user_settings")
      .upsert({ user_id: userId, assistant_list_done_at: doneAt }, { onConflict: "user_id" });
    if (insertError) throw new Error(`user_settings insert failed: ${insertError.code ?? "refused"}`);
  }
  return doneAt;
}
