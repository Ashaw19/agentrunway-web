/**
 * The quarterly check-in with family and friends. Andrew, 2026-12-22: "Once a
 * quarter for friend check ins", and "Family every quarter as well."
 *
 * Their own short list, apart from today's handful: at most
 * CHECK_INS_PER_DAY names a day. Someone is due when the last contact (a note
 * isn't one) was CHECK_IN_EVERY_DAYS ago, or none is logged. "Skip" passes
 * over this quarter, so it counts as a touch. Later and Stop hold as they do
 * in the handful.
 *
 * A married couple gets one hello between them (Andrew, 2026-12-22: "one
 * hello per couple"): contact with either one, a Skip, Later or Stop counts
 * for both. Only when both are family or friends; a spouse without the label
 * changes nothing.
 *
 * Pure: callers pass `now`. Relative imports only (the MCP build copies
 * packages/core into Deno).
 */

import { addDaysISO, atlanticISODate, daysBetweenISO } from "./local-date";
import { circleOf, type PersonalCircle } from "./people-groups";
import { isHeld, type DismissalRow } from "./suggestion-dismissals";

export const CHECK_IN_TYPE = "personal_check_in" as const;
export const CHECK_IN_EVERY_DAYS = 90;
export const CHECK_INS_PER_DAY = 2;

export interface CheckInPerson {
  id:               string;
  name:             string;
  personal_circle?: string | null;
  last_contact_at?: string | null;
  archived_at?:     string | null;
  /** They can be texted: of a couple, the hello goes to the one who can. */
  can_text?:        boolean;
}

export interface CheckIn {
  /** The person to call or text. */
  client_id:       string;
  /** Who the hello is for: "Sam Lee", or a couple, "Sam and Pat Lee". */
  client_name:     string;
  /** The name of the person to call or text, on their own. */
  person_name:     string;
  circle:          PersonalCircle;
  /** The Atlantic day of the last contact, or null when none is logged. */
  last_contact_on: string | null;
  /** The day the check-in came due (today when no contact is logged): the occurrence a Skip covers. */
  trigger_date:    string;
}

export interface CheckInOptions {
  now:         Date;
  dismissals:  readonly DismissalRow[];
  /** The latest message sent to each person, when it is newer than the logged contact. */
  lastSentAt?: ReadonlyMap<string, string>;
  /** People already on another of today's lists. */
  exclude?:    ReadonlySet<string>;
  /** Married couples, as pairs of ids. */
  couples?:    readonly (readonly [string, string])[];
}

/** "Sam and Pat Lee", or "Sam Lee and Pat Roy" when their last names differ. */
export function coupleName(a: string, b: string): string {
  const [x, y] = [a.trim().split(/\s+/), b.trim().split(/\s+/)];
  const same = x.length > 1 && y.length > 1 && x[x.length - 1].toLowerCase() === y[y.length - 1].toLowerCase();
  return `${same ? x.slice(0, -1).join(" ") : a.trim()} and ${b.trim()}`;
}

function dayOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : atlanticISODate(at);
}

const later = (a: string | null, b: string | null) => (a && b ? (a > b ? a : b) : a ?? b);

/** Today's check-ins: the longest without contact first, then those with none logged, by name. */
export function personalCheckIns(people: readonly CheckInPerson[], opts: CheckInOptions): CheckIn[] {
  const today = atlanticISODate(opts.now);
  const skippedOn = new Map<string, string>();
  const handledToday = new Set<string>();
  for (const d of opts.dismissals) {
    const day = dayOf(d.dismissed_at);
    if (!day) continue;
    const isSkip = (d.kind ?? "skip") === "skip";
    if (isSkip && d.opportunity_type !== CHECK_IN_TYPE) continue;
    if (day === today) handledToday.add(d.client_id);
    if (isSkip) skippedOn.set(d.client_id, later(skippedOn.get(d.client_id) ?? null, day)!);
  }

  const contactOf = (p: CheckInPerson) => later(dayOf(p.last_contact_at), dayOf(opts.lastSentAt?.get(p.id)));
  const latest = (days: (string | null)[]) => days.reduce(later, null);
  /** Of a couple, who to call or text: one who can be texted, then the one last in touch, then by name. */
  const leadFirst = (a: CheckInPerson, b: CheckInPerson) =>
    Number(!!b.can_text) - Number(!!a.can_text)
    || (contactOf(b) ?? "").localeCompare(contactOf(a) ?? "")
    || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);

  const byId = new Map(people.filter((p) => circleOf(p) && !p.archived_at).map((p) => [p.id, p]));
  const spouseOf = new Map<string, string>();
  for (const [a, b] of opts.couples ?? []) {
    if (a === b || !byId.has(a) || !byId.has(b) || spouseOf.has(a) || spouseOf.has(b)) continue;
    spouseOf.set(a, b).set(b, a);
  }

  const due: (CheckIn & { touchedOn: string | null })[] = [];
  let handled = 0;
  const seen = new Set<string>();
  for (const p of byId.values()) {
    if (seen.has(p.id)) continue;
    const spouse = byId.get(spouseOf.get(p.id) ?? "");
    const both = (spouse ? [p, spouse] : [p]).sort(leadFirst);
    for (const one of both) seen.add(one.id);
    const contactOn = latest(both.map(contactOf));
    if (contactOn === today || both.some((one) => handledToday.has(one.id))) {
      handled += 1;
      continue;
    }
    if (both.some((one) => opts.exclude?.has(one.id) || isHeld(one.id, CHECK_IN_TYPE, opts.dismissals, opts.now))) continue;
    const touchedOn = later(contactOn, latest(both.map((one) => skippedOn.get(one.id) ?? null)));
    if (touchedOn && daysBetweenISO(touchedOn, today) < CHECK_IN_EVERY_DAYS) continue;
    const [lead, other] = both;
    due.push({
      client_id:       lead.id,
      client_name:     other ? coupleName(lead.name, other.name) : lead.name,
      person_name:     lead.name,
      circle:          both.some((one) => circleOf(one) === "family") ? "family" : "friend",
      last_contact_on: contactOn,
      trigger_date:    touchedOn ? addDaysISO(touchedOn, CHECK_IN_EVERY_DAYS) : today,
      touchedOn,
    });
  }

  due.sort((a, b) => {
    if (a.touchedOn !== b.touchedOn) {
      if (!a.touchedOn) return 1;
      if (!b.touchedOn) return -1;
      return a.touchedOn < b.touchedOn ? -1 : 1;
    }
    return a.client_name.localeCompare(b.client_name) || (a.client_id < b.client_id ? -1 : 1);
  });
  return due
    .slice(0, Math.max(0, CHECK_INS_PER_DAY - handled))
    .map(({ touchedOn: _touchedOn, ...checkIn }) => checkIn);
}

/** "4 months since you last talked", from the last logged contact. */
export function checkInReason(c: Pick<CheckIn, "last_contact_on">, today: string): string {
  if (!c.last_contact_on) return "No contact logged yet.";
  const months = Math.max(1, Math.floor(daysBetweenISO(c.last_contact_on, today) / 30));
  return months === 1 ? "A month since you were last in touch." : `${months} months since you were last in touch.`;
}
