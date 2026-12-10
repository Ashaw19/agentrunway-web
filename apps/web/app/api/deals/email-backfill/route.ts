/**
 * POST /api/deals/email-backfill
 *
 * "Find documents in my email" on a deal's documents sheet. Body:
 * `{ pipelineDealId }` or `{ transactionId }` (exactly one uuid). Searches the
 * signed-in user's Outlook for the deal's address and files what it finds on
 * that deal only (lib/mail/deal-backfill.ts). Returns the summary counts.
 *
 * The user comes from the server client and the deal is read through it, so
 * RLS proves the deal is theirs. The Microsoft connection is read with the
 * admin client filtered by that user id; a refreshed token is saved as the
 * mail-sync cron does. Nothing is sent.
 */

import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getValidMicrosoftToken, type MicrosoftConnection } from "@/lib/microsoft/token-manager";
import { getAttachmentBytes, listAttachments, searchMessages } from "@/lib/microsoft/mail-client";
import { understandMessage } from "@/lib/mail/understanding";
import { runDealBackfill } from "@/lib/mail/deal-backfill";
import type { DealRef } from "@/lib/mail/triage";

export const runtime = "nodejs";
export const maxDuration = 300;

/** Stop starting new work after this, leaving time to answer. */
const RUN_BUDGET_MS = 240_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseRef(body: unknown): DealRef | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const p = b.pipelineDealId;
  const t = b.transactionId;
  const hasP = p !== undefined && p !== null;
  const hasT = t !== undefined && t !== null;
  if (hasP === hasT) return null;
  if (hasP) return typeof p === "string" && UUID.test(p) ? { pipelineDealId: p } : null;
  return typeof t === "string" && UUID.test(t) ? { transactionId: t } : null;
}

export async function POST(req: NextRequest) {
  const deadlineMs = Date.now() + RUN_BUDGET_MS;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Send pipelineDealId or transactionId." }, { status: 400 });
  }
  const dealRef = parseRef(body);
  if (!dealRef) return NextResponse.json({ error: "Send pipelineDealId or transactionId." }, { status: 400 });

  try {
    // RLS: only the user's own deal comes back.
    const { data: deal, error: dealError } =
      "pipelineDealId" in dealRef
        ? await supabase.from("pipeline_deals").select("id").eq("id", dealRef.pipelineDealId).maybeSingle()
        : await supabase.from("transactions").select("id").eq("id", dealRef.transactionId).maybeSingle();
    if (dealError) throw new Error(`deal lookup: ${dealError.message}`);
    if (!deal) return NextResponse.json({ error: "Deal not found." }, { status: 404 });

    const admin = createAdminClient();
    const { data: conn, error: connError } = await admin
      .from("email_connections")
      .select("id, email_address, access_token_enc, refresh_token_enc, expires_at")
      .eq("user_id", user.id)
      .eq("provider", "microsoft")
      .maybeSingle();
    if (connError) throw new Error(`email_connections: ${connError.message}`);
    if (!conn) return NextResponse.json({ error: "Connect Outlook in Settings first." }, { status: 400 });

    const token = await getValidMicrosoftToken(conn as unknown as MicrosoftConnection);
    if (token.refreshed) {
      const update: Record<string, string> = {
        access_token_enc: token.newAccessTokenEnc!,
        expires_at: token.newExpiresAt!.toISOString(),
        updated_at: new Date().toISOString(),
      };
      if (token.newRefreshTokenEnc) update.refresh_token_enc = token.newRefreshTokenEnc;
      const { error } = await admin.from("email_connections").update(update).eq("id", conn.id);
      if (error) console.error(`[deal-backfill] saving refreshed token for ${conn.id} failed:`, error.code ?? "", error.message);
    }

    const ownAddresses = [(conn as { email_address: string | null }).email_address, user.email]
      .filter((a): a is string => !!a)
      .map((a) => a.trim().toLowerCase());

    const result = await runDealBackfill(
      {
        admin,
        graph: { searchMessages, listAttachments, getAttachmentBytes },
        understand: understandMessage,
        now: () => new Date(),
      },
      { userId: user.id, accessToken: token.accessToken, dealRef, ownAddresses, deadlineMs },
    );
    return NextResponse.json(result);
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    console.error("[deal-backfill] run failed:", status ?? "", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "Could not search your email. Try again in a minute." }, { status: 502 });
  }
}
