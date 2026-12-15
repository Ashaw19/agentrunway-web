/**
 * POST /api/push/test: one test notification to the signed-in user's phones.
 * From the phone's notification settings, or the web while signed in.
 *
 * Returns 200 { ok: true, phones: n } when a phone took it; 409 { ok: false,
 * reason } when push isn't set up ("not_configured"), there is no phone
 * ("no_phone") or Apple refused every phone ("not_delivered"); 401 signed out;
 * 429 rate limited.
 */
import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { apnsKeyFromEnv } from "@/lib/push/apns";
import { activePushDevices } from "@/lib/push/devices";
import { sendPushToDevices } from "@/lib/push/deliver";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  const rl = await checkRateLimit(auth.user.id, "push_test", 5, 60);
  if (!rl.allowed) {
    return NextResponse.json({ ok: false, error: "Too many requests." }, { status: 429, headers: rateLimitHeaders(rl) });
  }
  const key = apnsKeyFromEnv();
  if (!key) return NextResponse.json({ ok: false, reason: "not_configured" }, { status: 409 });
  const admin = createAdminClient();
  try {
    const devices = await activePushDevices(admin, auth.user.id);
    if (!devices.length) return NextResponse.json({ ok: false, reason: "no_phone" }, { status: 409 });
    const outcome = await sendPushToDevices({ admin, key, now: () => new Date() }, devices, {
      title: "Agent Runway",
      body: "Notifications are on. Email alerts will show up here.",
      url: "https://agentrunway.ca/assistant",
    });
    if (outcome !== "sent") return NextResponse.json({ ok: false, reason: "not_delivered" }, { status: 409 });
    return NextResponse.json({ ok: true, phones: devices.length });
  } catch (err) {
    console.error("[push/test] failed for", auth.user.id, (err as { status?: unknown }).status ?? "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't send a test." }, { status: 500 });
  }
}
