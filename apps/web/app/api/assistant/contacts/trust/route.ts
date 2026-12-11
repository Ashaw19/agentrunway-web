/**
 * POST /api/assistant/contacts/trust
 *
 * Andrew's answer to "Let <person> update closing dates?" on the morning list
 * (web and phone). Body: { contactId: uuid, trust: boolean }. The person must
 * belong to the signed-in user (the user id never comes from the body).
 * Returns 200 { ok: true } (also when it was already answered); 400 bad body;
 * 401 signed out; 404 { ok: false, error } when the person is gone; 429 rate
 * limited.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { answerContactTrust } from "@/lib/mail/contact-trust";

export const runtime = "nodejs";

const Body = z.object({ contactId: z.string().uuid(), trust: z.boolean() });

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rl = await checkRateLimit(auth.user.id, "assistant_contact_trust", 120, 60);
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
    const result = await answerContactTrust(createAdminClient(), auth.user.id, parsed.data.contactId, parsed.data.trust);
    if (result === "gone") return NextResponse.json({ ok: false, error: "That person is no longer saved." }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[contacts/trust] failed for", auth.user.id, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't save that answer. Try again." }, { status: 500 });
  }
}
