/**
 * Expected close as a quarter (Andrew 2026-12-11): until a deal is firm
 * nobody knows the closing day, so the phone asks for the quarter. Value in
 * and out is an ISO date (the quarter's last day) or "" for not sure, the
 * same shape DateField uses, so the save code doesn't change.
 */
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import {
  quarterOptions,
  quarterValueOf,
} from "@agent-runway/core/lib/close-quarter";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { useColors, Space, Radius, Type } from "@/lib/theme";

export function QuarterField({
  label,
  notSureLabel,
  value,
  onChange,
}: {
  label: string;
  notSureLabel: string;
  value: string;
  onChange: (iso: string) => void;
}) {
  const c = useColors();
  const options = useMemo(() => quarterOptions(localISODate(), 6, value), [value]);
  const current = quarterValueOf(value);

  const chip = (key: string, text: string, active: boolean, onPress: () => void) => (
    <Pressable
      key={key}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      style={{
        paddingHorizontal: Space.md,
        height: 34,
        justifyContent: "center",
        borderRadius: Radius.pill,
        borderWidth: 1,
        borderColor: active ? c.primary : c.cardBorder,
        backgroundColor: active ? c.primaryDim : c.card,
      }}
    >
      <Text style={[Type.caption, { color: active ? c.primary : c.textMuted, fontWeight: "600" }]}>
        {text}
      </Text>
    </Pressable>
  );

  return (
    <View style={{ gap: Space.xs }}>
      <Text style={[Type.caption, { color: c.textMuted, marginLeft: Space.xs }]}>{label}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
        {chip("not-sure", notSureLabel, current === "", () => onChange(""))}
        {options.map((o) => chip(o.value, o.label, current === o.value, () => onChange(o.date)))}
      </View>
    </View>
  );
}
