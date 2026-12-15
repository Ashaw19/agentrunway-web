/**
 * /api/push/devices: the iPhone app registers itself for push notifications.
 *
 * POST   { token: hex APNs device token, deviceName?: string }  signed in on this phone
 * DELETE { token }                                            signing out of this phone
 *
 * The user comes from the session (cookie or the phone's Bearer token), never
 * the body. Returns 200 { ok: true }; 400 bad body; 401 signed out; 429 rate
 * limited; 500 when the save failed. Logs carry the user id only, never the token.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { APNS_TOKEN_RE, registerPushDevice, removePushDevice } from "@/lib/push/devices";

export const runtime = "nodejs";

const Token = z.string().trim().toLowerCase().regex(APNS_TOKEN_RE);
const PostBody = z.object({ token: Token, deviceName: z.string().trim().max(100).optional().nullable() });
const DeleteBody = z.object({ token: Token });

type Parsed<T> = { ok: true; data: T } | { ok: false; res: NextResponse };

async function begin<T>(req: Request, schema: z.ZodType<T>): Promise<Parsed<T> & { userId?: string }> {
  const auth = await getRequestUser(req);
  if (!auth) return { ok: false, res: NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 }) };
  const rl = await checkRateLimit(auth.user.id, "push_devices", 30, 60);
  if (!rl.allowed) {
    return {
      ok: false,
      res: NextResponse.json({ ok: false, error: "Too many requests." }, { status: 429, headers: rateLimitHeaders(rl) }),
    };
  }
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { ok: false, res: NextResponse.json({ ok: false, error: "Invalid request body" }, { status: 400 }) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, res: NextResponse.json({ ok: false, error: "Invalid request body" }, { status: 400 }) };
  return { ok: true, data: parsed.data, userId: auth.user.id };
}

export async function POST(req: Request): Promise<NextResponse> {
  const r = await begin(req, PostBody);
  if (!r.ok) return r.res;
  try {
    await registerPushDevice(createAdminClient(), r.userId!, { token: r.data.token, deviceName: r.data.deviceName ?? null });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[push/devices] register failed for", r.userId, (err as { status?: unknown }).status ?? "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't turn on notifications. Try again." }, { status: 500 });
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  const r = await begin(req, DeleteBody);
  if (!r.ok) return r.res;
  try {
    await removePushDevice(createAdminClient(), r.userId!, r.data.token);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[push/devices] remove failed for", r.userId, (err as { status?: unknown }).status ?? "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't turn off notifications. Try again." }, { status: 500 });
  }
}
