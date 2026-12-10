/**
 * Day-before alerts for open conditions. One Outlook calendar alert per
 * condition, due from 09:00 Atlantic the day before its deadline, which pops
 * up on the phone. The alert's time is never in the past: a run after 09:00
 * (or a deadline read the evening before) sets it 5 minutes from now, and on
 * the deadline day itself the title says "due today".
 *
 * Sent only for an open condition with a deadline that has not been alerted,
 * and only while the Agreement of Purchase and Sale (or amendment) it came
 * from is still an APS or amendment on the same deal file, so a document
 * moved or retyped never alerts on the wrong deal. alert_sent_at is stamped
 * first (only one run can stamp it), then the alert is created; if Outlook
 * refuses, the stamp is cleared so the next run tries again. A user with no
 * Outlook connection is skipped silently. Nothing is ever emailed.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { CONDITION_KIND_LABELS, deadlineLabel } from "@agent-runway/core/lib/deal-documents/conditions";
import { addDaysISO, atlanticISODate, atlanticWallClock } from "@agent-runway/core/lib/local-date";
import type { DealCondition } from "@agent-runway/core/types/database";
import type { createAlert } from "@/lib/microsoft/alert-calendar";

/** The earliest alert time: 5 minutes from now, so the phone still pops it. */
const MIN_LEAD_MS = 5 * 60 * 1000;
/** Document types a condition comes from. */
const SOURCE_TYPES = ["aps", "amendment"];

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

/** When the alert pops: its due time, or 5 minutes from now when that has passed. */
export function alertTime(deadline: string, now: Date): Date {
  return new Date(Math.max(alertDueAt(deadline).getTime(), now.getTime() + MIN_LEAD_MS));
}

/** "Home inspection condition due today" on the deadline day, else "... due tomorrow". */
export function alertTitle(label: string, deadline: string, now: Date): string {
  return `${label} condition due ${deadline === atlanticISODate(now) ? "today" : "tomorrow"}`;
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

/**
 * True while the condition's source document is still an APS or amendment on
 * the condition's own deal file. A condition with no source is never alerted.
 */
async function sourceStillOnFile(admin: SupabaseClient, c: DealCondition): Promise<boolean> {
  if (!c.source_document_id) return false;
  const { data, error } = await admin
    .from("deal_documents")
    .select("id")
    .eq("id", c.source_document_id)
    .eq("user_id", c.user_id)
    .eq("deal_file_id", c.deal_file_id)
    .in("doc_type", SOURCE_TYPES)
    .maybeSingle();
  if (error) throw new Error(`deal_documents: ${error.message}`);
  return !!data;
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
      if (!(await sourceStillOnFile(deps.admin, c))) continue;

      const key = `${c.user_id}:${c.deal_file_id}`;
      let info = deals.get(key);
      if (!info) {
        info = await dealInfo(deps.admin, c.user_id, c.deal_file_id);
        deals.set(key, info);
      }

      // Stamp first: only the run that stamps it sends the alert.
      const { data: stamped, error: stampError } = await deps.admin
        .from("deal_conditions")
        .update({ alert_sent_at: deps.now().toISOString() })
        .eq("id", c.id)
        .eq("user_id", c.user_id)
        .is("alert_sent_at", null)
        .select("id");
      if (stampError) {
        console.warn("[condition-alerts] stamping failed:", stampError.code ?? "", stampError.message);
        out.errors++;
        continue;
      }
      if (!stamped?.length) continue;

      const deadline = c.deadline as string;
      const label = c.label.trim() || CONDITION_KIND_LABELS[c.kind];
      try {
        await deps.createAlert(token, {
          at: alertTime(deadline, deps.now()),
          title: alertTitle(label, deadline, deps.now()),
          what: `${label} on ${info.name} is due ${deadlineLabel(deadline).replace(/^Due /, "")}. No Fulfillment or Waiver is on file yet.`,
          arUrl: info.url,
        });
      } catch (err) {
        // Not sent: clear the stamp so the next run tries again.
        const { error: clearError } = await deps.admin
          .from("deal_conditions")
          .update({ alert_sent_at: null })
          .eq("id", c.id)
          .eq("user_id", c.user_id);
        if (clearError) console.warn("[condition-alerts] clearing the stamp failed:", clearError.code ?? "", clearError.message);
        throw err;
      }
      out.sent++;
    } catch (err) {
      console.warn("[condition-alerts] alert failed:", err instanceof Error ? err.message : "unknown");
      out.errors++;
    }
  }
  return out;
}
