/**
 * Notifications: what this iPhone is sent, whether iOS allows it, and a test.
 * The five switches and Quiet Hours that were here (until 2026-12-19) were
 * read by nothing on the server, so they changed nothing.
 */

import { useEffect, useState } from "react";
import { Alert, AppState, Linking, Platform, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BellOff, Mail } from "lucide-react-native";
import { useColors, useTheme, shadows, Space, Radius, Type } from "@/lib/theme";
import { Button } from "@/components/ui";
import { useT } from "@/lib/useT";
import { notificationsAllowed, registerForPushNotifications, sendTestPush } from "@/lib/notifications";

export default function NotificationSettingsScreen() {
  const c = useColors();
  const { mode } = useTheme();
  const { t } = useT("profile");
  const [allowed, setAllowed] = useState(true);
  const [testing, setTesting] = useState(false);

  // Asks iOS the first time and signs this phone up for alerts. Checked again
  // on coming back from Settings.
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const check = async () => {
      await registerForPushNotifications();
      setAllowed(await notificationsAllowed());
    };
    void check();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void check();
    });
    return () => sub.remove();
  }, []);

  const test = async () => {
    setTesting(true);
    const result = await sendTestPush();
    setTesting(false);
    Alert.alert(t(`notifications.test.${result}.title`), t(`notifications.test.${result}.message`));
  };

  const card = { backgroundColor: c.card, borderRadius: Radius.xl, borderWidth: 1, borderColor: c.cardBorder, padding: Space.lg, gap: Space.md };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={["bottom"]}>
      <ScrollView contentContainerStyle={{ padding: Space.xl, gap: Space.xl }} showsVerticalScrollIndicator={false}>
        {!allowed && (
          <View style={{ ...card, backgroundColor: c.warningDim, borderColor: c.warning }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: Space.md }}>
              <BellOff size={20} color={c.warning} />
              <Text style={{ ...Type.bodyBold, color: c.text, flex: 1 }}>{t("notifications.offTitle")}</Text>
            </View>
            <Text style={{ ...Type.body, color: c.textSecondary }}>{t("notifications.offBody")}</Text>
            <Button label={t("notifications.openSettings")} variant="secondary" onPress={() => void Linking.openSettings()} />
          </View>
        )}
        <View style={[card, shadows(mode).card]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: Space.md }}>
            <Mail size={20} color={c.primary} />
            <Text style={{ ...Type.bodyBold, color: c.text, flex: 1 }}>{t("notifications.emailTitle")}</Text>
          </View>
          <Text style={{ ...Type.body, color: c.textSecondary }}>{t("notifications.emailBody")}</Text>
          <Button label={t("notifications.sendTest")} variant="secondary" loading={testing} onPress={test} />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
