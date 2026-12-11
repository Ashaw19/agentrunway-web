/**
 * GET /api/assistant/morning-list
 *
 * "What I did since yesterday": the email assistant's list for the signed-in
 * user. Called by the web dashboard (session cookie) and the phone briefing
 * (Bearer token), so it resolves the user with getRequestUser. Built on the
 * admin client scoped by that user id (lib/mail/morning-list.ts).
 * Returns 200 MorningList (never cached); 401 signed out; 429 rate limited.
 */
import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { buildMorningList } from "@/lib/mail/morning-list";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const userId = auth.user.id;

  const rl = await checkRateLimit(userId, "assistant_morning_list", 60, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please wait before trying again." },
      { status: 429, headers: { ...rateLimitHeaders(rl), ...NO_STORE } },
    );
  }

  try {
    const list = await buildMorningList(createAdminClient(), userId, new Date());
    return NextResponse.json(list, { headers: NO_STORE });
  } catch (err) {
    console.error("[morning-list] failed for", userId, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ error: "Couldn't load the list. Try again." }, { status: 500, headers: NO_STORE });
  }
}
