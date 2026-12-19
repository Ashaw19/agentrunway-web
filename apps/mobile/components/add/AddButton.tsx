/**
 * The "+" on Today, Clients, Deals and Money: one place to add anything
 * (Things 3's Magic Plus; Follow Up Boss's quick actions). It floats bottom
 * right, clear of the tab bar, and opens the Add sheet:
 *   - Voice note: hold to talk, right in the sheet; the note is reviewed on
 *     its card before anything is saved (VoiceCaptureSheet)
 *   - Log a call or text: the quick-log form (QuickCaptureSheet)
 *   - To-do, Potential deal: their forms (TaskSheet, PotentialDealSheet)
 *   - Receipt, Trip, Client, Deal: open that form or screen (ADD_TARGET)
 *
 * iOS shows one sheet at a time, so the next sheet or screen opens once the
 * Add sheet has gone (its onDismiss, iOS only; elsewhere it opens at once). `onOpenChange` tells a host screen
 * that a sheet of ours is up (the dashboard holds its after-call question).
 */
import { useCallback, useEffect, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { Briefcase, Camera, Car, ListChecks, Phone, Plus, TrendingUp, UserPlus } from "lucide-react-native";
import type { CaptureProposal } from "@agent-runway/core/lib/capture/types";
import { useColors, useTheme, shadows, Space, Radius, Type } from "@/lib/theme";
import { useT } from "@/lib/useT";
import { ADD_TARGET, type AddAction } from "@/lib/app-nav";
import { Sheet } from "@/components/ui/Sheet";
import { VoiceCaptureButton } from "@/components/voice/VoiceCaptureButton";
import { VoiceCaptureSheet } from "@/components/voice/VoiceCaptureSheet";
import { PotentialDealSheet } from "./PotentialDealSheet";
import { QuickCaptureSheet } from "./QuickCaptureSheet";
import { TaskSheet } from "./TaskSheet";

export const ADD_BUTTON_SIZE = 56;
/** Above the tab bar (iOS 26's floating bar, plus its gap). */
export const ADD_BUTTON_ABOVE_TABS = 64;

/** Bottom padding a scrolling list needs so its last row scrolls clear of the "+". */
export function addButtonClearance(bottomInset: number): number {
  return bottomInset + ADD_BUTTON_ABOVE_TABS + ADD_BUTTON_SIZE + Space.lg;
}

/** The same, for a list inside a SafeAreaView (which already keeps the bottom inset). */
export const ADD_CLEARANCE = addButtonClearance(0);

/** The forms that open over this screen. */
type Form = "log" | "todo" | "potential";
type Next = { kind: Form } | { kind: "voice"; proposal: CaptureProposal } | { kind: "go"; href: string } | null;

const TILES: { action: Exclude<AddAction, "voice" | "log">; Icon: typeof Phone }[] = [
  { action: "receipt", Icon: Camera },
  { action: "trip", Icon: Car },
  { action: "client", Icon: UserPlus },
  { action: "todo", Icon: ListChecks },
  { action: "potential", Icon: TrendingUp },
  { action: "deal", Icon: Briefcase },
];

export function AddButton({ onOpenChange, hidden = false }: {
  onOpenChange?: (open: boolean) => void;
  /** The list under it is scrolling down (lib/hide-on-scroll.ts). */
  hidden?: boolean;
}) {
  const c = useColors();
  const { mode } = useTheme();
  const sh = shadows(mode);
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { t } = useT("common");

  const [menu, setMenu] = useState(false);
  const [next, setNext] = useState<Next>(null);
  /** A voice note is being recorded or read: the sheet stays until it's done. */
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [proposal, setProposal] = useState<CaptureProposal | null>(null);

  useEffect(() => {
    onOpenChange?.(menu || !!form || !!proposal);
  }, [menu, form, proposal, onOpenChange]);

  const open = () => {
    try { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium); } catch {}
    setNext(null);
    setMenu(true);
  };

  const close = () => {
    if (!voiceBusy) setMenu(false);
  };

  const run = useCallback((picked: Next) => {
    if (!picked) return;
    if (picked.kind === "voice") setProposal(picked.proposal);
    else if (picked.kind === "go") router.push(picked.href as never);
    else setForm(picked.kind);
  }, [router]);

  const pick = (picked: Next) => {
    setMenu(false);
    if (Platform.OS === "ios") setNext(picked);
    else run(picked);
  };

  const choose = (action: Exclude<AddAction, "voice" | "log">) => {
    if (voiceBusy) return;
    pick(action === "todo" || action === "potential" ? { kind: action } : { kind: "go", href: ADD_TARGET[action] });
  };

  // The Add sheet has gone (iOS): open what was picked.
  const afterMenu = useCallback(() => {
    run(next);
    setNext(null);
  }, [next, run]);

  return (
    <>
      {!hidden && <Pressable
        onPress={open}
        accessibilityRole="button"
        accessibilityLabel={t("add.title")}
        style={({ pressed }) => [
          {
            position: "absolute",
            right: Space.xl,
            bottom: insets.bottom + ADD_BUTTON_ABOVE_TABS,
            width: ADD_BUTTON_SIZE,
            height: ADD_BUTTON_SIZE,
            borderRadius: ADD_BUTTON_SIZE / 2,
            backgroundColor: c.primary,
            alignItems: "center",
            justifyContent: "center",
            zIndex: 20,
            ...sh.cardLg,
          },
          pressed && { opacity: 0.85, transform: [{ scale: 0.94 }] },
        ]}
      >
        <Plus size={26} color="#FFFFFF" strokeWidth={2.5} />
      </Pressable>}

      <Sheet visible={menu} onClose={close} onDismiss={afterMenu} title={t("add.title")}>
        <View style={{ gap: Space.md, paddingBottom: Space.md }}>
          <VoiceCaptureButton
            variant="inline"
            onProposal={(p) => pick({ kind: "voice", proposal: p })}
            onBusyChange={setVoiceBusy}
          />
          <Pressable
            onPress={() => { if (!voiceBusy) pick({ kind: "log" }); }}
            accessibilityRole="button"
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: Space.sm,
              padding: Space.md,
              borderRadius: Radius.lg,
              borderWidth: 1,
              borderColor: c.cardBorder,
              backgroundColor: pressed ? c.primaryDim : c.card,
            })}
          >
            <View style={{ width: 32, height: 32, borderRadius: Radius.md, backgroundColor: c.primaryDim, alignItems: "center", justifyContent: "center" }}>
              <Phone size={17} color={c.primary} strokeWidth={2} />
            </View>
            <Text style={{ ...Type.bodyBold, color: c.text }}>{t("add.log")}</Text>
          </Pressable>
          {/* Two tiles to a row. */}
          {[TILES.slice(0, 2), TILES.slice(2, 4), TILES.slice(4, 6)].map((row) => (
            <View key={row[0].action} style={{ flexDirection: "row", gap: Space.sm }}>
              {row.map(({ action, Icon }) => (
                <Pressable
                  key={action}
                  onPress={() => choose(action)}
                  accessibilityRole="button"
                  style={({ pressed }) => ({
                    flex: 1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: Space.sm,
                    padding: Space.md,
                    borderRadius: Radius.lg,
                    borderWidth: 1,
                    borderColor: c.cardBorder,
                    backgroundColor: pressed ? c.primaryDim : c.card,
                  })}
                >
                  <View style={{ width: 32, height: 32, borderRadius: Radius.md, backgroundColor: c.primaryDim, alignItems: "center", justifyContent: "center" }}>
                    <Icon size={17} color={c.primary} strokeWidth={2} />
                  </View>
                  <Text style={{ ...Type.bodyBold, color: c.text, flexShrink: 1 }} numberOfLines={2}>
                    {t(`add.${action}`)}
                  </Text>
                </Pressable>
              ))}
            </View>
          ))}
        </View>
      </Sheet>

      <QuickCaptureSheet visible={form === "log"} onClose={() => setForm(null)} />
      <TaskSheet visible={form === "todo"} onClose={() => setForm(null)} />
      <PotentialDealSheet visible={form === "potential"} onClose={() => setForm(null)} />
      <VoiceCaptureSheet proposal={proposal} onClose={() => setProposal(null)} />
    </>
  );
}
