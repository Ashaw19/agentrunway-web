/**
 * The morning briefing, written from records only. No AI writes any of it.
 *
 * Until 2026-12-22 an AI model got five names with an activity score, a count
 * of potential deals and an order to write three to five priorities. It told
 * Andrew to "re-engage" a neighbour and a friend (one logged meeting each)
 * and to close first-stage buyers in nine days. His rule: "I want it to find
 * reasons to reach out to people and give me the reasons. Not just come up
 * with a person in the database and a fake reason to reach out."
 *
 * So:
 *   - Every line states a fact on record. A date, a task he wrote, an
 *     appointment, a lead nobody has contacted.
 *   - A person is listed to reach out to only for a REACH_OUT_REASONS event,
 *     and the line says what it is. Time passing alone is not a reason,
 *     except for a client he marks as active.
 *   - There is no minimum. Nothing on record means "Nothing needs you today."
 *   - A potential deal is mentioned only when it is firm and closes within
 *     DEAL_DEADLINE_DAYS. Nothing here urges a deal along.
 *
 * Pure: no database and no clock. Relative imports only.
 */

import { daysBetweenISO } from "./local-date";
import { closeDateIsExact } from "./close-quarter";
import { isComingSoon, missedGoLive } from "./listing-go-live";
import {
  conditionDeadlineDays,
  dealDeadlineDays,
  isDueToday,
  isOverdueTask,
  isUncontactedLead,
} from "./next-up/rules";

/** What /api/briefing returns. The phone reads these four fields: keep the names. */
export interface MorningBriefing {
  greeting:      string;
  priorities:    string[];
  alerts:        string[];
  /** Always "": kept because installed phones read it. */
  encouragement: string;
}

/** People to reach out to, at most, in one briefing. */
export const REACH_OUT_MAX = 3;
/** Checklist items named one by one; the rest are counted. */
export const TASKS_MAX = 5;
/** New leads named one by one; the rest are counted. */
export const LEADS_MAX = 5;
/** A birthday or home anniversary is a reason from this many days ahead. */
export const DATE_REASON_DAYS = 7;

/** A listing appointment still "scheduled" this many days later needs an update (the CRM briefing's rule). */
export const STALE_APPOINTMENT_DAYS = 3;

