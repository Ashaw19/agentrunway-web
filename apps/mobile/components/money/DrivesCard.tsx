/**
 * Drive tracking at the top of Mileage: turning it on, the one thing that
 * still needs fixing, the drive to answer, and showings logged by themselves.
 */
import { useState } from "react";
import { Alert, Linking, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import tracker from "@/modules/drive-tracker";
import { askForNotifications } from "@/lib/notifications";
import { driveWhen } from "@/lib/drive-when";
import { useDrivesStore } from "@/stores/drives-store";
import { Button, Sheet } from "@/components/ui";
import { DriveQuestion } from "@/components/drives/DriveQuestion";
import { Radius, Space, Type, shadows, useColors, useTheme } from "@/lib/theme";
import { useT } from "@/lib/useT";

type Icon = keyof typeof Ionicons.glyphMap;

export function DrivesCard() {
  const c = useColors();
  const { mode } = useTheme();
  const { t, locale } = useT("profile");
  const { status, notifications, rows, unsent, refresh, setEnabled, notShowing } = useDrivesStore();
  const [about, setAbout] = useState(false);
  const [turning, setTurning] = useState(false);

  if (!tracker || !status) return null;

  const card = { backgroundColor: c.card, borderRadius: Radius.xxl, borderWidth: 1, borderColor: c.cardBorder, padding: Space.xl, gap: Space.lg, ...shadows(mode).card } as const;
  const disc = (icon: Icon, color: string, back: string, size = 44) => (
    <View style={{ width: size, height: size, borderRadius: size / 3, backgroundColor: back, alignItems: "center", justifyContent: "center" }}>
      <Ionicons name={icon} size={size / 2} color={color} />
    </View>
  );
  const point = (icon: Icon, text: string) => (
    <View key={text} style={{ flexDirection: "row", gap: Space.md, alignItems: "flex-start" }}>
      <Ionicons name={icon} size={20} color={c.primary} />
      <Text style={[Type.body, { flex: 1, color: c.textSecondary }]}>{text}</Text>
    </View>
  );

  if (!status.enabled) {
    return (
      <View style={{ gap: Space.lg }}>
        <DriveQuestion />
        <View style={card}>
          {disc("car-sport", "#FFFFFF", c.primary, 52)}
          <View style={{ gap: Space.xs }}>
            <Text style={[Type.h2, { color: c.text }]}>{t("drives.offTitle")}</Text>
            <Text style={[Type.body, { color: c.textMuted }]}>{t("drives.offBody")}</Text>
          </View>
          {point("flash-outline", t("drives.offPoint1"))}
          {point("home-outline", t("drives.offPoint2"))}
          {point("lock-closed-outline", t("drives.offPoint3"))}
          <Button
            label={t("drives.turnOn")}
            loading={turning}
            onPress={() => { setTurning(true); void setEnabled(true).finally(() => setTurning(false)); }}
          />
        </View>
      </View>
    );
  }

  const openSettings = () => void Linking.openSettings().catch(() => undefined);
  // One thing at a time, the one that matters most first.
  const problem =
    status.access !== "always" ? "needAlways"
    : !status.precise ? "needPrecise"
    : !notifications ? "needNotifications"
    : !status.backgroundRefresh ? "needRefresh"
    : null;
  const fix = async () => {
    if (status.access === "notAsked") return tracker?.askPermission();
    if (problem === "needNotifications" && (await askForNotifications().catch(() => false))) return refresh();
    openSettings();
  };

  const off = () =>
    Alert.alert(t("drives.turnOffTitle"), t("drives.turnOffBody"), [
      { text: t("drives.cancel"), style: "cancel" },
      { text: t("drives.turnOffYes"), style: "destructive", onPress: () => { setAbout(false); void setEnabled(false); } },
    ]);

  const waiting = rows.some((r) => !r.showing);
  const showings = rows.filter((r) => r.showing);

  return (
    <View style={{ gap: Space.lg }}>
      {problem && (
        <Pressable
          onPress={() => void fix()}
          accessibilityRole="button"
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: Space.md, padding: Space.lg, borderRadius: Radius.xl, backgroundColor: c.warningDim, opacity: pressed ? 0.7 : 1 })}
        >
          <Ionicons name="alert-circle" size={24} color={c.warning} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[Type.bodyBold, { color: c.text }]}>{t(`drives.${problem}`)}</Text>
            <Text style={[Type.caption, { color: c.textSecondary }]}>{t(`drives.${problem}Body`)}</Text>
          </View>
          <Text style={[Type.bodyBold, { color: c.warning }]}>{t("drives.fix")}</Text>
        </Pressable>
      )}

      <DriveQuestion />

      {showings.map((s) => (
        <View key={s.id} style={[card, { padding: Space.lg, gap: Space.md, flexDirection: "row", alignItems: "center" }]}>
          {disc("checkmark", c.success, c.successDim, 40)}
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[Type.bodyBold, { color: c.text }]}>{t("drives.showingLogged")}</Text>
            <Text style={[Type.caption, { color: c.textSecondary }]} numberOfLines={2}>{s.showing}</Text>
            <Text style={[Type.caption, { color: c.textDim }]}>
              {`${driveWhen(s.startedAt, s.endedAt, new Date(), locale, { today: t("drives.today"), yesterday: t("drives.yesterday") })} · ${t("drives.km", { km: s.km.toLocaleString(locale) })}`}
            </Text>
            <Pressable onPress={() => void notShowing(s.id)} accessibilityRole="button" hitSlop={8} style={{ alignSelf: "flex-start", paddingTop: 4 }}>
              <Text style={[Type.caption, { color: c.primary, fontWeight: "700" }]}>{t("drives.notShowing")}</Text>
            </Pressable>
          </View>
        </View>
      ))}

      {!problem && !waiting && (
        <Pressable onPress={() => setAbout(true)} accessibilityRole="button" style={({ pressed }) => [card, { padding: Space.lg, gap: Space.md, flexDirection: "row", alignItems: "center", opacity: pressed ? 0.8 : 1 }]}>
          {disc(status.driving ? "navigate" : "car-sport", c.primary, c.primaryDim)}
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[Type.h3, { color: c.text }]}>{t(status.driving ? "drives.driving" : "drives.ready")}</Text>
            <Text style={[Type.caption, { color: c.textMuted }]}>{t(status.driving ? "drives.drivingBody" : "drives.readyBody")}</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={c.textDim} />
        </Pressable>
      )}
      {(problem || waiting) && (
        <Pressable onPress={() => setAbout(true)} accessibilityRole="button" hitSlop={8} style={{ alignSelf: "center" }}>
          <Text style={[Type.caption, { color: c.textMuted, fontWeight: "600" }]}>{t("drives.about")}</Text>
        </Pressable>
      )}
      {unsent && <Text style={[Type.caption, { color: c.textDim, textAlign: "center" }]}>{t("drives.unsent")}</Text>}

      <Sheet visible={about} onClose={() => setAbout(false)} title={t("drives.about")}>
        <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
          {point("flash-outline", t("drives.offPoint1"))}
          {point("home-outline", t("drives.offPoint2"))}
          {point("lock-closed-outline", t("drives.offPoint3"))}
          {point("phone-portrait-outline", t("drives.keepOpen"))}
          {point("trail-sign-outline", t("drives.startNote"))}
          {point("add-circle-outline", t("drives.missed"))}
          <Button variant="ghost" label={t("drives.turnOff")} onPress={off} />
        </View>
      </Sheet>
    </View>
  );
}
