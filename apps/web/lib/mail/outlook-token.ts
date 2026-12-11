/**
 * A lazy Outlook access token for one user, from email_connections (admin
 * client, scoped by the user id). A refreshed token is saved. Returns null
 * when the user has no Microsoft connection. Used to remove phone alerts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getValidMicrosoftToken, type MicrosoftConnection } from "@/lib/microsoft/token-manager";

export function outlookTokenForUser(admin: SupabaseClient, userId: string): () => Promise<string | null> {
  let cached: Promise<string | null> | null = null;
  return () => {
    cached ??= (async () => {
      const { data: conn, error } = await admin
        .from("email_connections")
        .select("id, access_token_enc, refresh_token_enc, expires_at")
        .eq("user_id", userId)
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
        const { error: saveError } = await admin.from("email_connections").update(update).eq("id", conn.id).eq("user_id", userId);
        if (saveError) console.error("[outlook-token] saving refreshed token failed:", saveError.code ?? "");
      }
      return result.accessToken;
    })();
    return cached;
  };
}
