/**
 * POST /api/microsoft/calendar/sync
 *
 * Syncs the signed-in user's Outlook calendar now. The nightly cron does the
 * same work through the same function (lib/microsoft/calendar-sync.ts).
 */

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import type { MicrosoftConnection } from "@/lib/microsoft/token-manager";
import { syncOutlookCalendar } from "@/lib/microsoft/calendar-sync";

export async function POST(): Promise<NextResponse> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { data: conn, error: connErr } = await supabase
    .from("email_connections")
    .select("id, access_token_enc, refresh_token_enc, expires_at, calendar_sync_enabled")
    .eq("user_id", user.id)
    .eq("provider", "microsoft")
    .single();

  if (connErr || !conn) {
    return NextResponse.json(
      { error: "No Microsoft connection found", code: "NO_CONNECTION" },
      { status: 422 }
    );
  }

  if (!conn.calendar_sync_enabled) {
    return NextResponse.json(
      { error: "Calendar sync not enabled", code: "NO_CALENDAR_SCOPE" },
      { status: 403 }
    );
  }

  try {
    const result = await syncOutlookCalendar(supabase, user.id, conn as unknown as MicrosoftConnection);
    return NextResponse.json({ ok: result.errors === 0, ...result });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    console.error("[outlook-calendar/sync] Error:", rawMessage);

    const isAuthError =
      rawMessage.includes("401") || rawMessage.includes("InvalidAuthenticationToken");

    return NextResponse.json(
      {
        error: isAuthError
          ? "Outlook authentication expired — please reconnect"
          : "Outlook calendar sync failed",
        code: isAuthError ? "AUTH_EXPIRED" : "SYNC_FAILED",
      },
      { status: isAuthError ? 401 : 500 }
    );
  }
}
