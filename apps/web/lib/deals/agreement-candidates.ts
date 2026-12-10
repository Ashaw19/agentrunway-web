/**
 * The one rule for which documents on a deal file take part in choosing its
 * governing agreement, and how each is seen. A leaf module: the read queue
 * (read-documents.ts), the deal file view and the condition alerts all use it,
 * so they always agree.
 */
import { OTHER_DOC_TYPE } from "@agent-runway/core/lib/deal-documents/checklist";
import type { DealDocument } from "@agent-runway/core/types/database";
import type { AgreementCandidate } from "./governing-agreement";

/** The deal document columns the candidates need. */
export type CandidateDocument = Pick<
  DealDocument,
  "id" | "doc_type" | "doc_type_source" | "doc_date" | "received_at" | "reading" | "read_status"
>;

/** The columns to select to build candidates. */
export const CANDIDATE_COLUMNS = "id, read_status, doc_type, doc_type_source, doc_date, reading, received_at";

/**
 * What a document is for its conditions: the type the agent chose when they
 * chose one, else the type the model read, except that a reading of "other"
 * leaves the type the document was filed with (it never retypes to other).
 */
export function effectiveDocType(
  doc: Pick<DealDocument, "doc_type" | "doc_type_source">,
  readType: unknown,
): string {
  if (doc.doc_type_source === "user") return doc.doc_type;
  return typeof readType === "string" && readType !== OTHER_DOC_TYPE ? readType : doc.doc_type;
}

export const isoDateOrNull = (v: unknown): string | null =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;

/**
 * Whether a document counts: it was read, or a later re-read failed and it
 * kept the reading it had. A pending document waits; it never counts.
 */
export function countsForAgreement(d: Pick<DealDocument, "read_status" | "reading">): boolean {
  return d.read_status === "read" || (d.read_status === "failed" && d.reading !== null && d.reading !== undefined);
}

/** The deal document columns the hold check needs. */
export type HoldDocument = Pick<DealDocument, "doc_type" | "doc_type_source" | "read_status" | "reading">;

/**
 * An APS or an amendment whose stored reading is out of date: it was read
 * before and now waits to be read again (pending), or its reading is from
 * before coSigned (00206), whether read or failed. Until it is read again
 * the file is held: the read queue writes no conditions, the deal file shows
 * the conditions it has, and alerts go out as before 00206.
 */
export function waitingToBeRead(d: HoldDocument): boolean {
  const reading = d.reading;
  if (reading === null || reading === undefined) return false;
  const type = effectiveDocType(d, reading.docType);
  if (type !== "aps" && type !== "amendment") return false;
  if (d.read_status === "pending") return true;
  return (d.read_status === "read" || d.read_status === "failed") && !("coSigned" in reading);
}

/** Whether a deal file is held: any of its documents waits to be read again. */
export function fileHeld(docs: HoldDocument[]): boolean {
  return docs.some(waitingToBeRead);
}

/** The governing choice's view of a document. A reading without coSigned (an older one) is unsigned. */
export function agreementCandidate(d: CandidateDocument): AgreementCandidate {
  return {
    documentId: d.id,
    type: effectiveDocType(d, d.reading?.docType),
    coSigned: d.reading?.coSigned === true,
    acceptanceDate: isoDateOrNull(d.reading?.acceptanceDate),
    docDate: isoDateOrNull(d.doc_date),
    receivedAt: d.received_at,
  };
}

/** One candidate per document that counts. */
export function agreementCandidates(docs: CandidateDocument[]): AgreementCandidate[] {
  return docs.filter(countsForAgreement).map(agreementCandidate);
}
