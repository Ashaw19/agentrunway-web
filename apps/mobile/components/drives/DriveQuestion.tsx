/**
 * "Business or personal?" for the drives the phone noticed, one at a time, on
 * Today and on Mileage. Where Agent Runway's records say what is at that
 * address, the fact shows and the likely answer is one tap (lib/drive-stop.ts);
 * otherwise what the last trip there was for. Business asks what it was for
 * with one more tap. Every answer can be undone from the toast. Nothing to
 * answer: nothing shows.
 */
import { useEffect, useMemo, useState } from "react";
import { Alert, LayoutAnimation, Pressable, Text, View } from "react-native";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { MILEAGE_TRIP_PURPOSES } from "@agent-runway/core/lib/vehicle-logbook-writes";
import type { DriveAnswerKind } from "@/modules/drive-tracker";
import type { DriveRow } from "@/lib/drive-sync";
import { driveStop } from "@/lib/drive-stop";
import { driveWhen } from "@/lib/drive-when";
import { useDataStore } from "@/stores/data-store";
import { useDrivesStore } from "@/stores/drives-store";
import { useToastStore } from "@/stores/toast-store";
import { Button, Input } from "@/components/ui";
import { Radius, Space, Type, shadows, useColors, useTheme } from "@/lib/theme";
import { useT } from "@/lib/useT";

const ease = () => LayoutAnimation.configureNext(LayoutAnimation.create(220, "easeInEaseOut", "opacity"));
/** The everyday reasons, in reach without scrolling; the rest are behind More. */
const EVERYDAY = ["Client showing", "Listing appointment", "Client meeting", "Open house", "Property inspection"] as const;
const OTHERS = MILEAGE_TRIP_PURPOSES.filter((p) => p !== "Other business" && !(EVERYDAY as readonly string[]).includes(p));
const tap = () => void Haptics.selectionAsync().catch(() => undefined);

export function DriveQuestion() {
  const rows = useDrivesStore((s) => s.rows);
  const waiting = rows.filter((r) => !r.showing);
  const drive = waiting[0];
  if (!drive) return null;
  return <Question key={drive.id} drive={drive} waiting={waiting} />;
}

