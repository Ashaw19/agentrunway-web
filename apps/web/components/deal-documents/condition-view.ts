/**
 * What the deal documents sheet says about conditions and document reading,
 * as plain strings. Pure, so it is tested without a DOM.
 */
import { docTypeLabel } from "@agent-runway/core/lib/deal-documents/checklist";
import type { ConditionRow } from "@agent-runway/core/lib/deal-documents/conditions";
import type { DealDocument } from "@agent-runway/core/types/database";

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

/** Under a document's name: "Reading…" while it waits, else its one-line summary, else nothing. */
export function documentNote(d: Pick<DealDocument, "read_status" | "summary">): string | null {
  if (d.read_status === "pending") return "Reading…";
  return d.summary?.trim() ? d.summary : null;
}
