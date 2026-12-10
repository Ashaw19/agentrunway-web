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
