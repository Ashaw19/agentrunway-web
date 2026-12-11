/**
 * POST /api/assistant/receipt-answer
 *
 * Andrew's answer to a receipt question from the email assistant: business or
 * personal, with "Always for this vendor" ticked by default. Called by the web
 * morning list (session cookie) and the phone (Bearer token), so it resolves
 * the user with getRequestUser; the user id never comes from the body.
 *
 * Body: { receiptId: uuid, decision: "business" | "personal",
 *         always?: boolean (default true), categoryKey?: string }
 * Returns 200 { ok: true, settled, expenseMade } (settled: the receipts
 * answered, this one included; expenseMade: an expense is there for this
 * receipt, false for Personal, a true duplicate already in AR, or one undone); 400 on a bad body, a business answer with no category, or a
 * receipt with no readable total; 401 signed out; 404 { ok: false, error }
 * when the receipt isn't found or was already answered. The work is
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
import { deleteAlert } from "@/lib/microsoft/alert-calendar";
import { getAttachmentBytes } from "@/lib/microsoft/mail-client";
import { outlookTokenForUser } from "@/lib/mail/outlook-token";
import { ALREADY_ANSWERED, RECEIPT_NOT_FOUND, answerReceipt } from "@/lib/mail/receipt-answer";

export const runtime = "nodejs";

const Body = z.object({
  receiptId: z.string().uuid(),
  decision: z.enum(["business", "personal"]),
  always: z.boolean().default(true),
  categoryKey: z.string().min(1).max(100).optional(),
});

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = auth.user.id;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request body" }, { status: 400 });
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Invalid request body" }, { status: 400 });
  const { receiptId, decision, always, categoryKey } = parsed.data;

  try {
    const admin = createAdminClient();
    const tokenFor = outlookTokenForUser(admin, userId);

    const result = await answerReceipt(
      { admin, userId, tokenForUser: () => tokenFor(), deleteAlert, graph: { getAttachmentBytes } },
      { receiptId, decision, always, ...(categoryKey !== undefined ? { categoryKey } : {}) },
    );
    if (result.ok) return NextResponse.json(result);
    const status = result.error === RECEIPT_NOT_FOUND || result.error === ALREADY_ANSWERED ? 404 : 400;
    return NextResponse.json(result, { status });
  } catch (err) {
    console.error("[receipt-answer] failed for", receiptId, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't save that answer. Try again." }, { status: 500 });
  }
}
