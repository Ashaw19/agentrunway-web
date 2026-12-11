/**
 * The morning list ("What I did since yesterday"): what the email assistant
 * did since Andrew last looked, built on the server (apps/web
 * lib/mail/morning-list.ts) and shown on the web dashboard and the phone
 * briefing. Types only, so the phone can share them.
 */

export type MorningQuestionKind = "receipt" | "contact" | "unsure_match" | "discrepancy" | "condition_email" | "signing_link";

export interface MorningQuestion {
  kind: MorningQuestionKind;
  /** mail_receipts.id, work_contacts.id (contact: "Let X update closing dates?") or assistant_flags.id. */
  id: string;
  /** "Business or personal? Staples $45.20" or the flag's title. */
  title: string;
  /** The flag's quote, or the receipt's date ("Fri 11 Dec"). */
  detail: string | null;
  /** Receipts only: the stored category, when there is one. */
  categoryKey: string | null;
  /** Receipts only. */
  vendor: string | null;
}

/**
 * Where a line opens. Each app maps it to its own screen: a client's profile,
 * the pipeline deals, the closed deals, expenses, or the people you work with.
 */
export type MorningLink =
  | { kind: "client"; id: string }
  | { kind: "pipeline" }
  | { kind: "deals" }
  | { kind: "expenses" }
  | { kind: "people" };

export interface MorningLine {
  text: string;
  /** Null when there is nowhere better to go than the list itself (a flag). */
  link: MorningLink | null;
}

export interface MorningEmailEntry {
  /** The email's Graph message id. */
  graphId: string;
  /** The client's name, else the sender's name. */
  who: string;
  subject: string;
  receivedAt: string;
  /** One plain-words line per change still standing, saying what was done, and where it opens (apps/web lib/mail/morning-list-lines.ts). */
  lines: MorningLine[];
  replyDrafted: boolean;
  /** A deal (transactions) or expense (receipt_expenses) was written. */
  taxRelated: boolean;
  /** tool_call_ids to undo, in this order; empty when nothing undoable remains. */
  undoParts: string[];
}

export interface MorningList {
  /** ISO instant the list starts from. */
  since: string;
  questions: MorningQuestion[];
  emails: MorningEmailEntry[];
  /** Present (true) when the window held more changes than one read returns: the oldest may be missing. */
  truncated?: boolean;
}
