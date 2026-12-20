/**
 * Pills for the offer forms: pick several (conditions), or pick one that can
 * be left unpicked (interest, why it lost). ChoicePills always has one picked.
 */
import { Pressable, Text, View } from "react-native";
import { useColors, Space, Radius, Type } from "@/lib/theme";

function Pill({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      style={{
        paddingHorizontal: Space.md,
        minHeight: 36,
        justifyContent: "center",
        borderRadius: Radius.pill,
        borderWidth: 1,
        borderColor: on ? c.primary : c.cardBorder,
        backgroundColor: on ? c.primaryDim : c.card,
      }}
    >
      <Text style={[Type.caption, { color: on ? c.primary : c.textMuted, fontWeight: "600" }]}>{label}</Text>
    </Pressable>
  );
}

function Label({ text }: { text?: string }) {
  const c = useColors();
  return text ? <Text style={[Type.caption, { color: c.textMuted, marginLeft: Space.xs }]}>{text}</Text> : null;
}

/** Several can be picked; tapping a picked one takes it off. */
export function MultiPills<T extends string>({
  label,
  options,
  value,
  onToggle,
}: {
  label?: string;
  options: readonly { value: T; label: string }[];
  value: readonly T[];
  onToggle: (value: T) => void;
}) {
  return (
    <View style={{ gap: Space.xs }}>
      <Label text={label} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
        {options.map((o) => (
          <Pill key={o.value} label={o.label} on={value.includes(o.value)} onPress={() => onToggle(o.value)} />
        ))}
      </View>
    </View>
  );
}

/** One or none: tapping the picked one leaves it unpicked. */
export function OptionalPills<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label?: string;
  options: readonly { value: T; label: string }[];
  value: T | null;
  onChange: (value: T | null) => void;
}) {
  return (
    <View style={{ gap: Space.xs }}>
      <Label text={label} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
        {options.map((o) => (
          <Pill key={o.value} label={o.label} on={o.value === value} onPress={() => onChange(o.value === value ? null : o.value)} />
        ))}
      </View>
    </View>
  );
}
