/**
 * What the deal documents sheet says about conditions and document reading,
 * as plain strings. Pure, so it is tested without a DOM.
 */
import { docTypeLabel } from "@agent-runway/core/lib/deal-documents/checklist";
import { CONDITION_KIND_LABELS, type ConditionRow } from "@agent-runway/core/lib/deal-documents/conditions";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import type { DealConditionKind, DealDocument } from "@agent-runway/core/types/database";
import { countsForAgreement, effectiveDocType, fileHeld } from "@/lib/deals/agreement-candidates";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-12" -> "12 Mar 2026", from the string parts only. Null when it is not a date. */
export function shortDate(day: string | null): string | null {
  const m = day ? /^(\d{4})-(\d{2})-(\d{2})/.exec(day) : null;
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : null;
}

export const CHECK_BY_HAND = "Check by hand";

/**
 * "Open", "Check by hand", "Fulfilled 12 Mar 2026" or "Waived 12 Mar 2026".
 * An open condition reads "Check by hand" while an email says it is met and
 * no signed form is on file: the email is not the form, so it stays open.
 */
export function conditionStatusChip(row: ConditionRow, emailSaysMet = false): string {
  if (row.status === "open") return emailSaysMet ? CHECK_BY_HAND : "Open";
  const word = row.status === "fulfilled" ? "Fulfilled" : "Waived";
  const on = shortDate(row.condition.satisfied_on);
  return on ? `${word} ${on}` : word;
}

/** "Home inspection: on file", or null when the condition has no supporting document. */
export function supportingLine(row: ConditionRow): string | null {
  if (!row.supportingDocType) return null;
  return `${docTypeLabel(row.supportingDocType)}: ${row.supportingPresent ? "on file" : "missing"}`;
}

export const READING_APS_LINE =
  "Reading the Agreement of Purchase and Sale. Conditions appear here in a few minutes.";

/** The "still reading the APS" line, or null once conditions are in or no APS is waiting. */
export function apsReadingLine(apsRead: boolean, documents: DealDocument[]): string | null {
  if (apsRead) return null;
  return documents.some((d) => d.doc_type === "aps" && d.read_status === "pending") ? READING_APS_LINE : null;
}

/** The Conditions folder's header: which agreement the conditions come from. */
export function governingHeading(governing: { acceptanceDate: string | null }): string {
  const on = shortDate(governing.acceptanceDate);
  return on ? `Conditions from the agreement accepted ${on}` : "Conditions from the signed agreement";
}

export const NO_SIGNED_APS_LINE = "No signed Agreement of Purchase and Sale on file yet.";

/**
 * Shown when no signed agreement governs but an Agreement of Purchase and
 * Sale has been read. Not while the file is held (an agreement waits to be
 * read again): the conditions on file still show.
 */
export function noSignedApsLine(governing: object | null, documents: DealDocument[]): string | null {
  if (governing || fileHeld(documents)) return null;
  return documents.some((d) => countsForAgreement(d) && effectiveDocType(d, d.reading?.docType) === "aps") ? NO_SIGNED_APS_LINE : null;
}

/** Under a document's name: "Reading…" while it waits, else its one-line summary, else nothing. */
export function documentNote(d: Pick<DealDocument, "read_status" | "summary">): string | null {
  if (d.read_status === "pending") return "Reading…";
  return d.summary?.trim() ? d.summary : null;
}

export type ConditionCardLayout = {
  /** Conditions-folder checklist items the cards already cover. */
  hiddenItemIds: Set<string>;
  /** Documents shown inside each condition card, by condition id. */
  docsByCondition: Map<string, DealDocument[]>;
  /** Ids of documents that appear in a card, so they are not listed again. */
  claimedDocIds: Set<string>;
};

/**
 * With conditions read, a condition card is the one place for its supporting
 * document type, and for the fulfillment or waiver document that satisfied it.
 * A document type shared by two conditions sits in the first card only.
 */
