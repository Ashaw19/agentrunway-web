/**
 * POST /api/assistant/morning-list/done
 *
 * Andrew pressed "Done" on the morning list: user_settings.assistant_list_done_at
 * becomes now. The list covers the last 24 hours or everything since Done,
 * whichever starts EARLIER (never more than 7 days; see morning-list.ts), so
 * pressing Done hides nothing from the last 24 hours: it stops older changes
 * from carrying over to the next morning. The user id comes from the session
 * only. Returns 200 { ok: true }; 401 signed out; 429 rate limited.
 */
import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { markMorningListDone } from "@/lib/mail/morning-list-done";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = auth.user.id;

  const rl = await checkRateLimit(userId, "assistant_morning_list_done", 60, 60);
  if (!rl.allowed) {
    return NextResponse.json({ ok: false, error: "Too many requests. Please wait before trying again." }, { status: 429, headers: rateLimitHeaders(rl) });
  }
  try {
    await markMorningListDone(createAdminClient(), userId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[morning-list/done] failed for", userId, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't save that. Try again." }, { status: 500 });
  }
}
