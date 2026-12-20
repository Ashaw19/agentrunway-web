/** Small pieces the offer forms and the profile's Offers section share. */
import { Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { OfferResult } from "@agent-runway/core/types/database";
import { useColors, Space, Radius, Type } from "@/lib/theme";

/** A warning that doesn't stop the save (an address with no civic number). */
export function Warning({ text }: { text: string }) {
  const c = useColors();
  return (
    <View style={{ flexDirection: "row", gap: Space.xs, alignItems: "flex-start", paddingHorizontal: Space.xs }}>
      <Ionicons name="warning-outline" size={14} color={c.warning} style={{ marginTop: 2 }} />
      <Text style={[Type.caption, { color: c.warning, flex: 1 }]}>{text}</Text>
    </View>
  );
}

/** Why a save didn't go through. What was typed stays on the form. */
export function FormError({ text }: { text: string }) {
  const c = useColors();
  return (
    <View
      accessibilityRole="alert"
      style={{ padding: Space.md, borderRadius: Radius.md, borderWidth: 1, borderColor: c.danger, backgroundColor: c.dangerDim }}
    >
      <Text style={[Type.caption, { color: c.danger }]}>{text}</Text>
    </View>
  );
}

/** The colour of an offer's result badge. */
export function useResultColor(): (result: OfferResult, collapsed: boolean) => string {
  const c = useColors();
  return (result, collapsed) => {
    if (collapsed) return c.danger;
    switch (result) {
      case "accepted":
        return c.success;
      case "lost":
        return c.danger;
      case "countered":
        return c.blue;
      case "pending":
        return c.warning;
      default:
        return c.textDim;
    }
  };
}

/** A calendar day as "Dec 20, 2026", in the phone's language. */
export function shortDay(iso: string, locale: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return new Date(`${iso}T12:00:00`).toLocaleDateString(locale || "en-CA", { month: "short", day: "numeric", year: "numeric" });
}
