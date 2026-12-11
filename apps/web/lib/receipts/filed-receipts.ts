/**
 * Web wording for receipts kept for the record (types in core
 * lib/filed-receipts.ts; the phone's wording is in its own strings).
 */

import type { CountedIn } from "@agent-runway/core/lib/filed-receipts";

export { isCountedIn, type CountedIn, type FiledReceiptView } from "@agent-runway/core/lib/filed-receipts";

export const FILED_TITLE = "Kept for your records";
export const FILED_DESCRIPTION =
  "Receipts from your email that are kept here but not counted again as expenses, such as the bills your recurring expenses already count.";

/** Why the receipt is not an expense, in plain words. */
export function countedInText(countedIn: CountedIn, recurringName: string | null): string {
  if (countedIn === "recurring") return recurringName ? `Counted in your recurring expense ${recurringName}` : "Counted in your recurring expenses";
  if (countedIn === "already_in_ar") return "Already in Agent Runway";
  return "Not added as an expense: its total couldn't be read";
}
