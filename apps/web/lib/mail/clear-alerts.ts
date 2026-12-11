/**
 * Removes and clears phone alerts (assistant_alerts) for settled sources: a
 * sent alert is deleted from Outlook (a 404 is fine, deleteAlert allows it)
 * then marked cleared; a pending one is cleared without Outlook. A missing
 * token or an Outlook failure leaves that alert as it is, logged by id, and
 * never throws. Admin client, always scoped by the user id. Logs carry ids only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const LOG = "[clear-alerts]";

export async function clearAlerts(
  admin: SupabaseClient,
  userId: string,
  kind: "reply" | "unanswered" | "flag" | "receipt_question",
  sourceIds: string[],
  tokenFor: () => Promise<string | null>,
  deleteAlert: (token: string, eventId: string) => Promise<void>,
): Promise<void> {
  if (sourceIds.length === 0) return;
  let alerts: Array<{ id: string; event_id: string | null; status: string }> = [];
  try {
    const { data, error } = await admin
      .from("assistant_alerts")
      .select("id, event_id, status")
      .eq("user_id", userId)
      .eq("kind", kind)
      .in("source_id", sourceIds)
      .in("status", ["pending", "sent"]);
    if (error) throw new Error(error.code ?? "refused");
    alerts = (data ?? []) as typeof alerts;
  } catch (err) {
    console.warn(LOG, "alerts not read for", userId, statusOf(err));
    return;
  }
  for (const a of alerts) {
    try {
      if (a.status === "sent" && a.event_id) {
        const token = await tokenFor();
        if (!token) {
          console.warn(LOG, "alert left without an Outlook token", a.id);
          continue;
        }
        await deleteAlert(token, a.event_id);
      }
      const { error } = await admin
        .from("assistant_alerts")
        .update({ status: "cleared" })
        .eq("id", a.id)
        .eq("user_id", userId)
        .eq("status", a.status);
      if (error) throw new Error(error.code ?? "refused");
    } catch (err) {
      console.warn(LOG, "alert clear failed", a.id, statusOf(err));
    }
  }
}

/** A status code or error name only: Outlook's error text can echo event content. */
function statusOf(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number") return String(status);
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return err instanceof Error ? err.name : "unknown";
}
