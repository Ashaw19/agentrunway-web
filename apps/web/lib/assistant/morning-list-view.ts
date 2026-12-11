/**
 * Pure helpers for the "What I did since yesterday" card: the since label,
 * question order, button enablement, the receipt-answer request body, the
 * toast and confirm texts, and what the card shows where (the dashboard's
 * compact view or the assistant page's whole list). The component stays thin.
 */

import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import type { MorningEmailEntry, MorningLink, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";

export const EMPTY_TEXT = "Nothing new from your email since yesterday.";
export const TRUNCATED_TEXT = "Showing the most recent changes.";
export const DONE_TEXT = "Marked done.";
/** Emails shown on the dashboard before "Show all". */
export const COMPACT_EMAILS = 5;

export type ReceiptDecision = "business" | "personal" | "already_counted";

/** Where a morning-list line opens on the web. */
export function morningLinkHref(link: MorningLink): string {
  switch (link.kind) {
    case "client":
      return `/crm?client=${encodeURIComponent(link.id)}`;
    case "pipeline":
      return "/transactions?tab=pipeline";
    case "deals":
      return "/transactions";
    case "expenses":
      return "/expenses";
    case "people":
      return "/people";
  }
}

/** The toast after a Yes or No to trusting someone on closing dates. */
export function contactTrustToastText(trust: boolean): string {
  return trust
    ? "Saved. Closing dates they email about will be updated for you."
    : "Saved. Their closing-date emails will stay notes for you.";
}
/** Why a business answer made no expense (the route's noExpenseReason). */
export type NoExpenseReason = "duplicate" | "undone" | "no_total" | "already_counted";

/** "Since Thursday 10 December, 10:30 AM Atlantic". */
export function sinceLabel(sinceIso: string): string {
  const d = new Date(sinceIso);
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIME_ZONE, weekday: "long", day: "numeric", month: "long",
  }).formatToParts(d);
  const part = (t: string) => day.find((p) => p.type === t)?.value ?? "";
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: APP_TIME_ZONE, hour: "numeric", minute: "2-digit", hour12: true,
  })
    .format(d)
    .replace(/ /g, " ");
  return `Since ${part("weekday")} ${part("day")} ${part("month")}, ${time} Atlantic`;
}

export function isListEmpty(list: MorningList): boolean {
  return list.questions.length === 0 && list.emails.length === 0;
}

/** Receipts first, then flags; otherwise the server's order. */
export function orderedQuestions(questions: MorningQuestion[]): MorningQuestion[] {
  return [
    ...questions.filter((x) => x.kind === "receipt"),
    ...questions.filter((x) => x.kind !== "receipt"),
  ];
}

/** A receipt with no stored category needs Andrew to pick one. */
export function needsCategoryPicker(q: MorningQuestion): boolean {
  return q.kind === "receipt" && !q.categoryKey;
}

export function businessEnabled(q: MorningQuestion, picked: string | null): boolean {
  return Boolean(q.categoryKey) || Boolean(picked);
}

export interface ReceiptAnswerBody {
  receiptId: string;
  decision: ReceiptDecision;
  always: boolean;
  categoryKey?: string;
  confirm?: boolean;
}

/** The request body; `confirm` once Andrew said "Add it anyway". */
export function receiptAnswerBody(
  q: MorningQuestion,
  decision: ReceiptDecision,
  always: boolean,
  picked: string | null,
  confirm = false,
): ReceiptAnswerBody {
  const body: ReceiptAnswerBody = { receiptId: q.id, decision, always };
  if (decision === "business" && needsCategoryPicker(q) && picked) body.categoryKey = picked;
  if (confirm) body.confirm = true;
  return body;
}

export const ALREADY_COUNTED_TEXT = "Filed with your receipts. No expense added: it's already counted.";

export function receiptToastText(decision: ReceiptDecision, noExpenseReason: NoExpenseReason | null): string {
  if (decision === "already_counted") return ALREADY_COUNTED_TEXT;
  if (decision === "business" && noExpenseReason === "duplicate") return "Answered. No expense added: it matches one already in Agent Runway.";
  if (decision === "business" && noExpenseReason === "undone") return "Answered. No expense added: you undid it earlier.";
  if (decision === "business" && noExpenseReason === "no_total") return "Answered. Add the expense by hand: Agent Runway couldn't read the total.";
  return "Answered.";
}

/** The question asked when the route answers 409 needsConfirm. */
export function confirmText(reason: string): string {
  return `This may already be in Agent Runway: ${reason}. Add it anyway?`;
}

/** The three answers to that question, in order: add a second expense, file it as already counted, or leave it. */
export const CONFIRM_CHOICES = { addAnyway: "Add anyway", alreadyCounted: "Already counted", cancel: "Cancel" } as const;

export interface CardView {
  /** Render nothing (the dashboard, with nothing to show). */
  hidden: boolean;
  /** Show the empty state (the assistant page). */
  empty: boolean;
  questions: MorningQuestion[];
  emails: MorningEmailEntry[];
  /** A "Show all" link to /assistant: the dashboard is holding emails back. */
  showAll: boolean;
}

/**
 * What the card shows. `compact` (the dashboard): every question and the
 * first 5 emails, "Show all" when there are more, nothing at all when the
 * list is empty. Otherwise (the assistant page) the whole list, with its
 * empty state.
 */
export function cardView(list: MorningList, compact: boolean): CardView {
  const empty = isListEmpty(list);
  const questions = orderedQuestions(list.questions);
  if (!compact) return { hidden: false, empty, questions, emails: list.emails, showAll: false };
  return {
    hidden: empty,
    empty: false,
    questions,
    emails: list.emails.slice(0, COMPACT_EMAILS),
    showAll: list.emails.length > COMPACT_EMAILS,
  };
}
