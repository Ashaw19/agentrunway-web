/**
 * POST /api/cron/mail-sync
 *
 * The 5-minute mail intake. Called by the Supabase pg_cron job
 * mail-sync-every-5-min (migration 00198), not by Vercel Cron, with the
 * Vault token in the x-mail-sync-token header. The token is checked inside
 * the database by fn_check_mail_sync_token (service role only).
 *
 * Pulls new Inbox and Sent Items mail for each Microsoft connection, stores
 * it, marks mail to skip and understands the oldest pending messages
 * (lib/mail/sync.ts). Writes off: nothing is sent and no record outside the
 * mail tables changes, except a refreshed Outlook token being saved.
 *
 * Always writes heartbeat cron:mail-sync (routine-heartbeats, 00191).
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeHeartbeat } from "@/lib/cron/heartbeat";
import {
  getValidMicrosoftToken,
  type MicrosoftConnection,
} from "@/lib/microsoft/token-manager";
import { deltaPage, listAttachments } from "@/lib/microsoft/mail-client";
import { understandMessage } from "@/lib/mail/understanding";
import { runMailSync, supabaseMailSyncDb, type MailSyncConnection } from "@/lib/mail/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

const ROUTINE_ID = "cron:mail-sync";

export async function POST(req: NextRequest) {
  const token = req.headers.get("x-mail-sync-token");
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createAdminClient();
  const { data: valid, error: tokenError } = await admin.rpc("fn_check_mail_sync_token", { p_token: token });
  if (tokenError || valid !== true) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const tokenFor = async (conn: MailSyncConnection): Promise<string> => {
      const result = await getValidMicrosoftToken(conn as unknown as MicrosoftConnection);
      if (result.refreshed) {
        const update: Record<string, string> = {
          access_token_enc: result.newAccessTokenEnc!,
          expires_at: result.newExpiresAt!.toISOString(),
          updated_at: new Date().toISOString(),
        };
        if (result.newRefreshTokenEnc) update.refresh_token_enc = result.newRefreshTokenEnc;
        await admin.from("email_connections").update(update).eq("id", conn.id);
      }
      return result.accessToken;
    };

    const result = await runMailSync({
      db: supabaseMailSyncDb(admin),
      now: () => new Date(),
      graph: { deltaPage, listAttachments },
      understand: understandMessage,
      tokenFor,
    });

    const note = `${result.users} accounts, ${result.stored} stored, ${result.skipped} skipped, ${result.understood} understood, ${result.errors} errors`;
    await writeHeartbeat(ROUTINE_ID, "ok", note, admin);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[mail-sync] run failed:", message);
    await writeHeartbeat(ROUTINE_ID, "error", message, admin);
    return NextResponse.json({ ok: false, error: "Mail sync failed" }, { status: 500 });
  }
}
