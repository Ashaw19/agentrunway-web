/**
 * Day-before alerts for open conditions. One Outlook calendar alert per
 * condition, at 09:00 Atlantic the day before its deadline, which pops up on
 * the phone. Sent only for an open condition with a deadline that has not
 * been alerted; alert_sent_at is stamped only after Outlook accepted the
 * alert, so a failure is retried on the next run. A user with no Outlook
 * connection is skipped silently. Nothing is ever emailed.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { CONDITION_KIND_LABELS, deadlineLabel } from "@agent-runway/core/lib/deal-documents/conditions";
import { addDaysISO, atlanticISODate, atlanticWallClock } from "@agent-runway/core/lib/local-date";
import type { DealCondition } from "@agent-runway/core/types/database";
import type { createAlert } from "@/lib/microsoft/alert-calendar";

/** 09:00 Atlantic on the day before the deadline, daylight saving aware. */
export function alertDueAt(deadline: string): Date {
  const [y, m, d] = addDaysISO(deadline, -1).split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d, 9, 0, 0);
  // How far Atlantic is behind UTC at an instant: 3 or 4 hours.
  const behind = (t: number) => t - atlanticWallClock(new Date(t)).getTime();
  const guess = wall + behind(wall);
  return new Date(wall + behind(guess));
}

export function conditionAlertDue(
  c: Pick<DealCondition, "status" | "deadline" | "alert_sent_at">,
  now: Date,
): boolean {
  if (c.status !== "open" || !c.deadline || c.alert_sent_at) return false;
  if (c.deadline < atlanticISODate(now)) return false;
  return now.getTime() >= alertDueAt(c.deadline).getTime();
}

export interface ConditionAlertDeps {
  admin: SupabaseClient;
  now: () => Date;
  tokenForUser: (userId: string) => Promise<string | null>;
  createAlert: typeof createAlert;
}

interface DealInfo {
  name: string;
  url: string;
}

async function dealInfo(admin: SupabaseClient, userId: string, dealFileId: string): Promise<DealInfo> {
  const fallback: DealInfo = { name: "your deal", url: "https://agentrunway.ca/transactions" };
  const { data: file } = await admin
    .from("deal_files")
    .select("transaction_id, pipeline_deal_id")
    .eq("id", dealFileId)
    .eq("user_id", userId)
    .maybeSingle();
  const f = file as { transaction_id: string | null; pipeline_deal_id: string | null } | null;
  if (f?.transaction_id) {
    const { data } = await admin.from("transactions").select("address").eq("id", f.transaction_id).eq("user_id", userId).maybeSingle();
    const address = (data as { address: string | null } | null)?.address?.trim();
    return { name: address || fallback.name, url: fallback.url };
  }
  if (f?.pipeline_deal_id) {
    const { data } = await admin.from("pipeline_deals").select("address").eq("id", f.pipeline_deal_id).eq("user_id", userId).maybeSingle();
    const address = (data as { address: string | null } | null)?.address?.trim();
    return { name: address || fallback.name, url: "https://agentrunway.ca/pipeline" };
  }
  return fallback;
}

export async function sendConditionAlerts(
  deps: ConditionAlertDeps,
  opts: { deadlineMs: number },
): Promise<{ sent: number; errors: number }> {
  const out = { sent: 0, errors: 0 };
  const now = deps.now();
  const today = atlanticISODate(now);

  const { data, error } = await deps.admin
    .from("deal_conditions")
    .select("*")
    .eq("status", "open")
    .is("alert_sent_at", null)
    .not("deadline", "is", null)
    .gte("deadline", today)
    .lte("deadline", addDaysISO(today, 1))
    .order("deadline", { ascending: true })
    .limit(100);
  if (error) {
    console.warn("[condition-alerts] lookup failed:", error.code ?? "", error.message);
    out.errors++;
    return out;
  }

  const tokens = new Map<string, string | null>();
  const deals = new Map<string, DealInfo>();

  for (const c of (data ?? []) as DealCondition[]) {
    if (deps.now().getTime() > opts.deadlineMs) break;
    if (!conditionAlertDue(c, now)) continue;
    try {
      if (!tokens.has(c.user_id)) tokens.set(c.user_id, await deps.tokenForUser(c.user_id));
      const token = tokens.get(c.user_id);
      if (!token) continue;

      const key = `${c.user_id}:${c.deal_file_id}`;
      let info = deals.get(key);
      if (!info) {
        info = await dealInfo(deps.admin, c.user_id, c.deal_file_id);
        deals.set(key, info);
      }
      const label = c.label.trim() || CONDITION_KIND_LABELS[c.kind];
      await deps.createAlert(token, {
        at: alertDueAt(c.deadline as string),
        title: `${label} condition due tomorrow`,
        what: `${label} on ${info.name} is due ${deadlineLabel(c.deadline).replace(/^Due /, "")}. No Fulfillment or Waiver is on file yet.`,
        arUrl: info.url,
      });
      const { error: stampError } = await deps.admin
        .from("deal_conditions")
        .update({ alert_sent_at: deps.now().toISOString() })
        .eq("id", c.id)
        .eq("user_id", c.user_id)
        .is("alert_sent_at", null);
      if (stampError) {
        console.warn("[condition-alerts] stamping failed:", stampError.code ?? "", stampError.message);
        out.errors++;
      }
      out.sent++;
    } catch (err) {
      console.warn("[condition-alerts] alert failed:", err instanceof Error ? err.message : "unknown");
      out.errors++;
    }
  }
  return out;
}
