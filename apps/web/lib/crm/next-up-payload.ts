/**
 * The phone dashboard's "Next up" payload (GET /api/next-up). Flight Crew
 * and the MCP server read the same one, so every surface shows the same day.
 *
 *   version   NEXT_UP_PAYLOAD_VERSION: the phone ignores any other shape
 *   handful   today's handful (lib/crm/next-up-handful.ts: Flight Control's
 *             picks, pinned per client), each with whether it can be texted
 *   check_ins family and friends due their quarterly check-in, at most 2, on
 *             their own list (lib/crm/personal-check-ins.ts)
 *   snoozed   handful clients on Later, with their number
 *   urgent    the always-on-top counts: new leads, overdue tasks, deal
 *             deadlines (core lib/next-up/rules)
 *   new_leads whether each new lead can be texted (R31), newest first, at
 *             most STACK_LIMIT: no more lead cards fit on the phone's stack.
 *             A lead not listed is call only on the phone
 *
 * A card's text status is checked under CASL when the payload is built: core
 * consentStatus on the text channel (lib/crm/consent-gate.ts, the gate every
 * drafter runs), and for a consent-lapsing card the consent request's own
 * window and sign-off, as draftTextForClient checks them. A lapsed past
 * client, an SMS opt-out or a consent record that can't be read is
 * call_only: no Text button. Checked before a waiting draft is offered, so a
 * text drafted before an opt-out is never "ready". A new lead is checked the
 * same way, for a check-in text.
 *
 * This builder never drafts and never sends; the route drafts the
 * draftable cards after it responds. Its only writes are the handful's own
 * (persist), none with persist false.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { activePipelineDeals } from "@agent-runway/core/types/database";
import { addDaysISO, atlanticISODate } from "@agent-runway/core/lib/local-date";
import {
  DEAL_DEADLINE_DAYS,
  HANDFUL_TARGET,
  NEW_LEAD_HOURS,
  conditionDeadlineDays,
  dealDeadlineDays,
  isNewLead,
  textPurposeFor,
} from "@agent-runway/core/lib/next-up/rules";
import { STACK_LIMIT } from "@agent-runway/core/lib/next-up/build";
import {
  NEXT_UP_PAYLOAD_VERSION,
  type HandfulItem,
  type HandfulTextStatus,
  type NextUpPayload,
} from "@agent-runway/core/lib/next-up/types";
import { loadNextUpHandful } from "@/lib/crm/next-up-handful";
import { clearHandledCheckInTexts, loadPersonalCheckIns } from "@/lib/crm/personal-check-ins";
import { CHECK_IN_TYPE } from "@agent-runway/core/lib/personal-check-ins";
import {
  consentBlockReason,
  consentRequestTextSignOff,
  consentRequestWindow,
  readClientConsent,
  type ConsentSender,
} from "@/lib/crm/consent-gate";
import { TEXT_OPPORTUNITY_TYPE, pickTextPhone } from "@/lib/ai/draft-text";
import { fetchAllIn, fetchAllRows } from "@/lib/supabase/fetch-all";

interface PhoneRow {
  id:                   string;
  name:                 string | null;
  phone:                string | null;
  phone_type:           string | null;
  secondary_phone:      string | null;
  secondary_phone_type: string | null;
}

interface QueuedText {
  id:         string;
  client_id:  string;
  status:     string;
  ai_body:    string | null;
  final_body: string | null;
}

type TextSender = ConsentSender & { textFooter: boolean };

/** Who a text status is for: a handful pick (its purpose by its reason) or a new lead (a check-in). */
interface TextTarget {
  client_id:   string;
  client_name: string | null;
  purpose:     "check_in" | "consent_request";
}

/** The number to call: the texting number (mobile first), else any number on file. */
function callNumber(row: PhoneRow | undefined): string | null {
  if (!row) return null;
  return pickTextPhone(row) ?? (row.phone?.trim() || null) ?? (row.secondary_phone?.trim() || null);
}

/**
 * Whether a card can offer Text, first match wins:
 *   consent can't be read, or refuses a text today        call_only
 *   a consent request outside its window or unsignable    call_only
 *   no number with at least 10 digits                     no_phone
 *   today's texts couldn't be read                        call_only
 *   already texted today                                  call_only
 *   today's text drafted and waiting                      ready
 *   otherwise                                             draftable
 */
async function textStatusFor(
  supabase: SupabaseClient,
  userId:   string,
  target:   TextTarget,
  row:      PhoneRow | undefined,
  queued:   QueuedText | undefined | "unread",
  today:    string,
  sender:   () => Promise<TextSender>,
): Promise<HandfulTextStatus> {
  const name = target.client_name?.trim() || row?.name?.trim() || "This client";

  const consent = await readClientConsent(supabase, userId, target.client_id);
  if (!consent.ok) return { status: "call_only", reason: consent.reason };
  const blocked = consentBlockReason(consent.inputs, "sms", null, name, today);
  if (blocked) return { status: "call_only", reason: blocked };

  if (target.purpose === "consent_request") {
    const window = consentRequestWindow(consent.inputs, "sms", name, today);
    if (!window.ok) return { status: "call_only", reason: window.reason };
    const signOff = consentRequestTextSignOff(await sender());
    if (!signOff.ok) return { status: "call_only", reason: signOff.reason };
  }

  if (!row || !pickTextPhone(row)) return { status: "no_phone" };

  // Unread, a text already sent today can't be ruled out.
  if (queued === "unread") return { status: "call_only", reason: "Couldn't check today's texts." };
  if (queued?.status === "sent") return { status: "call_only", reason: `You already texted ${name} today.` };
  const body = queued?.status === "ready" ? (queued.final_body ?? queued.ai_body ?? "") : "";
  if (queued && body.trim()) return { status: "ready", queue_id: queued.id, body };
  return { status: "draftable" };
}

