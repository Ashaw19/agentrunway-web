/**
 * Loads the records the morning briefing is written from and builds it
 * (core lib/morning-briefing.ts: no AI, every line is a fact on record).
 * GET /api/briefing calls it on every request, so a finished task or a
 * logged call is gone from the next read.
 *
 * A failed read throws: a briefing built on a missing list could say
 * "Nothing needs you today" when something does. Only the reach-out reasons
 * may fail on their own, and then the briefing says so.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { computeGCI } from "@agent-runway/core/types/database";
import { addDaysISO, atlanticHour, atlanticISODate } from "@agent-runway/core/lib/local-date";
import { DEAL_DEADLINE_DAYS } from "@agent-runway/core/lib/next-up/rules";
import {
  buildMorningBriefing,
  reachOutReason,
  type MorningBriefing,
  type MorningBriefingInput,
  type ReachOutCandidate,
} from "@agent-runway/core/lib/morning-briefing";
import {
  commissionReceivables,
  receivablesSummaryLine,
  PAID_DATE_TRACKING_SINCE,
  type ReceivableDeal,
} from "@agent-runway/core/engines/commission-receivables";
import { getTopOpportunities } from "@/app/api/ai/detect-opportunities/route";
import { fetchAllRows } from "@/lib/supabase/fetch-all";

type Row<K extends keyof MorningBriefingInput> = NonNullable<MorningBriefingInput[K]> extends readonly (infer T)[] ? T : never;
type Read<T> = { data: T[] | null; error: { message: string } | null };

function rows<T>(what: string, res: unknown): T[] {
  const { data, error } = res as Read<T>;
  if (error) throw new Error(`Morning briefing: ${what} couldn't be read: ${error.message}`);
  return data ?? [];
}

/** Flight Control's candidates with a real reason, or null when they couldn't be read. */
async function reachOutCandidates(
  supabase: SupabaseClient,
  userId: string,
  now: Date,
  today: string,
): Promise<ReachOutCandidate[] | null> {
  try {
    return await getTopOpportunities(userId, supabase, {
      now,
      accept: (c) => reachOutReason({ ...c, client_name: "", contact_channel: "call" }, today) !== null,
    });
  } catch (err) {
    console.error("[briefing] reach-out reasons not read:", err);
    return null;
  }
}

export async function loadMorningBriefing(
  supabase: SupabaseClient,
  userId: string,
  now: Date = new Date(),
): Promise<MorningBriefing> {
  const today = atlanticISODate(now);
  const windowEnd = addDaysISO(today, DEAL_DEADLINE_DAYS);

  const [settings, clients, tasks, potential, pending, conditions, showings, appointments, closed, reachOut] = await Promise.all([
    supabase.from("user_settings").select("display_name").eq("user_id", userId).maybeSingle(),
    fetchAllRows((from, to) =>
      supabase.from("clients").select("id, name, status, last_contact_at, archived_at, imported_at")
        .eq("user_id", userId).is("archived_at", null).order("id").range(from, to)),
    fetchAllRows((from, to) =>
      supabase.from("contact_tasks").select("id, title, due_date, completed_at, client_id")
        .eq("user_id", userId).is("completed_at", null).lte("due_date", today).order("id").range(from, to)),
    supabase.from("pipeline_deals").select("address, client_name, stage, expected_close_date")
      .eq("user_id", userId).eq("stage", "firm").gte("expected_close_date", today).lte("expected_close_date", windowEnd),
    supabase.from("transactions").select("address, date")
      .eq("user_id", userId).eq("status", "pending").gte("date", today).lte("date", windowEnd),
    supabase.from("client_records").select("address, condition_date, condition_status")
      .eq("user_id", userId).gte("condition_date", today).lte("condition_date", windowEnd),
    supabase.from("property_showings").select("client_id, property_address, showing_date")
      .eq("user_id", userId).eq("showing_date", today),
    supabase.from("listing_appointments").select("property_address, appointment_date, status, go_live_date")
      .eq("user_id", userId).eq("status", "scheduled").lte("appointment_date", today),
    fetchAllRows((from, to) =>
      supabase.from("transactions")
        .select("id, address, client_name, date, status, commission_paid_date, sale_price, commission_pct, team_split_pct, gci_override")
        .eq("user_id", userId).eq("status", "closed").gte("date", PAID_DATE_TRACKING_SINCE).order("id").range(from, to)),
    reachOutCandidates(supabase, userId, now, today),
  ]);
  if (settings.error) throw new Error(`Morning briefing: settings couldn't be read: ${settings.error.message}`);

  const receivables = commissionReceivables({
    deals: rows<Parameters<typeof computeGCI>[0] & Omit<ReceivableDeal, "gci">>("closed deals", closed)
      .map((t) => ({ ...t, gci: computeGCI(t) })),
    today,
    trackingSince: PAID_DATE_TRACKING_SINCE,
  });

  return buildMorningBriefing({
    today,
    hour: atlanticHour(now),
    displayName: (settings.data?.display_name as string | null | undefined) ?? null,
    clients: rows<Row<"clients">>("clients", clients),
    tasks: rows<Row<"tasks">>("Checklist items", tasks),
    potentialDeals: rows<Row<"potentialDeals">>("potential deals", potential),
    pendingDeals: rows<Row<"pendingDeals">>("pending deals", pending),
    conditions: rows<Row<"conditions">>("condition dates", conditions),
    showings: rows<Row<"showings">>("showings", showings),
    appointments: rows<Row<"appointments">>("listing appointments", appointments),
    reachOut,
    receivablesLine: receivablesSummaryLine(receivables),
  });
}
