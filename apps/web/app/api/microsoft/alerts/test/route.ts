/**
 * POST /api/microsoft/alerts/test
 *
 * Creates a test alert ten minutes from now on the user's main Outlook
 * calendar (labelled "Agent Runway"), so they can confirm alerts reach their
 * phone. Ten minutes gives the phone's Outlook time to sync the event.
 */

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  getValidMicrosoftToken,
  type MicrosoftConnection,
} from "@/lib/microsoft/token-manager";
import { createAlert } from "@/lib/microsoft/alert-calendar";

export async function POST(): Promise<NextResponse> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { data: conn } = await supabase
    .from("email_connections")
    .select("id, access_token_enc, refresh_token_enc, expires_at")
    .eq("user_id", user.id)
    .eq("provider", "microsoft")
    .maybeSingle();

  if (!conn) {
    return NextResponse.json(
      { error: "No Microsoft connection found", code: "NO_CONNECTION" },
      { status: 400 }
    );
  }

  try {
    const tokenResult = await getValidMicrosoftToken(conn as unknown as MicrosoftConnection);

    if (tokenResult.refreshed) {
      const updatePayload: Record<string, string> = {
        access_token_enc: tokenResult.newAccessTokenEnc!,
        expires_at: tokenResult.newExpiresAt!.toISOString(),
        updated_at: new Date().toISOString(),
      };
      if (tokenResult.newRefreshTokenEnc) {
        updatePayload.refresh_token_enc = tokenResult.newRefreshTokenEnc;
      }
      await supabase.from("email_connections").update(updatePayload).eq("id", conn.id);
    }

    const accessToken = tokenResult.accessToken;
    const at = new Date(Date.now() + 10 * 60 * 1000);
    const event = await createAlert(accessToken, {
      at,
      title: "Agent Runway test alert",
      what: "If this popped up on your phone, alerts work.",
    });

    return NextResponse.json({ ok: true, eventId: event.id, at: at.toISOString() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[microsoft/alerts/test] Error:", message);
    return NextResponse.json(
      { error: "Outlook didn't accept the alert.", code: "GRAPH_ERROR" },
      { status: 502 }
    );
  }
}