/**
 * The always-on-top counts, by the core rules the phone's builder uses, and
 * the new leads (newest first, as the phone stacks them). A count that can't
 * be read is 0 (logged): the handful is still served. Unread leads are none,
 * so no lead offers Text.
 */
async function urgentCounts(
  supabase: SupabaseClient,
  userId:   string,
  now:      Date,
  today:    string,
): Promise<{ urgent: NextUpPayload["urgent"]; newLeadIds: string[] }> {
  const leadsSince = new Date(now.getTime() - NEW_LEAD_HOURS * 3_600_000);
  const windowEnd = addDaysISO(today, DEAL_DEADLINE_DAYS);

  const [leadsRes, tasksRes, dealsRes, conditionsRes] = await Promise.all([
    fetchAllRows<{ id: string; status: string; last_contact_at: string | null; created_at: string; archived_at: string | null }>(
      (from, to) => supabase
        .from("clients")
        .select("id, status, last_contact_at, created_at, archived_at")
        .eq("user_id", userId)
        .eq("status", "boarding")
        .is("last_contact_at", null)
        .is("archived_at", null)
        .gte("created_at", leadsSince.toISOString())
        .order("id")
        .range(from, to),
    ),
    supabase
      .from("contact_tasks")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .is("completed_at", null)
      .lt("due_date", today),
    supabase
      .from("pipeline_deals")
      .select("id, stage, expected_close_date")
      .eq("user_id", userId)
      .gte("expected_close_date", today)
      .lte("expected_close_date", windowEnd),
    fetchAllRows<{ id: string; condition_date: string | null; condition_status: string | null }>(
      (from, to) => supabase
        .from("client_records")
        .select("id, condition_date, condition_status")
        .eq("user_id", userId)
        .gte("condition_date", today)
        .lte("condition_date", windowEnd)
        .order("id")
        .range(from, to),
    ),
  ]);

  const failed = (what: string, error: { message: string } | null) => {
    if (error) console.error(`[next-up] ${what} not counted: ${error.message}`);
    return !!error;
  };

  const leads = failed("new leads", leadsRes.error)
    ? []
    : leadsRes.data
        .filter((c) => isNewLead(c, now))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const overdueTasks = failed("overdue tasks", tasksRes.error) ? 0 : (tasksRes.count ?? 0);
  const deals = failed("deal deadlines", dealsRes.error)
    ? 0
    : activePipelineDeals((dealsRes.data ?? []) as { stage: string; expected_close_date: string | null }[])
        .filter((d) => dealDeadlineDays(d, today) !== null).length;
  const conditions = failed("condition deadlines", conditionsRes.error)
    ? 0
    : conditionsRes.data.filter((r) => conditionDeadlineDays(r, today) !== null).length;

  return {
    urgent:     { new_leads: leads.length, overdue_tasks: overdueTasks, deal_deadlines: deals + conditions },
    newLeadIds: leads.map((c) => c.id),
  };
}

/**
 * Today's Next up for the user. `persist` false reads only (Flight Crew,
 * MCP): the handful isn't synced. Nothing here drafts or sends.
 */
