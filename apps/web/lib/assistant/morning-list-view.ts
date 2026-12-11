/**
 * Pure helpers for the "What I did since yesterday" card: the since label,
 * question order, button enablement, the receipt-answer request body and the
 * toast text. The component stays thin.
 */

import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import type { MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";

export const EMPTY_TEXT = "Nothing new from your email since yesterday.";
export const TRUNCATED_TEXT = "Showing the most recent changes.";

export type ReceiptDecision = "business" | "personal";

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

export function receiptAnswerBody(
  q: MorningQuestion,
  decision: ReceiptDecision,
  always: boolean,
  picked: string | null,
): { receiptId: string; decision: ReceiptDecision; always: boolean; categoryKey?: string } {
  const body: { receiptId: string; decision: ReceiptDecision; always: boolean; categoryKey?: string } = {
    receiptId: q.id, decision, always,
  };
  if (decision === "business" && needsCategoryPicker(q) && picked) body.categoryKey = picked;
  return body;
}

export function receiptToastText(decision: ReceiptDecision, expenseMade: boolean): string {
  if (decision === "business" && !expenseMade) {
    return "Answered. No expense added: it matches one already in Agent Runway.";
  }
  return "Answered.";
}
