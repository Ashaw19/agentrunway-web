/**
 * Flight Control's 14-day suppression: a client contacted in the last two
 * weeks gets no non-birthday outreach.
 *
 * "Contacted" has two sources. A CRM activity moves clients.last_contact_at
 * (DB trigger). "Mark as sent" in Flight Control writes only
 * outreach_queue.sent_at — it logs no activity — so reading last_contact_at
 * alone let a client you had just emailed come straight back as the top card.
 *
 * Shared by the scan read path and the draft write path so both suppress the
 * same people.
 */

export const OUTREACH_SUPPRESSION_DAYS = 14;

/** Earliest contact time that still suppresses. Use it to bound the sent-outreach fetch. */
export function outreachSuppressionCutoff(now: Date = new Date()): Date {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - OUTREACH_SUPPRESSION_DAYS);
  return cutoff;
}

export function recentlyContactedClientIds(
  clients:      readonly { id: string; last_contact_at?: string | null }[],
  sentOutreach: readonly { client_id?: string | null; sent_at?: string | null }[],
  now:          Date = new Date(),
): Set<string> {
  const cutoff = outreachSuppressionCutoff(now);
  const ids = new Set<string>();
  for (const c of clients) {
    if (c.last_contact_at && new Date(c.last_contact_at) > cutoff) ids.add(c.id);
  }
  for (const s of sentOutreach) {
    if (s.client_id && s.sent_at && new Date(s.sent_at) > cutoff) ids.add(s.client_id);
  }
  return ids;
}

// ── Idle past clients ───────────────────────────────────────────────────────

/** Months without being in touch before a past client counts as idle. */
export const IDLE_MONTHS = 18;

/**
 * When you were last in touch with a past client: the later of their last
 * deal's close date and their last CRM contact. A past client you texted last
 * month isn't idle because their deal closed two years ago (Nancy Doyle,
 * 2026-12-13: flagged "29 months" with contacts in October and November).
 */
export function lastInTouch(lastDeal: string, lastContactAt: string | null | undefined): Date {
  const deal = new Date(`${lastDeal.slice(0, 10)}T12:00:00`);
  const contact = lastContactAt ? new Date(lastContactAt) : null;
  return contact && !Number.isNaN(contact.getTime()) && contact > deal ? contact : deal;
}

/** Whole 30-day months since a date, as words ("29 months"). */
export function monthsSinceLabel(since: Date, now: Date = new Date()): string {
  const months = Math.max(0, Math.floor((now.getTime() - since.getTime()) / (1000 * 60 * 60 * 24 * 30)));
  return `${months} month${months !== 1 ? "s" : ""}`;
}

/** Clients with an open Checklist item: a follow-up is already planned, so no idle nudge. */
export function clientsWithOpenFollowUp(tasks: readonly { client_id?: string | null; completed_at?: string | null }[]): Set<string> {
  const ids = new Set<string>();
  for (const t of tasks) if (t.client_id && !t.completed_at) ids.add(t.client_id);
  return ids;
}
