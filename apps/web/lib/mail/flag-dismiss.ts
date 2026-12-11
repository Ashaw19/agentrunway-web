/**
 * Dismiss one assistant flag and remove its phone alert. Shared by the
 * server action (web review page) and POST /api/assistant/flags/dismiss
 * (morning list, web and phone). Admin client scoped by the user's id, so
 * another user's flag is never touched. Returns false when no such flag.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { deleteAlert } from "@/lib/microsoft/alert-calendar";
import { clearAlerts } from "./clear-alerts";
import { outlookTokenForUser } from "./outlook-token";

export async function dismissFlagForUser(admin: SupabaseClient, userId: string, flagId: string): Promise<boolean> {
  const { data, error } = await admin
    .from("assistant_flags")
    .update({ status: "dismissed" })
    .eq("id", flagId)
    .eq("user_id", userId)
    .select("id");
  if (error) throw new Error(`assistant_flags update failed: ${error.code ?? "refused"}`);
  if (!data || data.length === 0) return false;
  await clearAlerts(admin, userId, "flag", [flagId], outlookTokenForUser(admin, userId), deleteAlert);
  return true;
}