/** One of Flight Control's candidates: who, what kind, and the facts behind it. */
export interface ReachOutCandidate {
  client_name:     string;
  opportunity_type: string;
  trigger_date:    string;
  contact_channel: "email" | "call";
  context:         Record<string, unknown>;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const isoDay = (v: unknown): string | null => {
  const s = text(v)?.slice(0, 10);
  return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

/** "Dec 28", or "Jan 4, 2027" outside today's year. */
function shortDate(iso: string, today: string): string {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString("en-CA", {
    month: "short", day: "numeric", timeZone: "UTC",
    ...(iso.slice(0, 4) !== today.slice(0, 4) && { year: "numeric" }),
  });
}

/** "today", "tomorrow" or "on Dec 28". */
function when(iso: string, today: string): string {
  const days = daysBetweenISO(today, iso.slice(0, 10));
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return `on ${shortDate(iso, today)}`;
}

const dayCount = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

function withinDays(iso: string, today: string, max: number): boolean {
  const days = daysBetweenISO(today, iso.slice(0, 10));
  return days >= 0 && days <= max;
}

/** The recent closing behind a just-closed check-in. */
function closedReason(c: ReachOutCandidate, today: string): string | null {
  const closed = isoDay(c.context.close_date);
  if (!closed || closed > today || c.trigger_date.slice(0, 10) > today) return null;
  const address = text(c.context.address);
  return `their deal${address ? ` at ${address}` : ""} closed ${dayCount(daysBetweenISO(closed, today))} ago.`;
}

/**
 * The events that are a reason to reach out, and how each reads. Null when
 * the fact it rests on isn't on record: the person is then left out. A kind
 * not listed here (a sphere check-in, a seasonal note, "no contact in 18
 * months", a topic of interest) never puts anyone in the briefing.
 */
const REACH_OUT_REASONS: Readonly<Record<string, (c: ReachOutCandidate, today: string) => string | null>> = {
  scheduled_date_approaching: (c, today) => {
    const date = isoDay(c.context.scheduled_for);
    if (!date) return null;
    const phrase = text(c.context.scheduled_phrase);
    return `the date they gave you${phrase ? ` ("${phrase}")` : ""} is ${shortDate(date, today)}.`;
  },
  lead_going_quiet: (c) => {
    const days = Number(c.context.days_quiet);
    if (!Number.isFinite(days) || days <= 0) return null;
    return c.context.never_contacted === true
      ? `you have them as an active client, added ${dayCount(days)} ago, with no contact logged.`
      : `you have them as an active client, and your last logged contact was ${dayCount(days)} ago.`;
  },
  consent_lapsing: (c, today) => {
    const lapses = isoDay(c.context.lapses_on);
    if (!lapses) return null;
    return lapses >= today
      ? `your permission to email them ends ${shortDate(lapses, today)}.`
      : `your permission to email them ended ${shortDate(lapses, today)}, so it's a call.`;
  },
  closing_anniversary: (c, today) => {
    const years = Number(c.context.anniversary_year);
    if (!(years > 0) || !withinDays(c.trigger_date, today, DATE_REASON_DAYS)) return null;
    const address = text(c.context.address);
    return `${years} ${years === 1 ? "year" : "years"} since their deal closed${address ? ` at ${address}` : ""}, ${when(c.trigger_date, today)}.`;
  },
  birthday: (c, today) =>
    withinDays(c.trigger_date, today, DATE_REASON_DAYS) ? `their birthday is ${when(c.trigger_date, today)}.` : null,
  post_close_3:   closedReason,
  post_close_14:  closedReason,
  post_close_90:  closedReason,
  review_request: closedReason,
};

/** Why to reach out to this person, in words, or null when there's no real reason. */
export function reachOutReason(c: ReachOutCandidate, today: string): string | null {
  const reason = Object.hasOwn(REACH_OUT_REASONS, c.opportunity_type) ? REACH_OUT_REASONS[c.opportunity_type] : null;
  return reason ? reason(c, today) : null;
}

/**
 * Whether Flight Control may put this person on today's handful (the phone's
 * Next up, Flight Control Scan, Flight Crew and the connector). Andrew,
 * 2026-12-22: "only show people with a real reason". The briefing's own test,
 * plus a condition date on their deal, which the briefing lists on its own
 * line. Time passing is not a reason, so some days the list is short or empty.
 */
export function hasRealReason(
  c: Pick<ReachOutCandidate, "opportunity_type" | "trigger_date" | "context">,
  today: string,
): boolean {
  if (c.opportunity_type === "condition_firming") return isoDay(c.context.condition_date) !== null;
  return reachOutReason({ ...c, client_name: "", contact_channel: "call" }, today) !== null;
}

export interface MorningBriefingInput {
  /** The Atlantic day, YYYY-MM-DD. */
  today: string;
  /** The Atlantic hour, 0 to 23. */
  hour: number;
  displayName: string | null;
  clients: readonly { id: string; name: string | null; status: string; last_contact_at: string | null; archived_at: string | null; imported_at: string | null }[];
  tasks: readonly { title: string; due_date: string; completed_at: string | null; client_id: string | null }[];
  potentialDeals: readonly { address: string | null; client_name: string | null; stage: string; expected_close_date: string | null }[];
  /** Deals recorded as pending with a closing date ahead. */
  pendingDeals: readonly { address: string | null; date: string }[];
  conditions: readonly { address: string | null; condition_date: string | null; condition_status: string | null }[];
  showings: readonly { client_id: string | null; property_address: string | null; showing_date: string }[];
  appointments: readonly { property_address: string | null; appointment_date: string; status: string; go_live_date?: string | null }[];
  /** Flight Control's candidates, best first, or null when they couldn't be read. */
  reachOut: readonly ReachOutCandidate[] | null;
  /** receivablesSummaryLine: closed deals with no paid date, or null. */
  receivablesLine: string | null;
}

function greetingFor(hour: number, displayName: string | null): string {
  const part = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const first = displayName?.trim().split(/\s+/)[0];
  return first ? `${part}, ${first}.` : `${part}.`;
}

export function buildMorningBriefing(input: MorningBriefingInput): MorningBriefing {
  const { today } = input;
  const nameOf = new Map(input.clients.map((c) => [c.id, c.name?.trim() || null]));
  const due: string[] = [];

  // Closings and condition dates in the next week, soonest first.
  const dated: { date: string; line: string }[] = [];
  const closings = new Set<string>();
  const addClosing = (what: string | null, date: string) => {
    const label = what?.trim() || "A deal with no address";
    const key = `${label.toLowerCase()}|${date}`;
    if (closings.has(key)) return; // the same closing, recorded both ways
    closings.add(key);
    dated.push({ date, line: `Closing ${when(date, today)}: ${label}.` });
  };
  for (const d of input.potentialDeals) {
    if (!closeDateIsExact(d.stage) || d.stage === "closed" || dealDeadlineDays(d, today) === null) continue;
    addClosing(d.address || d.client_name, d.expected_close_date!.slice(0, 10));
  }
  for (const d of input.pendingDeals) {
    if (dealDeadlineDays({ expected_close_date: d.date }, today) !== null) addClosing(d.address, d.date.slice(0, 10));
  }
  for (const r of input.conditions) {
    if (conditionDeadlineDays(r, today) === null) continue;
    const date = r.condition_date!.slice(0, 10);
    dated.push({ date, line: `Condition date ${when(date, today)}: ${r.address?.trim() || "a deal with no address"}.` });
  }
  due.push(...dated.sort((a, b) => a.date.localeCompare(b.date)).map((d) => d.line));

  // Today's appointments.
  for (const a of input.appointments) {
    if (a.status !== "scheduled" || a.appointment_date.slice(0, 10) !== today) continue;
    due.push(`Listing appointment today${a.property_address?.trim() ? `: ${a.property_address.trim()}` : ""}.`);
  }
  for (const s of input.showings) {
    if (s.showing_date.slice(0, 10) !== today) continue;
    const who = s.client_id ? nameOf.get(s.client_id) : null;
    due.push(`Showing today${who ? ` with ${who}` : ""}${s.property_address?.trim() ? `: ${s.property_address.trim()}` : ""}.`);
  }

  // A listing appointment that has passed and was never updated. One with a
  // go-live date is a listing he's getting: quiet until that date passes.
  for (const a of [...input.appointments].sort((x, y) => x.appointment_date.localeCompare(y.appointment_date))) {
    if (a.status !== "scheduled" || daysBetweenISO(a.appointment_date.slice(0, 10), today) < STALE_APPOINTMENT_DAYS) continue;
    if (isComingSoon(a, today)) continue;
    const missed = missedGoLive(a, today);
    if (missed) {
      due.push(`Listing expected on the market by ${shortDate(missed, today)}, not marked active: ${a.property_address?.trim() || "no address"}.`);
      continue;
    }
    due.push(`Listing appointment from ${shortDate(a.appointment_date, today)} still says scheduled: ${a.property_address?.trim() || "no address"}.`);
  }

  // Checklist: overdue first, oldest first, then due today.
  const tasks = input.tasks
    .filter((t) => isOverdueTask(t, today) || isDueToday(t, today))
    .sort((a, b) => a.due_date.localeCompare(b.due_date));
  // A lead whose Checklist item is already listed isn't listed twice.
  const leadsWithTask = new Set(tasks.map((t) => t.client_id));
  const leads = input.clients.filter((c) => isUncontactedLead(c) && !c.imported_at && !leadsWithTask.has(c.id));
  due.push(...leads.slice(0, LEADS_MAX).map((c) => `New lead, no contact logged yet: ${c.name?.trim() || "no name"}.`));
  if (leads.length > LEADS_MAX) due.push(`${leads.length - LEADS_MAX} more new leads with no contact logged.`);

  due.push(...tasks.slice(0, TASKS_MAX).map((t) => (isOverdueTask(t, today)
    ? `Overdue since ${shortDate(t.due_date, today)}: ${t.title.trim()}`
    : `Due today: ${t.title.trim()}`)));
  if (tasks.length > TASKS_MAX) due.push(`${tasks.length - TASKS_MAX} more on your Checklist.`);

  // People with a reason, one line each.
  const reachOut: string[] = [];
  for (const c of input.reachOut ?? []) {
    if (reachOut.length >= REACH_OUT_MAX) break;
    const reason = reachOutReason(c, today);
    if (!reason) continue;
    reachOut.push(`${c.contact_channel === "call" ? "Call" : "Reach out to"} ${c.client_name}: ${reason}`);
  }

  const alerts: string[] = [];
  if (input.receivablesLine) alerts.push(input.receivablesLine);
  if (input.reachOut === null) alerts.push("Couldn't check for reasons to reach out to people just now.");

  const summary = due.length > 0
    ? "Here's what's on record for today."
    : reachOut.length > 0
      ? `Nothing is due today. ${reachOut.length === 1 ? "One person has" : `${reachOut.length} people have`} a reason to hear from you.`
      : alerts.length > 0
        ? "Nothing is due today."
        : "Nothing needs you today.";

  return {
    greeting: `${greetingFor(input.hour, input.displayName)} ${summary}`,
    priorities: [...due, ...reachOut],
    alerts,
    encouragement: "",
  };
}