function Question({ drive, waiting }: { drive: DriveRow; waiting: DriveRow[] }) {
  const c = useColors();
  const { mode } = useTheme();
  const { t, locale } = useT("profile");
  const last = useDrivesStore((s) => (drive.toPlace ? s.lastFor[drive.toPlace] : undefined));
  const { listings, pipeline, clients } = useDataStore();
  const stop = useMemo(() => driveStop(drive.toPlace, drive.startedAt, { listings, pipeline, clients }), [drive.toPlace, drive.startedAt, listings, pipeline, clients]);
  const likely = stop ? stop.answer : last ?? null;
  const [step, setStep] = useState<"ask" | "for" | "more" | "type">("ask");
  const [typed, setTyped] = useState("");
  useEffect(() => setTyped(""), [drive.id]);

  const km = (n: number) => n.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const go = (next: typeof step) => { tap(); ease(); setStep(next); };

  const answer = (kind: DriveAnswerKind, text: string | null = null, drives = [drive]) => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    ease();
    const store = useDrivesStore.getState();
    store.answer(drives.map((d) => d.id), kind, text);
    const total = km(drives.reduce((sum, d) => sum + d.km, 0));
    const key = kind === "business" ? "businessToast" : kind === "personal" ? "personalToast" : "notMineToast";
    useToastStore.getState().show(t(`drives.${key}`, { km: total }), "success", undefined, {
      label: t("drives.undo"),
      onPress: () => { ease(); useDrivesStore.getState().undo(); },
    });
  };

  const allPersonal = () =>
    Alert.alert(t("drives.allPersonalTitle", { count: waiting.length }), t("drives.allPersonalBody"), [
      { text: t("drives.cancel"), style: "cancel" },
      { text: t("drives.allPersonalYes"), onPress: () => answer("personal", null, waiting) },
    ]);

  const big = (label: string, icon: keyof typeof Ionicons.glyphMap, onPress: () => void, filled: boolean) => (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flex: 1, minHeight: 64, borderRadius: Radius.xl, alignItems: "center", justifyContent: "center", gap: 4,
        backgroundColor: filled ? c.primary : c.primaryDim,
        transform: [{ scale: pressed ? 0.97 : 1 }],
      })}
    >
      <Ionicons name={icon} size={20} color={filled ? "#FFFFFF" : c.primary} />
      <Text style={[Type.bodyBold, { color: filled ? "#FFFFFF" : c.text }]} maxFontSizeMultiplier={1.4}>{label}</Text>
    </Pressable>
  );

  const pick = (label: string, onPress: () => void, quiet = false) => (
    <Pressable
      key={label}
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flexBasis: "47%", flexGrow: 1, minHeight: 52, paddingHorizontal: Space.sm, paddingVertical: Space.xs, borderRadius: Radius.lg,
        alignItems: "center", justifyContent: "center",
        backgroundColor: quiet ? "transparent" : c.primaryDim,
        borderWidth: 1, borderColor: quiet ? c.cardBorder : "transparent",
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Text style={[Type.caption, { color: quiet ? c.textSecondary : c.text, fontWeight: "600", textAlign: "center" }]}>{label}</Text>
    </Pressable>
  );

  const link = (label: string, onPress: () => void) => (
    <Pressable onPress={onPress} accessibilityRole="button" hitSlop={8} style={({ pressed }) => ({ minHeight: 32, justifyContent: "center", opacity: pressed ? 0.6 : 1 })}>
      <Text style={[Type.caption, { color: c.textMuted, fontWeight: "600" }]}>{label}</Text>
    </Pressable>
  );

  const purposeName = (text: string) => {
    const known = MILEAGE_TRIP_PURPOSES.find((p) => text === p || text.startsWith(`${p}, `));
    return known ? t(`drives.purposes.${known}`) + text.slice(known.length) : text;
  };

  return (
    <View style={[{ backgroundColor: c.card, borderRadius: Radius.xxl, borderWidth: 1, borderColor: c.cardBorder, padding: Space.xl, gap: Space.lg }, shadows(mode).card]}>
      <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[Type.caption, { color: c.textMuted }]}>{driveWhen(drive.startedAt, drive.endedAt, new Date(), locale, { today: t("drives.today"), yesterday: t("drives.yesterday") })}</Text>
          <Text style={[Type.hero, { color: c.text, fontVariant: ["tabular-nums"] }]}>{t("drives.km", { km: km(drive.km) })}</Text>
        </View>
        {waiting.length > 1 && (
          <View style={{ paddingHorizontal: Space.md, paddingVertical: 4, borderRadius: Radius.pill, backgroundColor: c.primaryDim }}>
            <Text style={[Type.caption, { color: c.primary, fontWeight: "700" }]}>{t("drives.position", { at: 1, count: waiting.length })}</Text>
          </View>
        )}
      </View>

      <Trip from={drive.fromPlace} to={drive.toPlace} />

      {stop && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
          <Ionicons name="information-circle-outline" size={18} color={c.primary} />
          <Text style={[Type.caption, { flex: 1, color: c.textSecondary }]}>{t(`drives.stop.${stop.kind}`, { label: stop.label })}</Text>
        </View>
      )}

      {step === "ask" && (
        <>
          {likely && (
            <Pressable
              onPress={() => answer("business", likely)}
              accessibilityRole="button"
              accessibilityHint={stop ? undefined : t("drives.lastTime")}
              style={({ pressed }) => ({
                minHeight: 52, paddingHorizontal: Space.lg, paddingVertical: Space.sm, borderRadius: Radius.xl, flexDirection: "row", alignItems: "center", gap: Space.md,
                backgroundColor: c.successDim, transform: [{ scale: pressed ? 0.98 : 1 }],
              })}
            >
              <Ionicons name="checkmark-circle" size={22} color={c.success} />
              <View style={{ flex: 1 }}>
                <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={2}>{purposeName(likely)}</Text>
                {!stop && <Text style={[Type.caption, { color: c.textMuted }]}>{t("drives.lastTime")}</Text>}
              </View>
            </Pressable>
          )}
          <View style={{ flexDirection: "row", gap: Space.md }}>
            {big(t("drives.personal"), "home-outline", () => answer("personal"), false)}
            {big(t("drives.business"), "briefcase-outline", () => go("for"), true)}
          </View>
          <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap" }}>
            {link(t("drives.notMyCar"), () => answer("not_my_car"))}
            {waiting.length > 2 && link(t("drives.allPersonal", { count: waiting.length }), allPersonal)}
          </View>
        </>
      )}

      {(step === "for" || step === "more") && (
        <View style={{ gap: Space.md }}>
          <Text style={[Type.h3, { color: c.text }]}>{t("drives.whatFor")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
            {(step === "for" ? EVERYDAY : OTHERS).map((p) => pick(purposeName(p), () => answer("business", p)))}
            {step === "for" ? pick(t("drives.more"), () => go("more"), true) : pick(t("drives.somethingElse"), () => go("type"), true)}
          </View>
          {link(t("drives.back"), () => go(step === "for" ? "ask" : "for"))}
        </View>
      )}

      {step === "type" && (
        <View style={{ gap: Space.md }}>
          <Input label={t("drives.whatFor")} value={typed} onChange={setTyped} placeholder={t("drives.whatForHint")} />
          <Button label={t("drives.save")} icon="checkmark" disabled={!typed.trim()} onPress={() => answer("business", typed.trim())} />
          {link(t("drives.back"), () => go("more"))}
        </View>
      )}
    </View>
  );
}

/** Where it went: a dot, a line and a pin, with the two addresses beside them. */
function Trip({ from, to }: { from: string | null; to: string | null }) {
  const c = useColors();
  const { t } = useT("profile");
  if (!from && !to) return <Text style={[Type.body, { color: c.textDim }]}>{t("drives.placesSoon")}</Text>;
  const stop = (label: string, place: string | null) => (
    <View accessible style={{ minHeight: 36, justifyContent: "center" }}>
      <Text style={[Type.micro, { color: c.textDim }]}>{label}</Text>
      <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={2}>{place ?? t("drives.placesSoon")}</Text>
    </View>
  );
  return (
    <View style={{ flexDirection: "row", gap: Space.md }}>
      <View style={{ width: 16, alignItems: "center", paddingVertical: 10 }}>
        <View style={{ width: 10, height: 10, borderRadius: 5, borderWidth: 2, borderColor: c.primary }} />
        <View style={{ flex: 1, width: 2, minHeight: 16, backgroundColor: c.primaryDim, marginVertical: 3 }} />
        <Ionicons name="location" size={16} color={c.primary} />
      </View>
      <View style={{ flex: 1, gap: Space.md }}>
        {stop(t("drives.from"), from)}
        {stop(t("drives.to"), to)}
      </View>
    </View>
  );
}
