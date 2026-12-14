/**
 * Pure rules for reply drafts and phone alerts: which mail earns a draft,
 * when an alert may pop (quiet hours), and when a reply is overdue. No
 * database, no network.
 */
import { addDaysISO, atlanticISODate, atlanticWallClock } from "@agent-runway/core/lib/local-date";
import type { DraftState } from "@agent-runway/core/types/database";
import { isNoticeOnlySender } from "./notice-senders";
import type { MailUnderstanding } from "./understanding";

type Role = MailUnderstanding["senderRole"];

/** Senders worth a drafted reply. Never personal, receipts or e-signature notices. */
export const DRAFT_ROLES: ReadonlySet<Role> = new Set<Role>([
  "client",
  "new_lead",
  "co_op_agent",
  "lawyer",
  "lender",
  "mortgage_broker",
  "brokerage_admin",
  "inspector",
  "appraiser",
  "contractor",
  "other",
]);

/**
 * Mail that earns a draft (and so reply and unanswered alerts). Never mail
 * from a notice-only service (Touchbase), whatever the stored understanding
 * says: it gets a notice alert instead.
 */
export function needsDraft(m: {
  folder: string;
  from_address: string | null;
  applied_at: string | null;
  draft_state: DraftState;
  understanding: MailUnderstanding | null;
}): boolean {
  const u = m.understanding;
  if (m.folder !== "inbox" || !m.applied_at || m.draft_state !== "none" || !u) return false;
  if (isNoticeOnlySender(m.from_address)) return false;
  if (!u.replyOwed || !DRAFT_ROLES.has(u.senderRole)) return false;
  return typeof u.draftReply === "string" && u.draftReply.trim().length > 0;
}

const MINUTE_MS = 60 * 1000;

/** The instant an Atlantic wall-clock time (a calendar day plus h:m:s) happens, daylight saving aware. */
function atlanticInstant(iso: string, h: number, min: number, s: number, ms: number): Date {
  const [y, mo, d] = iso.split("-").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, min, s, ms);
  // How far Atlantic is behind UTC at an instant: 3 or 4 hours.
  const behind = (t: number) => t - atlanticWallClock(new Date(t)).getTime();
  const guess = wall + behind(wall);
  return new Date(wall + behind(guess));
}

/**
 * When an alert may pop: 5 minutes from now, but never overnight (07:30
 * Atlantic instead). From 20:55 on, 5 minutes later is already 21:00 or
 * after, so that waits for the next morning too.
 */
export function alertAt(now: Date): Date {
  const h = atlanticWallClock(now).getUTCHours();
  const today = atlanticISODate(now);
  if (h >= 7 && h < 21) {
    const soon = new Date(now.getTime() + 5 * MINUTE_MS);
    if (atlanticWallClock(soon).getUTCHours() < 21) return soon;
    return atlanticInstant(addDaysISO(today, 1), 7, 30, 0, 0);
  }
  return atlanticInstant(h >= 21 ? addDaysISO(today, 1) : today, 7, 30, 0, 0);
}

function isWeekend(iso: string): boolean {
  const [y, m, d] = iso.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 || dow === 6;
}

/**
 * n business days after an instant: Atlantic calendar days, Saturday and
 * Sunday skipped, same Atlantic wall-clock time. A weekend start counts from
 * the next Monday. Holidays are not skipped.
 */
export function addBusinessDays(iso: string, n: number): Date {
  const start = new Date(iso);
  const wall = atlanticWallClock(start);
  let day = atlanticISODate(start);
  while (isWeekend(day)) day = addDaysISO(day, 1);
  let left = n;
  while (left > 0) {
    day = addDaysISO(day, 1);
    if (!isWeekend(day)) left -= 1;
  }
  return atlanticInstant(day, wall.getUTCHours(), wall.getUTCMinutes(), wall.getUTCSeconds(), wall.getUTCMilliseconds());
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Two business days have passed with no reply, and the mail is under 14 days old. */
export function unansweredDue(receivedAt: string, now: Date): boolean {
  const age = now.getTime() - new Date(receivedAt).getTime();
  return now.getTime() >= addBusinessDays(receivedAt, 2).getTime() && age < 14 * DAY_MS;
}

export function displayName(fromName: string | null, fromAddress: string | null): string {
  const name = fromName?.trim();
  if (name) return name;
  const local = fromAddress?.split("@")[0]?.trim();
  return local || "someone";
}

export function replyAlertTitle(name: string): string {
  return `Reply drafted for ${name}`;
}

/** A reply alert for an email with no draft in Outlook (drafting failed). */
export function replyNeededTitle(name: string): string {
  return `Reply needed: ${name}`;
}

/** The reply and unanswered alert for a lead from a lead source, by the lead's name. */
export function leadAlertTitle(leadName: string): string {
  return `New lead: ${leadName}`;
}

const NOTICE_SUBJECT_MAX = 70;

/**
 * "Touchbase: <subject>": the subject with spaces collapsed, a trailing "..."
 * (or "…") dropped, and cut at a word to about 70 characters.
 */
export function noticeAlertTitle(label: string, subject: string | null): string {
  let s = (subject ?? "").replace(/\s+/g, " ").trim().replace(/\s*(?:\.{3,}|\u2026)+$/, "").trim();
  if (s.length > NOTICE_SUBJECT_MAX) {
    const cut = s.slice(0, NOTICE_SUBJECT_MAX);
    const space = cut.lastIndexOf(" ");
    s = (space > NOTICE_SUBJECT_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:-]+$/, "");
  }
  return `${label}: ${s || "new notice"}`;
}

export function unansweredTitle(name: string): string {
  return `Still waiting on a reply: ${name}`;
}

/** The amount is left out when it is 0 or not a number, so no "$0.00". */
export function receiptQuestionTitle(vendor: string, total: number): string {
  if (!Number.isFinite(total) || total === 0) return `Business or personal? ${vendor}`;
  const amount = total.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `Business or personal? ${vendor} $${amount}`;
}
