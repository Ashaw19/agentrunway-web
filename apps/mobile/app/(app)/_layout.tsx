import { useEffect, useRef } from "react";
import { Linking } from "react-native";
import * as Notifications from "expo-notifications";
import { Stack } from "expo-router";
import { notificationUrl, registerForPushNotifications } from "@/lib/notifications";
import { useColors } from "@/lib/theme";
import { useT } from "@/lib/useT";
import { useDriveSync } from "@/hooks/useDriveSync";

/** A link straight to a pushed screen still has the tabs under it, so Back works. */
export const unstable_settings = { initialRouteName: "(tabs)" };

/**
 * The signed-in app: the tabs, with every other screen pushed over them.
 * Back returns to the screen you came from (Today, Clients...), not to a
 * "More" tab. `profile/index` is You: settings, opened from your initials.
 */
/**
 * Signed in: tell the server this phone takes push (asks for permission the
 * first time), and open a tapped notification's link (an Outlook draft, a
 * text, the Assistant page), also when the tap launched the app.
 */
function usePush() {
  const handled = useRef<string | null>(null);
  useEffect(() => {
    registerForPushNotifications().catch(() => undefined);
    const open = (response: Notifications.NotificationResponse | null) => {
      // A button on a drive's notification answers it without opening a screen.
      if (response && response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
      const id = response?.notification.request.identifier ?? null;
      const url = notificationUrl(response);
      if (!url || !id || handled.current === id) return;
      handled.current = id;
      Linking.openURL(url).catch(() => undefined);
    };
    Notifications.getLastNotificationResponseAsync().then(open).catch(() => undefined);
    const sub = Notifications.addNotificationResponseReceivedListener(open);
    return () => sub.remove();
  }, []);
}

export default function AppLayout() {
  usePush();
  useDriveSync();
  const c = useColors();
  const { t } = useT("profile");
  const { t: tClients } = useT("clients");
  return (
    <Stack
      screenOptions={{
        headerShown: true,
        // The clock and battery. Each screen decides these on iOS; left out,
        // it follows the build's fixed dark setting, which put a white clock
        // on the light theme's pale background.
        statusBarStyle: c.statusBarStyle,
        headerStyle: { backgroundColor: c.bg },
        headerTintColor: c.primary,
        headerTitleStyle: { color: c.text, fontWeight: "700", fontSize: 17 },
        headerShadowVisible: false,
        headerBackButtonDisplayMode: "minimal",
        contentStyle: { backgroundColor: c.bg },
      }}
    >
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="profile/index" options={{ title: t("you.title") }} />
      <Stack.Screen name="profile/outreach" options={{ title: "Flight Control" }} />
      <Stack.Screen name="profile/contacts-fill" options={{ title: "Fill in from Contacts" }} />
      <Stack.Screen name="profile/contacts-import" options={{ title: "Import from Contacts" }} />
      <Stack.Screen name="profile/people" options={{ title: tClients("people.title") }} />
      <Stack.Screen name="profile/settings" options={{ title: "Goals & Settings" }} />
      <Stack.Screen name="profile/notification-settings" options={{ title: "Notifications" }} />
      <Stack.Screen name="profile/briefing" options={{ title: "Today's Briefing" }} />
      <Stack.Screen name="profile/checklist" options={{ title: "Checklist" }} />
      <Stack.Screen name="profile/ai-activity" options={{ title: "AI Activity" }} />
      <Stack.Screen name="profile/chat" options={{ title: "Flight Crew" }} />
      <Stack.Screen name="profile/legal" options={{ title: "Legal & Privacy" }} />
      <Stack.Screen name="profile/voice-quiz" options={{ title: "AI Voice Quiz" }} />
      <Stack.Screen name="profile/business-identity" options={{ title: "Business Identity" }} />
    </Stack>
  );
}
