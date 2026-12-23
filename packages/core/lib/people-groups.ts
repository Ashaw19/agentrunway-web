/**
 * Family, friends and clients (clients.personal_circle and clients.is_client,
 * 00222). Andrew, 2026-12-22: "Family and friends should be contacted on a
 * regular basis but more generic check in stuff. Not real estate focused
 * stuff." And of two relatives who are selling a home: "They are also family."
 *
 * So there are two labels, and one person can have both:
 *   circle  family, friend, or neither
 *   client  marked by the agent, or has a deal, a potential deal or an
 *           active stage
 * Someone with neither isn't sorted yet: no check-ins, no welcome email.
 *
 * "acquaintance" (00223) is for people who are neither: "Just people I've
 * met", like whoever sells the agent a car. Sorted, and left alone: no
 * check-ins and no outreach, unless they become a client.
 *
 * Pure: no database and no clock. Relative imports only (the MCP build
 * copies packages/core into Deno).
 */

export const PERSONAL_CIRCLES = ["family", "friend"] as const;
export type PersonalCircle = (typeof PERSONAL_CIRCLES)[number];

/** Someone the agent just knows. Not a circle: nothing is ever suggested for them. */
export const ACQUAINTANCE = "acquaintance" as const;
/** Every value clients.personal_circle can hold. */
export const SAVED_CIRCLES = [...PERSONAL_CIRCLES, ACQUAINTANCE] as const;
export type SavedCircle = (typeof SAVED_CIRCLES)[number];

export const CIRCLE_LABELS: Readonly<Record<PersonalCircle, string>> = { family: "Family", friend: "Friend" };

export interface PersonLabels {
  personal_circle?: string | null;
  is_client?:       boolean | null;
  status?:          string | null;
}

/** Family or friend; an acquaintance, or anything unknown, reads as none. */
export function circleOf(p: Pick<PersonLabels, "personal_circle">): PersonalCircle | null {
  return PERSONAL_CIRCLES.find((c) => c === p.personal_circle) ?? null;
}

/** Stages that mean the agent is working with them now. Cruising is where everyone else rests. */
const ACTIVE_STAGES: ReadonlySet<string> = new Set(["boarding", "scheduled", "in_flight"]);

/** `hasDeal`: a deal on record (their own or as co-buyer) or a potential deal. */
export function isClientPerson(p: PersonLabels, hasDeal: boolean): boolean {
  return !!p.is_client || hasDeal || ACTIVE_STAGES.has(p.status ?? "");
}

/** Just someone the agent knows: marked so, and not a client. */
export function isJustKnown(p: PersonLabels, hasDeal: boolean): boolean {
  return p.personal_circle === ACQUAINTANCE && !isClientPerson(p, hasDeal);
}

export type PeopleGroup = "unsorted" | "family" | "friend" | "client" | "known";

/** The lists a person is on: a relative who is a client is on both. */
export function groupsOf(p: PersonLabels, hasDeal: boolean): PeopleGroup[] {
  if (isJustKnown(p, hasDeal)) return ["known"];
  const circle = circleOf(p);
  const groups: PeopleGroup[] = [];
  if (circle) groups.push(circle);
  if (isClientPerson(p, hasDeal)) groups.push("client");
  return groups.length > 0 ? groups : ["unsorted"];
}

/** Family or friend, and not a client: only these still suggest them outside the quarterly check-in. */
const PERSONAL_ONLY_TYPES: ReadonlySet<string> = new Set([
  "birthday",
  "personal_check_in",
  "condition_firming",
  "scheduled_date_approaching",
  "lead_going_quiet",
]);

/** Outreach about nothing in particular: the personal check-in replaces it for family and friends. */
const GENERIC_TYPES: ReadonlySet<string> = new Set([
  "new_client_welcome",
  "contact_anniversary",
  "multi_deal_milestone",
  "seasonal_spring",
  "seasonal_fall",
  "seasonal_yearend",
  "seasonal_tax",
  "idle_client",
  "past_client_check_in",
  "sphere_check_in",
  "pain_point_inactive",
  "seller_timing_hesitation",
]);

/** "Glad we connected" and "a year since we first spoke" are for clients only. */
const CLIENT_ONLY_TYPES: ReadonlySet<string> = new Set(["new_client_welcome", "contact_anniversary"]);

/** Whether Flight Control may suggest or draft this kind of outreach for the person. */
export function outreachFits(opportunityType: string, p: PersonLabels, hasDeal: boolean): boolean {
  if (isJustKnown(p, hasDeal)) return false;
  const client = isClientPerson(p, hasDeal);
  if (circleOf(p)) {
    return client ? !GENERIC_TYPES.has(opportunityType) : PERSONAL_ONLY_TYPES.has(opportunityType);
  }
  return client || !CLIENT_ONLY_TYPES.has(opportunityType);
}

/** Last names as saved: trimmed, no blanks, one of each whatever the capitals. */
export function cleanLastNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim().replace(/\s+/g, " ").slice(0, 60);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

/** The last name on file, else the last word of a name of two or more words (as the 00222 trigger reads it). */
export function lastNameOf(p: { name?: string | null; last_name?: string | null }): string | null {
  const last = p.last_name?.trim();
  if (last) return last;
  const words = (p.name ?? "").trim().split(/\s+/);
  return words.length > 1 ? words[words.length - 1] : null;
}

export function hasFamilyLastName(
  p:     { name?: string | null; last_name?: string | null },
  names: readonly string[],
): boolean {
  const last = lastNameOf(p)?.toLowerCase();
  return !!last && names.some((n) => n.trim().toLowerCase() === last);
}

const plainName = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Finds people by the names the agent gave: the whole name, whatever the
 * capitals, accents or punctuation. A name nobody has, or two people have, is
 * handed back rather than guessed at.
 */
export function matchNames(
  names:  readonly string[],
  people: readonly { id: string; name: string }[],
): { ids: string[]; unknown: string[]; several: string[] } {
  const byName = new Map<string, string[]>();
  for (const p of people) {
    const key = plainName(p.name);
    byName.set(key, [...(byName.get(key) ?? []), p.id]);
  }
  const ids = new Set<string>();
  const unknown: string[] = [];
  const several: string[] = [];
  for (const name of names) {
    const found = byName.get(plainName(name)) ?? [];
    if (found.length === 1) ids.add(found[0]);
    else (found.length === 0 ? unknown : several).push(name);
  }
  return { ids: [...ids], unknown, several };
}
