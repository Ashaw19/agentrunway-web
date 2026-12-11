/**
 * When a receipt question is still Andrew's to answer. An answer first claims
 * the row (decided_by 'andrew' while the decision is still 'ask') and then
 * settles it within seconds. A claim older than 2 minutes was left behind by
 * an answer that died part way (a timeout, a crash), so the question counts
 * as open again: in the answer itself, in the "always" sweep of the vendor's
 * other questions, and in the morning list. mail_receipts.updated_at (moved
 * by its trigger on every update) dates the claim. Pure.
 */

export const CLAIM_STALE_MS = 2 * 60 * 1000;

export interface ReceiptClaimState {
  decision?: unknown;
  decided_by?: unknown;
  updated_at?: unknown;
}

/** A claim by Andrew left long enough ago that no answer is still working on it. */
export function isStaleClaim(row: ReceiptClaimState, now: Date): boolean {
  if (row.decision !== "ask" || row.decided_by !== "andrew") return false;
  const t = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
  return Number.isFinite(t) && now.getTime() - t > CLAIM_STALE_MS;
}

/** Still Andrew's to answer: the assistant asked, and no answer is under way or done. */
export function isOpenReceipt(row: ReceiptClaimState, now: Date): boolean {
  return row.decision === "ask" && (row.decided_by !== "andrew" || isStaleClaim(row, now));
}
