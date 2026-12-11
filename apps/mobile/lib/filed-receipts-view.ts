/**
 * The phone's "Kept for your records" list (emailed receipts already counted,
 * never expenses): reading GET /api/receipts/filed's body, and the strings key
 * for why each one is not an expense. The phone's twin of web's
 * lib/receipts/filed-receipts.ts; wording lives in profile.json `filedReceipts`.
 */
import { isCountedIn, type FiledReceiptView } from "@agent-runway/core/lib/filed-receipts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function toFiled(v: unknown): FiledReceiptView | null {
  if (!isObj(v) || typeof v.id !== "string" || typeof v.vendor !== "string" || !isCountedIn(v.countedIn)) return null;
  return {
    id: v.id,
    vendor: v.vendor,
    receiptDate: typeof v.receiptDate === "string" ? v.receiptDate : null,
    total: typeof v.total === "number" && Number.isFinite(v.total) ? v.total : null,
    countedIn: v.countedIn,
    recurringName: typeof v.recurringName === "string" ? v.recurringName : null,
    fileUrl: typeof v.fileUrl === "string" && v.fileUrl.startsWith("https://") ? v.fileUrl : null,
  };
}

/** The route's body as rows; a row missing what the screen reads is left out. */
export function toFiledReceipts(body: unknown): FiledReceiptView[] {
  if (!isObj(body) || !Array.isArray(body.receipts)) return [];
  return body.receipts.map(toFiled).filter((r): r is FiledReceiptView => r !== null);
}

/** The profile.json key (and its options) saying why the receipt is not an expense. */
export function countedInKey(r: FiledReceiptView): { key: string; opts?: Record<string, string> } {
  if (r.countedIn === "recurring") {
    return r.recurringName ? { key: "filedReceipts.countedInNamed", opts: { name: r.recurringName } } : { key: "filedReceipts.countedInRecurring" };
  }
  if (r.countedIn === "already_in_ar") return { key: "filedReceipts.alreadyInAR" };
  return { key: "filedReceipts.notAdded" };
}
