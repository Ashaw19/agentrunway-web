/**
 * What the deal documents sheet says about conditions and document reading,
 * as plain strings. Pure, so it is tested without a DOM.
 */
import { docTypeLabel } from "@agent-runway/core/lib/deal-documents/checklist";
import type { ConditionRow } from "@agent-runway/core/lib/deal-documents/conditions";
import type { DealDocument } from "@agent-runway/core/types/database";
import { countsForAgreement, effectiveDocType, fileHeld } from "@/lib/deals/agreement-candidates";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-12" -> "12 Mar 2026", from the string parts only. Null when it is not a date. */
export function shortDate(day: string | null): string | null {
  const m = day ? /^(\d{4})-(\d{2})-(\d{2})/.exec(day) : null;
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : null;
}

/** "Open", "Fulfilled 12 Mar 2026" or "Waived 12 Mar 2026". */
export function conditionStatusChip(row: ConditionRow): string {
  if (row.status === "open") return "Open";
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
