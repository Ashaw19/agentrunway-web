/**
 * Receipts kept for the record (filed_receipts, 00212): emailed bills that are
 * not expenses because another entry already counts them (a recurring
 * expense, an expense already in Agent Runway), or no expense was made.
 * Shown on the web Expenses page and the phone's Expenses view, read from
 * GET /api/receipts/filed. No expense total ever reads them. Types only, so
 * the phone can share them.
 */

export type CountedIn = "recurring" | "already_in_ar" | "not_added";

export interface FiledReceiptView {
  id: string;
  vendor: string;
  receiptDate: string | null;
  total: number | null;
  countedIn: CountedIn;
  /** The recurring expense's name, when it is the one that counts this bill. */
  recurringName: string | null;
  /** A link to the file, good for an hour; null when no file was kept. */
  fileUrl: string | null;
}

export function isCountedIn(value: unknown): value is CountedIn {
  return value === "recurring" || value === "already_in_ar" || value === "not_added";
}
