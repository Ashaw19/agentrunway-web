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
 * (lib/mail/sync.ts). Writes are on for new mail: each understood message is
 * acted on (lib/mail/apply-message.ts), which writes timeline entries, notes,
 * tasks, new clients, closing-date changes, deal flags, filed documents and
 * receipt expenses, each recorded in the ai ledger. Only mail that arrived
 * after the sync began is acted on. A refreshed Outlook token is also saved.
 *
 * Then (lib/mail/drafts-alerts.ts) reply drafts are saved to Outlook Drafts
 * (never sent) and phone alerts are created, and removed when Andrew replies.
 * Nothing is ever sent.
 *
 * Always writes heartbeat cron:mail-sync (routine-heartbeats, 00191): "error"
 * when a token failed or the run had errors and stored and understood nothing
 * (mailSyncOutcome), or when documents failed to read and none was read, or
 * when drafts and alerts had errors and made no draft, alert or clear
 * (draftsAlertsAllFailed); else "ok", with the counts as the note.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeHeartbeat } from "@/lib/cron/heartbeat";
import { getValidMicrosoftToken } from "@/lib/microsoft/token-manager";
import { deltaPage, getAttachmentBytes, listAttachments } from "@/lib/microsoft/mail-client";
import { understandMessage } from "@/lib/mail/understanding";
import { applyMessage } from "@/lib/mail/apply-message";
import { applyReceipt } from "@/lib/mail/apply-receipt";
import { readDealDocument } from "@/lib/deals/document-reader";
import { runDocumentReading, supabaseDownload } from "@/lib/deals/read-documents";
import { sendConditionAlerts } from "@/lib/deals/condition-alerts";
import { createAlert, deleteAlert } from "@/lib/microsoft/alert-calendar";
import { createReplyDraft, findDraftInConversation } from "@/lib/microsoft/mail-client";
import { runDraftsAndAlerts } from "@/lib/mail/drafts-alerts";
import { apnsKeyFromEnv } from "@/lib/push/apns";
import { fileMissingReceipts } from "@/lib/mail/receipt-catchup";
import { syncBookedShowings } from "@/lib/mail/booked-showings";
import { draftsAlertsAllFailed, draftsAlertsNote } from "@/lib/mail/drafts-alerts-note";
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
        apply: async (row, understanding, { userId, ownAddresses, accessToken }) => {
          await applyMessage(
            { admin: db, graph: { getAttachmentBytes }, accessToken, now: () => new Date(), applyReceipt },
            { userId, ownAddresses, message: row, understanding },
          );
        },
        tokenFor,
      },
      { deadlineMs },
    );

    // After the mail run, with what is left of the budget. A failure in any
    // step goes in the note; the outcome turns "error" only when documents
    // failed to read and none was read, or drafts and alerts all failed.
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

    let receiptsNote = "";
    try {
      const filed = await fileMissingReceipts(
        { admin: db, tokenForUser, graph: { getAttachmentBytes }, now: () => new Date() },
        { deadlineMs },
      );
      if (filed.filed || filed.attached || filed.errors) {
        receiptsNote = `, ${filed.filed + filed.attached} receipt files${filed.errors ? `, ${filed.errors} receipt file errors` : ""}`;
      }
    } catch (err) {
      console.error("[mail-sync] receipt filing failed:", err instanceof Error ? err.message : "unknown");
      receiptsNote = ", receipt filing failed";
    }

    // Before the alerts: a confirmation's push carries its showing to the phone.
    let showingsNote = "";
    try {
      const showings = await syncBookedShowings(db);
      if (showings) showingsNote = `, ${showings} booked showings on file`;
    } catch (err) {
      console.error("[mail-sync] booked showings failed:", err instanceof Error ? err.message : "unknown");
      showingsNote = ", booked showings failed";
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

    let draftsNote: string;
    let draftsAllFailed = false;
    try {
      const da = await runDraftsAndAlerts(
        {
          admin: db,
          now: () => new Date(),
          tokenForUser,
          graph: { createReplyDraft, findDraftInConversation, createAlert, deleteAlert },
          push: (() => {
            const key = apnsKeyFromEnv();
            return key ? { key } : null;
          })(),
        },
        { deadlineMs },
      );
      draftsNote = draftsAlertsNote(da);
      draftsAllFailed = draftsAlertsAllFailed(da);
    } catch (err) {
      console.error("[mail-sync] drafts and alerts failed:", err instanceof Error ? err.message : "unknown");
      draftsNote = draftsAlertsNote(null);
    }

    const note =
      `${result.partial ? "partial: " : ""}${result.users} accounts, ${result.stored} stored, ` +
      `${result.skipped} skipped, ${result.understood} understood, ${result.errors} errors` +
      `, ${result.applied} applied${result.applyErrors ? `, ${result.applyErrors} apply errors` : ""}` +
      `${result.tokenFailures ? `, ${result.tokenFailures} token failures` : ""}` +
      `${result.capped ? `, ${result.capped} at daily cap` : ""}` +
      docsNote +
      receiptsNote +
      showingsNote +
      alertsNote +
      draftsNote;
    const outcome = docsAllFailed || draftsAllFailed ? "error" : mailSyncOutcome(result);
    await writeHeartbeat(ROUTINE_ID, outcome, note, db);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[mail-sync] run failed:", message);
    await writeHeartbeat(ROUTINE_ID, "error", message, admin);
    return NextResponse.json({ ok: false, error: "Mail sync failed" }, { status: 500 });
  }
}
