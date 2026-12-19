/**
 * Push Notification Setup — Agent Runway Mobile
 *
 * Handles permission requests and registering this iPhone with the
 * server for push (sent straight to Apple), plus the test notification.
 */

import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import * as Device from "expo-device";
import { supabase } from "./supabase";
import { signedInUserId } from "./signed-in-user";

// ── Notification Behavior ───────────────────────────────────────────────────

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

// ── Token Registration ──────────────────────────────────────────────────────
//
// The phone's own Apple push token goes to the server (/api/push/devices),
// which sends straight to Apple. No Expo push service (that needs an Expo
// account). The server owns the push_tokens table; the phone never writes it.

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";

async function accessToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

/** This phone's Apple push token, or null (no permission asked here). */
async function deviceToken(): Promise<string | null> {
  if (Platform.OS !== "ios" || !Device.isDevice) return null;
  try {
    const t = await Notifications.getDevicePushTokenAsync();
    return typeof t.data === "string" ? t.data : null;
  } catch {
    return null;
  }
}

/**
 * Ask for permission if needed, then tell the server this phone takes push.
 * Returns the token, or null when there is no permission, no device token, or
 * the server didn't take it. Safe to call on every launch.
 */
export async function registerForPushNotifications(): Promise<string | null> {
  if (Platform.OS !== "ios" || !Device.isDevice) return null;

  const { status: existingStatus } = await Notifications.getPermissionsAsync();
  let finalStatus = existingStatus;
  if (existingStatus !== "granted") {
    const { status } = await Notifications.requestPermissionsAsync();
    finalStatus = status;
  }
  if (finalStatus !== "granted") return null;

  const token = await deviceToken();
  const auth = await accessToken();
  if (!token || !auth) return null;
  try {
    const res = await fetch(`${API_URL}/api/push/devices`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ token, deviceName: Device.deviceName ?? null }),
    });
    return res.ok ? token : null;
  } catch {
    return null;
  }
}

/** Signing out: stop this phone getting the account's notifications. Never throws. */
export async function unregisterPushToken(): Promise<void> {
  try {
    const token = await deviceToken();
    const auth = await accessToken();
    if (!token || !auth) return;
    await fetch(`${API_URL}/api/push/devices`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ token }),
    });
  } catch {
    // Signed out anyway; the server switches the phone off when Apple says it's gone.
  }
}

export type TestPushResult = "sent" | "not_configured" | "no_phone" | "not_delivered" | "failed";

/** One test notification from the server to this account's phones. */
export async function sendTestPush(): Promise<TestPushResult> {
  const auth = await accessToken();
  if (!auth) return "failed";
  try {
    const res = await fetch(`${API_URL}/api/push/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}` },
    });
    if (res.ok) return "sent";
    const body = (await res.json().catch(() => null)) as { reason?: string } | null;
    const reason = body?.reason;
    return reason === "not_configured" || reason === "no_phone" || reason === "not_delivered" ? reason : "failed";
  } catch {
    return "failed";
  }
}

/** The link a tapped notification carries (the server puts it in data.url). */
export function notificationUrl(response: Notifications.NotificationResponse | null): string | null {
  const url = response?.notification.request.content.data?.url;
  return typeof url === "string" && url ? url : null;
}

// ── Notification Preferences ────────────────────────────────────────────────

export interface NotificationPreferences {
  morning_briefing: boolean;
  hot_lead_alert: boolean;
  follow_up_due: boolean;
  deal_milestone: boolean;
  afternoon_recap: boolean;
  quiet_hours_start: string; // "22:00"
  quiet_hours_end: string; // "07:00"
}

const DEFAULT_PREFS: NotificationPreferences = {
  morning_briefing: true,
  hot_lead_alert: true,
  follow_up_due: true,
  deal_milestone: true,
  afternoon_recap: true,
  quiet_hours_start: "22:00",
  quiet_hours_end: "07:00",
};

export async function getNotificationPreferences(): Promise<NotificationPreferences> {
  try {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return DEFAULT_PREFS;

    const { data } = await supabase
      .from("notification_preferences")
      .select("*")
      .eq("user_id", user.id)
      .single();

    if (!data) return DEFAULT_PREFS;

    return {
      morning_briefing: data.morning_briefing ?? true,
      hot_lead_alert: data.hot_lead_alert ?? true,
      follow_up_due: data.follow_up_due ?? true,
      deal_milestone: data.deal_milestone ?? true,
      afternoon_recap: data.afternoon_recap ?? true,
      quiet_hours_start: data.quiet_hours_start ?? "22:00",
      quiet_hours_end: data.quiet_hours_end ?? "07:00",
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export async function saveNotificationPreferences(
  prefs: Partial<NotificationPreferences>
): Promise<boolean> {
  try {
    const userId = await signedInUserId();
    if (!userId) return false;

    const { error } = await supabase.from("notification_preferences").upsert(
      {
        user_id: userId,
        ...prefs,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" }
    );

    return !error;
  } catch {
    return false;
  }
}

// ── Notification Listeners ──────────────────────────────────────────────────

export function addNotificationReceivedListener(
  handler: (notification: Notifications.Notification) => void
) {
  return Notifications.addNotificationReceivedListener(handler);
}

export function addNotificationResponseListener(
  handler: (response: Notifications.NotificationResponse) => void
) {
  return Notifications.addNotificationResponseReceivedListener(handler);
}

// ── Schedule Local Notification (for testing) ───────────────────────────────

export async function scheduleTestNotification() {
  await Notifications.scheduleNotificationAsync({
    content: {
      title: "Agent Runway",
      body: "3 follow-ups due today, 1 birthday, and a deal at conditional stage.",
      data: { screen: "dashboard" },
      sound: "default",
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
      seconds: 2,
    },
  });
}
