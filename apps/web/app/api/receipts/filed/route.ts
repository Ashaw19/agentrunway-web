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
import { loadFiledReceipts } from "@/lib/receipts/load-filed-receipts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const receipts = await loadFiledReceipts(auth.supabase, auth.user.id, atlanticYear());
  if (!receipts) return NextResponse.json({ error: "Couldn't load these receipts." }, { status: 500 });
  return NextResponse.json({ receipts }, { headers: { "Cache-Control": "private, no-store" } });
}
