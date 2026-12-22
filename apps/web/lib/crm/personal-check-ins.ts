/**
 * Today's family and friends to check in with (core
 * lib/personal-check-ins.ts), read from the CRM. Used by the Next up payload
 * (phone, Flight Crew, the connector) and by web Flight Control, so all of
 * them name the same people. Reads only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import {
  CHECK_IN_EVERY_DAYS,
  checkInReason,
  personalCheckIns,
  type CheckIn,
  type CheckInPerson,
} from "@agent-runway/core/lib/personal-check-ins";
import { CIRCLE_LABELS } from "@agent-runway/core/lib/people-groups";
import { dismissalRowsFrom } from "@agent-runway/core/lib/suggestion-dismissals";
import { pickTextPhone } from "@/lib/ai/draft-text";
import { loadCouples } from "@/lib/crm/couples";
import { fetchAllIn, fetchAllRows } from "@/lib/supabase/fetch-all";

export interface CheckInCard extends CheckIn {
  /** "Family" or "Friend". */
  label:   string;
  why_now: string;
}

/**
 * `exclude`: people already on today's handful. A read that fails lists
 * nobody: without the holds, someone the agent asked not to see could show.
 */
export async function loadPersonalCheckIns(
  userId:   string,
  supabase: SupabaseClient,
  opts:     { now: Date; exclude?: ReadonlySet<string> },
): Promise<CheckInCard[]> {
  const people = await fetchAllRows<CheckInPerson & Parameters<typeof pickTextPhone>[0] & { sms_opt_out_at: string | null }>((from, to) => supabase
    .from("clients")
    .select("id, name, personal_circle, last_contact_at, archived_at, phone, phone_type, secondary_phone, secondary_phone_type, sms_opt_out_at")
    .eq("user_id", userId)
    .in("personal_circle", ["family", "friend"])
    .is("archived_at", null)
    .order("id")
    .range(from, to));
  if (people.error) {
    console.error("[check-ins] family and friends not read:", people.error.message);
    return [];
  }
  const ids = (people.data ?? []).map((p) => p.id);
  if (ids.length === 0) return [];

  const since = new Date(opts.now.getTime() - (CHECK_IN_EVERY_DAYS + 1) * 86_400_000).toISOString();
  const [couples, dismissals, sent] = await Promise.all([
    loadCouples(supabase, userId),
    fetchAllIn<string, unknown>(ids, (chunk, from, to) => supabase
      .from("flight_control_dismissals")
      .select("id, client_id, opportunity_type, trigger_date, kind, until, dismissed_at")
      .eq("user_id", userId)
      .in("client_id", chunk)
      .order("id")
      .range(from, to)),
    fetchAllIn<string, { client_id: string; sent_at: string | null }>(ids, (chunk, from, to) => supabase
      .from("outreach_queue")
      .select("id, client_id, sent_at")
      .eq("user_id", userId)
      .eq("status", "sent")
      .gte("sent_at", since)
      .in("client_id", chunk)
      .order("id")
      .range(from, to)),
  ]);
  if (!couples || dismissals.error || sent.error) {
    console.error("[check-ins] nobody listed:", (dismissals.error ?? sent.error)?.message ?? "couples not read");
    return [];
  }

  const lastSentAt = new Map<string, string>();
  for (const s of sent.data) {
    if (!s.sent_at) continue;
    const prev = lastSentAt.get(s.client_id);
    if (!prev || Date.parse(s.sent_at) > Date.parse(prev)) lastSentAt.set(s.client_id, s.sent_at);
  }
  const today = atlanticISODate(opts.now);
  return personalCheckIns((people.data ?? []).map((p) => ({ ...p, can_text: !p.sms_opt_out_at && !!pickTextPhone(p) })), {
    now: opts.now, couples, dismissals: dismissalRowsFrom(dismissals.data), lastSentAt, exclude: opts.exclude,
  }).map((c) => ({ ...c, label: CIRCLE_LABELS[c.circle], why_now: checkInReason(c, today) }));
}

/**
 * Skips today's unsent check-in texts for anyone no longer on one of today's
 * lists (talked to, skipped, stopped): left "ready" they would sit in
 * Messages after the call was made. One the agent edited stays. An earlier
 * day's are cleared with the handful's (next-up-handful.ts).
 */
export async function clearHandledCheckInTexts(
  supabase: SupabaseClient,
  userId:   string,
  day:      string,
  listed:   ReadonlySet<string>,
): Promise<void> {
  const { data, error } = await supabase
    .from("outreach_queue")
    .select("id, client_id")
    .eq("user_id", userId)
    .eq("channel", "sms")
    .eq("status", "ready")
    .eq("trigger_date", day)
    .is("final_body", null)
    .eq("context->>source", "next_up")
    .not("context->>circle", "is", null);
  if (error) {
    console.error("[check-ins] waiting texts not read:", error.message);
    return;
  }
  const ids = ((data ?? []) as { id: string; client_id: string }[]).filter((r) => !listed.has(r.client_id)).map((r) => r.id);
  if (ids.length === 0) return;
  const { error: skipError } = await supabase
    .from("outreach_queue")
    .update({ status: "skipped" })
    .eq("user_id", userId)
    .in("id", ids)
    .eq("status", "ready");
  if (skipError) console.error("[check-ins] handled people's texts not skipped:", skipError.message);
}
