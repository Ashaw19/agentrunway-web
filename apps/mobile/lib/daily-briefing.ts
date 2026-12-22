/**
 * The morning briefing on the phone: what GET /api/briefing returns (core
 * lib/morning-briefing.ts), kept with the day it's for, and how many things
 * the Next up card says it holds.
 *
 * Until 2026-12-22 the card counted a different, older list (cut off at 9),
 * so it said "9 items" over a briefing with one line.
 */

import type { MorningList } from "@agent-runway/core/lib/morning-list-types";

export interface DailyBriefing {
  greeting:   string;
  priorities: string[];
  alerts:     string[];
}

/** A briefing and its Atlantic day: never shown on another day, when its "today" would be wrong. */
export interface SavedBriefing {
  day:      string;
  briefing: DailyBriefing;
}

/** The route's body as a briefing, or null when it isn't one: a missing list must not crash the card. */
export function toBriefing(body: unknown): DailyBriefing | null {
  const b = (body as { briefing?: Partial<DailyBriefing> } | null)?.briefing;
  if (!b || typeof b.greeting !== "string") return null;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { greeting: b.greeting, priorities: strings(b.priorities), alerts: strings(b.alerts) };
}

/** The saved briefing when it is today's, else null. */
export function briefingFor(saved: SavedBriefing | null, today: string): DailyBriefing | null {
  return saved?.day === today ? saved.briefing : null;
}

/**
 * What the Next up card counts: the briefing's own lines, plus the email
 * assistant's questions waiting for an answer, which the same screen shows.
 * What the assistant already did isn't counted: nothing there needs him.
 */
export function briefingItemCount(
  saved: SavedBriefing | null,
  morningList: Pick<MorningList, "questions"> | null,
  today: string,
): number {
  const b = briefingFor(saved, today);
  return (b ? b.priorities.length + b.alerts.length : 0) + (morningList?.questions.length ?? 0);
}
