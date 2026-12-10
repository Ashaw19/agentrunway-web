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
 * (mailSyncOutcome), or when documents failed to read and none was read;
 * else "ok", with the counts as the note.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeHeartbeat } from "@/lib/cron/heartbeat";
import { getValidMicrosoftToken } from "@/lib/microsoft/token-manager";
import { deltaPage, listAttachments } from "@/lib/microsoft/mail-client";
import { understandMessage } from "@/lib/mail/understanding";
import { readDealDocument } from "@/lib/deals/document-reader";
import { runDocumentReading, supabaseDownload } from "@/lib/deals/read-documents";
import { sendConditionAlerts } from "@/lib/deals/condition-alerts";
import { createAlert } from "@/lib/microsoft/alert-calendar";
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

    // After the mail run, with what is left of the budget. A failure in either
    // step goes in the note; the outcome turns "error" only when documents
    // failed to read and none was read.
    const tokenForUser = async (userId: string): Promise<string | null> => {
      const { data, error } = await db
        .from("email_connections")
        .select("id, user_id, email_address, access_token_enc, refresh_token_enc, expires_at")
        .eq("provider", "microsoft")
        .eq("user_id", userId)
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(`email_connections: ${error.message}`);
      return data ? tokenFor(data as MailSyncConnection) : null;
    };

    let docsNote = "";
    let docsAllFailed = false;
    try {
      const docs = await runDocumentReading(
        { admin: db, read: readDealDocument, download: supabaseDownload(db), now: () => new Date() },
        { deadlineMs },
      );
      docsNote = `, ${docs.read} docs read${docs.failed ? `, ${docs.failed} docs failed` : ""}`;
      docsAllFailed = docs.failed > 0 && docs.read === 0;
    } catch (err) {
      console.error("[mail-sync] document reading failed:", err instanceof Error ? err.message : "unknown");
      docsNote = ", document reading failed";
    }

    let alertsNote = "";
    try {
      const alerts = await sendConditionAlerts(
        { admin: db, now: () => new Date(), tokenForUser, createAlert },
        { deadlineMs },
      );
      alertsNote = `, ${alerts.sent} condition alerts${alerts.errors ? `, ${alerts.errors} alert errors` : ""}`;
    } catch (err) {
      console.error("[mail-sync] condition alerts failed:", err instanceof Error ? err.message : "unknown");
      alertsNote = ", condition alerts failed";
    }

    const note =
      `${result.partial ? "partial: " : ""}${result.users} accounts, ${result.stored} stored, ` +
      `${result.skipped} skipped, ${result.understood} understood, ${result.errors} errors` +
      `${result.tokenFailures ? `, ${result.tokenFailures} token failures` : ""}` +
      `${result.capped ? `, ${result.capped} at daily cap` : ""}` +
      docsNote +
      alertsNote;
    const outcome = docsAllFailed ? "error" : mailSyncOutcome(result);
    await writeHeartbeat(ROUTINE_ID, outcome, note, db);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[mail-sync] run failed:", message);
    await writeHeartbeat(ROUTINE_ID, "error", message, admin);
    return NextResponse.json({ ok: false, error: "Mail sync failed" }, { status: 500 });
  }
}
