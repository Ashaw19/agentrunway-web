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
 * Always writes heartbeat cron:mail-sync (routine-heartbeats, 00191): "error"
 * when a token failed or the run had errors and stored and understood nothing
 * (mailSyncOutcome), else "ok", with the counts as the note.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeHeartbeat } from "@/lib/cron/heartbeat";
import { getValidMicrosoftToken } from "@/lib/microsoft/token-manager";
import { deltaPage, listAttachments } from "@/lib/microsoft/mail-client";
import { understandMessage } from "@/lib/mail/understanding";
import { mailSyncOutcome, runMailSync, supabaseMailSyncDb, type MailSyncConnection } from "@/lib/mail/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

const ROUTINE_ID = "cron:mail-sync";
/** Stop starting new work after this, leaving time to save and beat. */
const RUN_BUDGET_MS = 240_000;

export async function POST(req: NextRequest) {
  const token = req.headers.get("x-mail-sync-token");
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const deadlineMs = Date.now() + RUN_BUDGET_MS;
  let admin: ReturnType<typeof createAdminClient> | undefined;
  try {
    admin = createAdminClient();
    const db = admin;
    const { data: valid, error: tokenError } = await db.rpc("fn_check_mail_sync_token", { p_token: token });
    if (tokenError) throw new Error(`token check failed: ${tokenError.message}`);
    if (valid !== true) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tokenFor = async (conn: MailSyncConnection): Promise<string> => {
      const result = await getValidMicrosoftToken(conn);
      if (result.refreshed) {
        const update: Record<string, string> = {
          access_token_enc: result.newAccessTokenEnc!,
          expires_at: result.newExpiresAt!.toISOString(),
          updated_at: new Date().toISOString(),
        };
        if (result.newRefreshTokenEnc) update.refresh_token_enc = result.newRefreshTokenEnc;
        const { error } = await db.from("email_connections").update(update).eq("id", conn.id);
        if (error) console.error(`[mail-sync] saving refreshed token for ${conn.id} failed:`, error.code ?? "", error.message);
      }
      return result.accessToken;
    };

    const result = await runMailSync(
      {
        db: supabaseMailSyncDb(db),
        now: () => new Date(),
        graph: { deltaPage, listAttachments },
        understand: understandMessage,
        tokenFor,
      },
      { deadlineMs },
    );

    const note =
      `${result.partial ? "partial: " : ""}${result.users} accounts, ${result.stored} stored, ` +
      `${result.skipped} skipped, ${result.understood} understood, ${result.errors} errors` +
      `${result.tokenFailures ? `, ${result.tokenFailures} token failures` : ""}` +
      `${result.capped ? `, ${result.capped} at daily cap` : ""}`;
    await writeHeartbeat(ROUTINE_ID, mailSyncOutcome(result), note, db);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[mail-sync] run failed:", message);
    await writeHeartbeat(ROUTINE_ID, "error", message, admin);
    return NextResponse.json({ ok: false, error: "Mail sync failed" }, { status: 500 });
  }
}
