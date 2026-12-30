/**
 * GET /api/cron/calendar-sync
 *
 * Bidirectional calendar sync for both Google and Outlook.
 *
 * Called by Vercel Cron (see vercel.json) once a day.
 * Protected by CRON_SECRET — unauthorized requests are rejected.
 *
 * Flow:
 *   1. Verify CRON_SECRET header
 *   2. Find all google_connections with calendar_sync_enabled = true → sync
 *   3. Find all email_connections (microsoft) with calendar_sync_enabled = true → sync
 *   4. Record the run: any failure is an "error" beat, so the daily routine
 *      check emails about it. A Google sign-in that has ended is not a
 *      failure of the run; it is counted as disconnected.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeHeartbeat } from "@/lib/cron/heartbeat";
import { syncUserCalendar } from "@/lib/actions/calendar-actions";
import { syncOutlookCalendar } from "@/lib/microsoft/calendar-sync";
import type { MicrosoftConnection } from "@/lib/microsoft/token-manager";

export const runtime = "nodejs";
export const maxDuration = 300; // 5 min — enough for ~100 users

export async function GET(req: NextRequest) {
  // ── Auth ─────────────────────────────────────────────────────────────────
  const secret =
    req.headers.get("authorization")?.replace("Bearer ", "") ??
    req.headers.get("x-cron-secret");

  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createAdminClient();

  // ── Google Calendar sync ──────────────────────────────────────────────────
  const { data: googleConns, error: gError } = await admin
    .from("google_connections")
    .select("user_id")
    .eq("calendar_sync_enabled", true);

  if (gError) {
    console.error("[calendar-sync cron] Failed to fetch Google connections:", gError);
  }

  // ── Outlook Calendar sync ─────────────────────────────────────────────────
  const { data: msConns, error: msError } = await admin
    .from("email_connections")
    .select("user_id, id, access_token_enc, refresh_token_enc, expires_at")
    .eq("provider", "microsoft")
    .eq("calendar_sync_enabled", true);

  if (msError) {
    console.error("[calendar-sync cron] Failed to fetch Microsoft connections:", msError);
  }

  if (gError || msError) {
    const why = [gError, msError].filter(Boolean).map((e) => e!.message).join("; ");
    await writeHeartbeat("cron:calendar-sync", "error", `connections read failed: ${why}`, admin);
    return NextResponse.json({ error: "Failed to read calendar connections" }, { status: 500 });
  }

  const allGoogle = googleConns ?? [];
  const allMs = msConns ?? [];

  if (allGoogle.length === 0 && allMs.length === 0) {
    await writeHeartbeat("cron:calendar-sync", "ok", "no connected calendars", admin);
    return NextResponse.json({ ok: true, google_users: 0, outlook_users: 0, synced: 0, errors: 0 });
  }

  let totalSynced = 0;
  let totalErrors = 0;
  let disconnected = 0;

  // ── Sync Google Calendar users (batches of 10) ────────────────────────────
  const BATCH = 10;
  for (let i = 0; i < allGoogle.length; i += BATCH) {
    const batch = allGoogle.slice(i, i + BATCH);
    const batchResults = await Promise.all(
      batch.map((c) =>
        syncUserCalendar(c.user_id).catch((err) => {
          console.error("[calendar-sync cron] Google sync threw:", err instanceof Error ? err.message : err);
          return { synced: 0, errors: 1, disconnected: false };
        })
      )
    );
    for (const r of batchResults) {
      totalSynced += r.synced;
      totalErrors += r.errors;
      if (r.disconnected) disconnected++;
    }
  }

  // ── Sync Outlook Calendar users (batches of 10) ───────────────────────────
  for (let i = 0; i < allMs.length; i += BATCH) {
    const batch = allMs.slice(i, i + BATCH);
    const batchResults = await Promise.all(
      batch.map((c) =>
        syncOutlookCalendar(admin, c.user_id, c as unknown as MicrosoftConnection)
          .then((r) => ({ synced: r.pulled + r.pushed, errors: r.errors }))
          .catch((err) => {
            console.error("[calendar-sync cron] Outlook sync failed:", err instanceof Error ? err.message : err);
            return { synced: 0, errors: 1 };
          })
      )
    );
    for (const r of batchResults) {
      totalSynced += r.synced;
      totalErrors += r.errors;
    }
  }

  console.log(
    `[calendar-sync] Done. Google: ${allGoogle.length}, Outlook: ${allMs.length}, Synced: ${totalSynced}, Errors: ${totalErrors}`
  );

  const note = `${totalSynced} synced, ${totalErrors} errors${disconnected ? `, ${disconnected} disconnected Google account skipped` : ""}`;
  await writeHeartbeat("cron:calendar-sync", totalErrors > 0 ? "error" : "ok", note, admin);
  return NextResponse.json({
    ok: totalErrors === 0,
    google_users:  allGoogle.length,
    outlook_users: allMs.length,
    synced: totalSynced,
    errors: totalErrors,
    disconnected,
  });
}
