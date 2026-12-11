/**
 * The receipt files Agent Runway keeps for the user (filed_receipts, 00212):
 * last year and this one, newest first, each with a signed link to its file
 * (one hour) and the recurring expense that counts it, if any. Shared by
 * GET /api/receipts/filed and the getFiledReceipts tool (Flight Crew, Duet).
 * Reads on the caller's own client (RLS). Null when the read fails.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isCountedIn, type FiledReceiptView } from "@/lib/receipts/filed-receipts";

const LIMIT = 500;
export const FILED_RECEIPT_URL_SECONDS = 60 * 60;

export async function loadFiledReceipts(
  supabase: SupabaseClient,
  userId: string,
  year: number,
): Promise<FiledReceiptView[] | null> {
  const { data, error } = await supabase
    .from("filed_receipts")
    .select("id, vendor, receipt_date, total, counted_in, recurring_expense_id, file_path")
    .eq("user_id", userId)
    .or(`receipt_date.gte.${year - 1}-01-01,receipt_date.is.null`)
    .order("receipt_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(LIMIT);
  if (error) {
    console.error("[receipts/filed] read failed for", userId, error.code ?? "");
    return null;
  }
  const rows = (data ?? []) as Array<Record<string, unknown>>;

  const recurringIds = [...new Set(rows.map((r) => r.recurring_expense_id).filter((v): v is string => typeof v === "string"))];
  const names = new Map<string, string>();
  if (recurringIds.length > 0) {
    const { data: recurring } = await supabase.from("recurring_expenses").select("id, name").eq("user_id", userId).in("id", recurringIds);
    for (const r of (recurring ?? []) as Array<{ id: string; name: string | null }>) if (r.name) names.set(r.id, r.name);
  }

  const paths = rows.map((r) => r.file_path).filter((p): p is string => typeof p === "string" && p.length > 0);
  const urls = new Map<string, string>();
  if (paths.length > 0) {
    const { data: signed } = await supabase.storage.from("receipts").createSignedUrls(paths, FILED_RECEIPT_URL_SECONDS);
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }

  return rows.map((r) => ({
    id: String(r.id),
    vendor: String(r.vendor ?? ""),
    receiptDate: typeof r.receipt_date === "string" ? r.receipt_date : null,
    total: r.total == null ? null : Number(r.total),
    countedIn: isCountedIn(r.counted_in) ? r.counted_in : "not_added",
    recurringName: typeof r.recurring_expense_id === "string" ? names.get(r.recurring_expense_id) ?? null : null,
    fileUrl: typeof r.file_path === "string" ? urls.get(r.file_path) ?? null : null,
  }));
}
