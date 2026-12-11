/**
 * Pure helpers for the morning list ("What I did since yesterday") on the
 * phone briefing: reading the route's body, question order, when Business can
 * be pressed, the receipt-answer request body, which "Answered" line shows,
 * and how one undo reply feeds core's runUndoSequence. The phone's twin of
 * web's lib/assistant/morning-list-view.ts (the phone never imports apps/web);
 * the wording lives in profile.json `morningList`.
 */

import type {
  MorningEmailEntry,
  MorningList,
  MorningQuestion,
  MorningQuestionKind,
} from "@agent-runway/core/lib/morning-list-types";
import type { UndoPostResult } from "@agent-runway/core/lib/morning-list-undo";

export type ReceiptDecision = "business" | "personal";
/** Why a business answer made no expense (the route's noExpenseReason). */
export type NoExpenseReason = "duplicate" | "undone" | "no_total";

const QUESTION_KINDS: readonly MorningQuestionKind[] = [
  "receipt", "unsure_match", "discrepancy", "condition_email", "signing_link",
];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const strOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function toQuestion(v: unknown): MorningQuestion | null {
  if (!isObj(v)) return null;
  if (!QUESTION_KINDS.includes(v.kind as MorningQuestionKind)) return null;
  if (typeof v.id !== "string" || typeof v.title !== "string") return null;
  if (!strOrNull(v.detail ?? null) || !strOrNull(v.categoryKey ?? null) || !strOrNull(v.vendor ?? null)) return null;
  return {
    kind: v.kind as MorningQuestionKind,
    id: v.id,
    title: v.title,
    detail: (v.detail as string | null | undefined) ?? null,
    categoryKey: (v.categoryKey as string | null | undefined) ?? null,
    vendor: (v.vendor as string | null | undefined) ?? null,
  };
}

function toEmail(v: unknown): MorningEmailEntry | null {
  if (!isObj(v)) return null;
  if (typeof v.graphId !== "string" || typeof v.who !== "string" || typeof v.subject !== "string") return null;
  if (typeof v.receivedAt !== "string" || !isStrings(v.lines) || !isStrings(v.undoParts)) return null;
  return {
    graphId: v.graphId,
    who: v.who,
    subject: v.subject,
    receivedAt: v.receivedAt,
    lines: v.lines,
    replyDrafted: v.replyDrafted === true,
    taxRelated: v.taxRelated === true,
    undoParts: v.undoParts,
  };
}

/**
 * The route's body as a MorningList, or null when it isn't one. A question or
 * email missing what the screen reads is left out rather than crashing it.
 */
export function toMorningList(body: unknown): MorningList | null {
  if (!isObj(body) || typeof body.since !== "string") return null;
  if (!Array.isArray(body.questions) || !Array.isArray(body.emails)) return null;
  const list: MorningList = {
    since: body.since,
    questions: body.questions.map(toQuestion).filter((q): q is MorningQuestion => q !== null),
    emails: body.emails.map(toEmail).filter((e): e is MorningEmailEntry => e !== null),
  };
  if (body.truncated === true) list.truncated = true;
  return list;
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

/** The request body; `confirm` once Andrew said "Add anyway". */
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

/**
 * The Alert asked when the route holds an answer back (409): a short title,
 * the sentence with the route's reason as its message, and the two buttons.
 */
export function confirmAlertText(
  reason: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): { title: string; message: string; cancel: string; confirm: string } {
  return {
    title: t("morningList.confirmTitle"),
    message: t("morningList.mayBeInAR", { reason }),
    cancel: t("morningList.cancel"),
    confirm: t("morningList.addAnyway"),
  };
}

/** The route's noExpenseReason, or null for anything else. */
export function toNoExpenseReason(value: unknown): NoExpenseReason | null {
  return value === "duplicate" || value === "undone" || value === "no_total" ? value : null;
}

/** The profile.json key for the line shown once a receipt is answered. */
export function answeredTextKey(
  decision: ReceiptDecision,
  noExpenseReason: NoExpenseReason | null,
): "morningList.answered" | "morningList.answeredDuplicate" | "morningList.answeredUndone" | "morningList.answeredNoTotal" {
  if (decision !== "business" || noExpenseReason === null) return "morningList.answered";
  if (noExpenseReason === "undone") return "morningList.answeredUndone";
  if (noExpenseReason === "no_total") return "morningList.answeredNoTotal";
  return "morningList.answeredDuplicate";
}

/**
 * One POST /api/ai-activity/undo reply as runUndoSequence reads it, as the web
 * card does. The message is empty when the reply carries none, so the screen
 * shows its own (translated) line instead.
 */
export function undoPostResult(resOk: boolean, body: unknown): UndoPostResult {
  const data = isObj(body) ? body : {};
  const message = typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : "";
  return {
    ok: resOk && data.ok === true,
    status: typeof data.status === "string" ? data.status : resOk ? "undone" : "failed",
    message,
  };
}
