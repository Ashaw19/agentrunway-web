/**
 * The phones that get push notifications: push_tokens rows with an Apple
 * token, written by the server only (/api/push/devices).
 *
 * One phone, one owner: registering a token removes it from anyone else, so a
 * phone signed out of one account and into another stops getting the first
 * account's alerts. A token Apple says is gone is switched off (disabled_at),
 * never deleted, so the reason stays for support.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApnsEnvironment } from "./apns";

export interface PushDevice {
  id: string;
  token: string;
  environment: ApnsEnvironment;
}

/** An APNs device token: hex, 64 characters today, longer allowed. */
export const APNS_TOKEN_RE = /^[0-9a-f]{64,200}$/;

function dbError(label: string, error: { code?: string }): Error {
  return Object.assign(new Error(`${label} failed`), { status: error.code ?? "db" });
}

/** The user's phones that can be sent to. Throws on a database error. */
export async function activePushDevices(admin: SupabaseClient, userId: string): Promise<PushDevice[]> {
  const { data, error } = await admin
    .from("push_tokens").select("id, apns_token, apns_environment")
    .eq("user_id", userId).not("apns_token", "is", null).is("disabled_at", null);
  if (error) throw dbError("push_tokens", error);
  return ((data ?? []) as Array<{ id: string; apns_token: string; apns_environment: string | null }>).map((r) => ({
    id: r.id,
    token: r.apns_token,
    environment: r.apns_environment === "development" ? "development" : "production",
  }));
}

export async function registerPushDevice(
  admin: SupabaseClient,
  userId: string,
  input: { token: string; deviceName: string | null },
): Promise<void> {
  const token = input.token.toLowerCase();
  const { error: moveError } = await admin.from("push_tokens").delete().eq("apns_token", token).neq("user_id", userId);
  if (moveError) throw dbError("push_tokens move", moveError);
  const { error } = await admin.from("push_tokens").upsert(
    {
      user_id: userId,
      apns_token: token,
      // Production until Apple says otherwise (sendApns tries the sandbox then).
      apns_environment: "production",
      device_name: input.deviceName?.slice(0, 100) || "iPhone",
      platform: "ios",
      disabled_at: null,
      last_error: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,apns_token" },
  );
  if (error) throw dbError("push_tokens upsert", error);
}

/** Signed out on the phone: stop sending to it. True when a row went. */
export async function removePushDevice(admin: SupabaseClient, userId: string, token: string): Promise<boolean> {
  const { data, error } = await admin
    .from("push_tokens").delete().eq("user_id", userId).eq("apns_token", token.toLowerCase()).select("id");
  if (error) throw dbError("push_tokens delete", error);
  return (data ?? []).length > 0;
}

export async function disablePushDevice(admin: SupabaseClient, id: string, reason: string, now: Date): Promise<void> {
  const { error } = await admin
    .from("push_tokens").update({ disabled_at: now.toISOString(), last_error: reason.slice(0, 100) }).eq("id", id);
  if (error) throw dbError("push_tokens disable", error);
}

/** Apple took the token on the other server (an Xcode build): remember it there. */
export async function movePushDevice(admin: SupabaseClient, id: string, environment: ApnsEnvironment): Promise<void> {
  const { error } = await admin.from("push_tokens").update({ apns_environment: environment, last_error: null }).eq("id", id);
  if (error) throw dbError("push_tokens environment", error);
}