export function conditionCardLayout(rows: ConditionRow[], documents: DealDocument[]): ConditionCardLayout {
  const hiddenItemIds = new Set<string>();
  const docsByCondition = new Map<string, DealDocument[]>();
  const claimedDocIds = new Set<string>();
  const typeOwner = new Map<string, string>();
  for (const r of rows) {
    if (r.supportingDocType) {
      hiddenItemIds.add(r.supportingDocType);
      if (!typeOwner.has(r.supportingDocType)) typeOwner.set(r.supportingDocType, r.condition.id);
    }
  }
  for (const r of rows) {
    const mine = documents.filter(
      (d) =>
        (r.supportingDocType !== null &&
          d.doc_type === r.supportingDocType &&
          typeOwner.get(r.supportingDocType) === r.condition.id) ||
        (d.doc_type === "fulfillment_waiver" &&
          r.condition.satisfied_by_document_id !== null &&
          d.id === r.condition.satisfied_by_document_id &&
          !claimedDocIds.has(d.id)),
    );
    docsByCondition.set(r.condition.id, mine);
    for (const d of mine) claimedDocIds.add(d.id);
  }
  return { hiddenItemIds, docsByCondition, claimedDocIds };
}

/**
 * An open "condition_email" note on a deal file: an email said a condition
 * was fulfilled or waived while no signed form was on file (apply-plan.ts).
 */
export type ConditionEmailFlag = {
  id: string;
  /** details.kind, details.value and details.quote of the assistant flag. */
  kind: "condition_fulfilled" | "condition_waived";
  value: string;
  quote: string;
  fromName: string | null;
  fromAddress: string | null;
  /** When the email arrived (UTC timestamp), or null when the email row is gone. */
  receivedAt: string | null;
  subject: string | null;
};

export type ConditionEmailNote = {
  flagId: string;
  /** "Email from Jane Roy, 12 Mar 2026, says it is fulfilled:" */
  lead: string;
  /** The sentence from the email. */
  quote: string;
  /** "No signed Fulfillment on file yet." */
  missing: string;
  subject: string | null;
};

/** Words in an email that point at one kind of condition. Lower case. */
const KIND_WORDS: Record<DealConditionKind, string[]> = {
  inspection: ["home inspection", "building inspection", "property inspection"],
  financing: ["financing", "mortgage", "finance"],
  insurance: ["insurance"],
  appraisal: ["apprais"],
  water: ["water"],
  septic: ["septic"],
  wett: ["wett"],
  radon: ["radon"],
  condo_documents: ["condo", "estoppel", "townhouse"],
  survey: ["survey"],
  lawyer_review: ["lawyer", "solicitor"],
  sale_of_buyer_property: ["sale of"],
  other: [],
};

function saysAbout(text: string, row: ConditionRow): boolean {
  const label = row.condition.label.trim().toLowerCase();
  if (label && text.includes(label)) return true;
  if (text.includes(CONDITION_KIND_LABELS[row.condition.kind].toLowerCase())) return true;
  return KIND_WORDS[row.condition.kind].some((w) => text.includes(w));
}

function noteFor(f: ConditionEmailFlag): ConditionEmailNote {
  const who = f.fromName?.trim() || f.fromAddress?.trim() || null;
  // The day prints in Atlantic time: the database holds UTC.
  const on = f.receivedAt && !Number.isNaN(Date.parse(f.receivedAt)) ? shortDate(atlanticISODate(new Date(f.receivedAt))) : null;
  const word = f.kind === "condition_fulfilled" ? "fulfilled" : "waived";
  return {
    flagId: f.id,
    lead: `${who ? `Email from ${who}` : "An email"}${on ? `, ${on},` : ""} says it is ${word}:`,
    quote: f.quote.trim() || f.value.trim(),
    missing: `No signed ${f.kind === "condition_fulfilled" ? "Fulfillment" : "Waiver"} on file yet.`,
    subject: f.subject?.trim() || null,
  };
}

/**
 * Puts each email note on the open condition it is about. An email that
 * points at exactly one open condition sits on that condition; one that
 * points at none, or at more than one, is listed above the cards as
 * unplaced, so no condition is marked on a guess. With no open condition
 * left there is nothing to check, and nothing shows.
 */
export function conditionEmailNotes(
  rows: ConditionRow[],
  flags: ConditionEmailFlag[],
): { byCondition: Map<string, ConditionEmailNote[]>; unplaced: ConditionEmailNote[] } {
  const byCondition = new Map<string, ConditionEmailNote[]>();
  const unplaced: ConditionEmailNote[] = [];
  const open = rows.filter((r) => r.status === "open");
  if (open.length === 0) return { byCondition, unplaced };
  for (const f of flags) {
    const text = `${f.value} ${f.quote}`.toLowerCase();
    const about = open.filter((r) => saysAbout(text, r));
    const note = noteFor(f);
    if (about.length === 1) {
      const id = about[0]!.condition.id;
      byCondition.set(id, [...(byCondition.get(id) ?? []), note]);
    } else {
      unplaced.push(note);
    }
  }
  return { byCondition, unplaced };
}
