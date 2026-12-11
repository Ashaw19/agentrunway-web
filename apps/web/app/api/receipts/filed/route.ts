/**
 * GET /api/receipts/filed
 *
 * The signed-in user's receipts kept for the record (filed_receipts), dated
 * this year or last or undated, newest first, at most 500, each with a link
 * to its file good for an hour and the name of the recurring expense that
 * counts it. Read through the user's own client, so RLS applies. Web
 * (Expenses page) and phone (Expenses view). 200 { receipts }; 401 signed out.
 */
import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { atlanticYear } from "@agent-runway/core/lib/local-date";
import { isCountedIn, type FiledReceiptView } from "@/lib/receipts/filed-receipts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIMIT = 500;
const URL_SECONDS = 60 * 60;

export async function GET(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { supabase, user } = auth;
  const year = atlanticYear();

  const { data, error } = await supabase
    .from("filed_receipts")
    .select("id, vendor, receipt_date, total, counted_in, recurring_expense_id, file_path")
    .eq("user_id", user.id)
    .or(`receipt_date.gte.${year - 1}-01-01,receipt_date.is.null`)
    .order("receipt_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(LIMIT);
  if (error) {
    console.error("[receipts/filed] read failed for", user.id, error.code ?? "");
    return NextResponse.json({ error: "Couldn't load these receipts." }, { status: 500 });
  }
  const rows = (data ?? []) as Array<Record<string, unknown>>;

  const recurringIds = [...new Set(rows.map((r) => r.recurring_expense_id).filter((v): v is string => typeof v === "string"))];
  const names = new Map<string, string>();
  if (recurringIds.length > 0) {
    const { data: recurring } = await supabase.from("recurring_expenses").select("id, name").eq("user_id", user.id).in("id", recurringIds);
    for (const r of (recurring ?? []) as Array<{ id: string; name: string | null }>) if (r.name) names.set(r.id, r.name);
  }

  const paths = rows.map((r) => r.file_path).filter((p): p is string => typeof p === "string" && p.length > 0);
  const urls = new Map<string, string>();
  if (paths.length > 0) {
    const { data: signed } = await supabase.storage.from("receipts").createSignedUrls(paths, URL_SECONDS);
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }

  const receipts: FiledReceiptView[] = rows.map((r) => ({
    id: String(r.id),
    vendor: String(r.vendor ?? ""),
    receiptDate: typeof r.receipt_date === "string" ? r.receipt_date : null,
    total: r.total == null ? null : Number(r.total),
    countedIn: isCountedIn(r.counted_in) ? r.counted_in : "not_added",
    recurringName: typeof r.recurring_expense_id === "string" ? names.get(r.recurring_expense_id) ?? null : null,
    fileUrl: typeof r.file_path === "string" ? urls.get(r.file_path) ?? null : null,
  }));
  return NextResponse.json({ receipts }, { headers: { "Cache-Control": "private, no-store" } });
}
