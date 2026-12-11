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
 * Returns 200 { ok: true, settled } (the receipts answered, this one
 * included); 400 on a bad body, a business answer with no category, or a
 * receipt with no readable total; 401 signed out; 404 { ok: false, error }
 * when the receipt isn't found or was already answered. The work is
 * lib/mail/receipt-answer.ts, on the admin client scoped by the user's id
 * (mail_receipts, vendor_rules and assistant_alerts are server-only).
 *
 * The Outlook token (for the receipt attachment and for removing the phone
 * alert) is read from email_connections; a refreshed token is saved. With
 * no connection the answer still saves.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";
import { getValidMicrosoftToken, type MicrosoftConnection } from "@/lib/microsoft/token-manager";
import { deleteAlert } from "@/lib/microsoft/alert-calendar";
import { getAttachmentBytes } from "@/lib/microsoft/mail-client";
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
    const tokenForUser = async (id: string): Promise<string | null> => {
      const { data: conn, error } = await admin
        .from("email_connections")
        .select("id, access_token_enc, refresh_token_enc, expires_at")
        .eq("user_id", id)
        .eq("provider", "microsoft")
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(`email_connections read failed: ${error.code ?? "refused"}`);
      if (!conn) return null;
      const result = await getValidMicrosoftToken(conn as unknown as MicrosoftConnection);
      if (result.refreshed) {
        const update: Record<string, string> = {
          access_token_enc: result.newAccessTokenEnc!,
          expires_at: result.newExpiresAt!.toISOString(),
          updated_at: new Date().toISOString(),
        };
        if (result.newRefreshTokenEnc) update.refresh_token_enc = result.newRefreshTokenEnc;
        const { error: saveError } = await admin.from("email_connections").update(update).eq("id", conn.id).eq("user_id", id);
        if (saveError) console.error(`[receipt-answer] saving refreshed token for ${conn.id} failed:`, saveError.code ?? "");
      }
      return result.accessToken;
    };

    const result = await answerReceipt(
      { admin, userId, now: () => new Date(), tokenForUser, deleteAlert, graph: { getAttachmentBytes } },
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
