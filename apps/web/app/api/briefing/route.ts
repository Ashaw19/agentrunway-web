/**
 * GET /api/briefing
 *
 * The morning briefing, built from the user's records on every request
 * (lib/crm/morning-briefing.ts). No AI writes it and nothing is cached.
 * Until 2026-12-22 a model wrote it overnight from a few counts and names,
 * and it invented priorities; the old precomputed_insights rows are unread.
 *
 * Auth required: the web session cookie, or the phone app's Bearer token
 * (lib/supabase/request-user.ts).
 */

import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { loadMorningBriefing } from "@/lib/crm/morning-briefing";
import { requirePro } from "@/lib/require-pro";

export const maxDuration = 30;

export async function GET(req: Request) {
  const auth = await getRequestUser(req);
  if (!auth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { user, supabase } = auth;

  const proCheck = await requirePro(supabase, user.id);
  if (!proCheck.allowed) return proCheck.response!;

  try {
    const now = new Date();
    const briefing = await loadMorningBriefing(supabase, user.id, now);
    return NextResponse.json(
      { briefing, generated_at: now.toISOString(), source: "records" },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[briefing] not built:", err);
    return NextResponse.json({ error: "Failed to build briefing" }, { status: 500 });
  }
}
