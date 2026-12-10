/**
 * The governing choice's view of a deal file's read documents. Shared by the
 * deal file view and the condition alerts, so both agree with the read queue
 * (read-documents.ts), which builds the same candidates from the same fields.
 */
import type { DealDocument } from "@agent-runway/core/types/database";
import type { AgreementCandidate } from "./governing-agreement";
import { effectiveDocType } from "./read-documents";

/** The deal document columns the candidates need. */
export type CandidateDocument = Pick<
  DealDocument,
  "id" | "doc_type" | "doc_type_source" | "doc_date" | "received_at" | "reading"
>;

const isoDateOrNull = (v: unknown): string | null =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;

/**
 * One candidate per document: the effective type (the one Andrew set, else
 * the one read), and the reading's co-signed flag and acceptance date. A
 * reading without coSigned (an older one) is unsigned. Pass read documents only.
 */
export function agreementCandidates(docs: CandidateDocument[]): AgreementCandidate[] {
  return docs.map((d) => ({
    documentId: d.id,
    type: effectiveDocType(d, d.reading?.docType),
    coSigned: d.reading?.coSigned === true,
    acceptanceDate: isoDateOrNull(d.reading?.acceptanceDate),
    docDate: isoDateOrNull(d.doc_date),
    receivedAt: d.received_at,
  }));
}