export async function buildNextUpPayload(
  userId:   string,
  supabase: SupabaseClient,
  opts:     { persist: boolean; now: Date },
): Promise<NextUpPayload> {
  const { now } = opts;
  const today = atlanticISODate(now);

  const [handful, { urgent, newLeadIds }] = await Promise.all([
    loadNextUpHandful(userId, supabase, { persist: opts.persist, now }),
    urgentCounts(supabase, userId, now, today),
  ]);
  const day = handful.day;
  const picks = handful.opportunities.slice(0, HANDFUL_TARGET);
  const pickIds = picks.map((p) => p.client_id);
  const leadIds = newLeadIds.slice(0, STACK_LIMIT);
  // One person, one card: whoever is on the handful (or on Later there) or a
  // new lead isn't a check-in as well. A failure here never takes the day away.
  const checkIns = await loadPersonalCheckIns(userId, supabase, {
    now, exclude: new Set([...pickIds, ...newLeadIds, ...handful.snoozed.map((s) => s.client_id)]),
  }).catch((err: unknown) => {
    console.error("[next-up] check-ins not read:", err instanceof Error ? err.message : err);
    return [];
  });
  if (opts.persist) {
    await clearHandledCheckInTexts(supabase, userId, day, new Set([
      ...pickIds, ...newLeadIds, ...checkIns.map((c) => c.client_id), ...handful.snoozed.map((s) => s.client_id),
    ])).catch((err: unknown) => console.error("[next-up] check-in texts not cleared:", err instanceof Error ? err.message : err));
  }
  const textIds = [...new Set([...pickIds, ...checkIns.map((c) => c.client_id), ...leadIds])];
  const clientIds = [...new Set([...textIds, ...handful.snoozed.map((s) => s.client_id)])];

  // One read each: the clients' numbers (no request with no ids), and
  // today's texts for the handful and the new leads (at most one a client a
  // day).
  const [phonesRes, queuedRes] = await Promise.all([
    fetchAllIn<string, PhoneRow>(
      clientIds,
      (chunk, from, to) => supabase
        .from("clients")
        .select("id, name, phone, phone_type, secondary_phone, secondary_phone_type")
        .eq("user_id", userId)
        .in("id", chunk)
        .order("id")
        .range(from, to),
    ),
    textIds.length === 0
      ? Promise.resolve({ data: [] as QueuedText[], error: null })
      : supabase
          .from("outreach_queue")
          .select("id, client_id, status, ai_body, final_body")
          .eq("user_id", userId)
          .eq("channel", "sms")
          .eq("opportunity_type", TEXT_OPPORTUNITY_TYPE)
          .eq("trigger_date", day)
          .in("client_id", textIds),
  ]);
  if (phonesRes.error) console.error(`[next-up] phone numbers not read: ${phonesRes.error.message}`);
  // Unread, the textable cards are call_only (textStatusFor).
  if (queuedRes.error) console.error(`[next-up] today's texts not read: ${queuedRes.error.message}`);

  const rows = new Map(phonesRes.data.map((r) => [r.id, r]));
  const queued = new Map(((queuedRes.data ?? []) as QueuedText[]).map((q) => [q.client_id, q]));

  // The consent request's sign-off reads the agent's settings, once, and
  // only when a card needs it. As in draftTextForClient: a missing row keeps
  // the footer on; a missing name or address refuses the ask.
  let senderRead: Promise<TextSender> | null = null;
  const sender = () => (senderRead ??= (async () => {
    const { data } = await supabase
      .from("user_settings")
      .select("display_name, brokerage_name, text_footer, email_signature, mailing_address, phone")
      .eq("user_id", userId)
      .maybeSingle();
    const s = data as {
      display_name?: string | null; brokerage_name?: string | null; text_footer?: boolean | null;
      email_signature?: string | null; mailing_address?: string | null; phone?: string | null;
    } | null;
    return {
      displayName:    s?.display_name?.trim() || "",
      brokerage:      s?.brokerage_name?.trim() || "",
      phone:          s?.phone,
      mailingAddress: s?.mailing_address,
      emailSignature: s?.email_signature,
      textFooter:     s?.text_footer !== false,
    };
  })());

  const statusOf = (target: TextTarget) => textStatusFor(
    supabase, userId, target, rows.get(target.client_id),
    queuedRes.error ? "unread" : queued.get(target.client_id),
    day, sender,
  );
  const [statuses, checkInStatuses, leadStatuses] = await Promise.all([
    Promise.all(picks.map((p) => statusOf({
      client_id: p.client_id, client_name: p.client_name, purpose: textPurposeFor(p.opportunity_type),
    }))),
    Promise.all(checkIns.map((c) => statusOf({ client_id: c.client_id, client_name: c.person_name, purpose: "check_in" }))),
    // A new lead's first text is a check-in (the phone's Text drafts it so).
    Promise.all(leadIds.map((id) => statusOf({ client_id: id, client_name: null, purpose: "check_in" }))),
  ]);

  const items: HandfulItem[] = picks.map((p, i) => ({
    client_id:        p.client_id,
    client_name:      p.client_name,
    opportunity_type: p.opportunity_type,
    trigger_date:     p.trigger_date.slice(0, 10),
    label:            p.label,
    why_now:          p.why_now,
    contact_channel:  p.contact_channel,
    phone:            callNumber(rows.get(p.client_id)),
    text:             statuses[i],
  }));

  return {
    version:      NEXT_UP_PAYLOAD_VERSION,
    day,
    // Everyone on today's list, handled or not: a day with two people reads
    // "1 of 2 done today", never "1 of 5".
    target:       Math.min(HANDFUL_TARGET, handful.doneToday + items.length + handful.snoozed.length),
    done_today:   handful.doneToday,
    generated_at: now.toISOString(),
    handful:      items,
    check_ins:    checkIns.map((c, i) => ({
      client_id:        c.client_id,
      client_name:      c.client_name,
      opportunity_type: CHECK_IN_TYPE,
      trigger_date:     c.trigger_date,
      label:            c.label,
      why_now:          c.why_now,
      contact_channel:  "call" as const,
      phone:            callNumber(rows.get(c.client_id)),
      text:             checkInStatuses[i],
    })),
    snoozed:      handful.snoozed.map((s) => ({ ...s, phone: callNumber(rows.get(s.client_id)) })),
    urgent,
    new_leads:    leadIds.map((client_id, i) => ({ client_id, text: leadStatuses[i] })),
  };
}
