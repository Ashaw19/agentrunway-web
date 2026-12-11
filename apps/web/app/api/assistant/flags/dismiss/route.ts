/**
 * POST /api/assistant/flags/dismiss
 *
 * Dismisses one assistant flag from the morning list and removes its phone
 * alert. Body: { flagId: uuid }. The flag must belong to the signed-in user
 * (the user id never comes from the body). Returns 200 { ok: true }; 400 bad
 * body; 401 signed out; 404 { ok: false, error } when there is no such flag;
 * 429 rate limited.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { dismissFlagForUser } from "@/lib/mail/flag-dismiss";

export const runtime = "nodejs";

const Body = z.object({ flagId: z.string().uuid() });

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rl = await checkRateLimit(auth.user.id, "assistant_flag_dismiss", 120, 60);
  if (!rl.allowed) {
    return NextResponse.json({ ok: false, error: "Too many requests. Please wait before trying again." }, { status: 429, headers: rateLimitHeaders(rl) });
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request body" }, { status: 400 });
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Invalid request body" }, { status: 400 });

  try {
    const found = await dismissFlagForUser(createAdminClient(), auth.user.id, parsed.data.flagId);
    if (!found) return NextResponse.json({ ok: false, error: "That note is already gone." }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[flags/dismiss] failed for", auth.user.id, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't dismiss that. Try again." }, { status: 500 });
  }
}
