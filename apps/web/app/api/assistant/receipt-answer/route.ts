/**
 * POST /api/assistant/receipt-answer
 *
 * Andrew's answer to a receipt question from the email assistant: business or
 * personal, with "Always for this vendor" ticked by default. Called by the web
 * morning list (session cookie) and the phone (Bearer token), so it resolves
 * the user with getRequestUser; the user id never comes from the body.
 *
 * Body: { receiptId: uuid, decision: "business" | "personal" | "already_counted",
 *         always?: boolean (default true), categoryKey?: string,
 *         confirm?: boolean (Andrew said "Add it anyway") }
 * Returns 200 { ok: true, settled, expenseMade, noExpenseReason } (settled:
 * the receipts answered, this one included; expenseMade: an expense is there
 * for this receipt; noExpenseReason: why a business answer made none,
 * "duplicate" | "undone" | "no_total", else null); 409 { ok: false,
 * needsConfirm: true, reason } when the bill may already be in AR and confirm
 * was not true (nothing saved: ask, then send it again with confirm true);
 * 400 on a bad body or a business answer with no category; 401 signed out;
 * 404 { ok: false, error } when the receipt isn't found or was already
 * answered; 429 rate limited. The work is
 * lib/mail/receipt-answer.ts, on the admin client scoped by the user's id
 * (mail_receipts, vendor_rules and assistant_alerts are server-only).
 *
 * The Outlook token (for the receipt attachment and for removing the phone
 * alert) comes from outlookTokenForUser (email_connections, a refreshed
 * token saved), asked for only when needed. With no connection the answer
 * still saves.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { deleteAlert } from "@/lib/microsoft/alert-calendar";
import { getAttachmentBytes } from "@/lib/microsoft/mail-client";
import { outlookTokenForUser } from "@/lib/mail/outlook-token";
import { ALREADY_ANSWERED, RECEIPT_NOT_FOUND, answerReceipt } from "@/lib/mail/receipt-answer";

export const runtime = "nodejs";
/** An "always" answer can settle up to 25 other receipts, each with its attachment. */
export const maxDuration = 60;

const Body = z.object({
  receiptId: z.string().uuid(),
  decision: z.enum(["business", "personal", "already_counted"]),
  always: z.boolean().default(true),
  categoryKey: z.string().min(1).max(100).optional(),
  confirm: z.boolean().optional(),
});

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = auth.user.id;

  const rl = await checkRateLimit(userId, "assistant_receipt_answer", 120, 60);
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
  const { receiptId, decision, always, categoryKey, confirm } = parsed.data;

  try {
    const admin = createAdminClient();
    const tokenFor = outlookTokenForUser(admin, userId);

    const result = await answerReceipt(
      { admin, userId, tokenForUser: () => tokenFor(), deleteAlert, graph: { getAttachmentBytes } },
      { receiptId, decision, always, ...(categoryKey !== undefined ? { categoryKey } : {}), ...(confirm ? { confirm: true } : {}) },
    );
    if (result.ok) return NextResponse.json(result);
    if ("needsConfirm" in result) return NextResponse.json(result, { status: 409 });
    const status = result.error === RECEIPT_NOT_FOUND || result.error === ALREADY_ANSWERED ? 404 : 400;
    return NextResponse.json(result, { status });
  } catch (err) {
    console.error("[receipt-answer] failed for", receiptId, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't save that answer. Try again." }, { status: 500 });
  }
}
