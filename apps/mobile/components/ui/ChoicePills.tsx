/** One choice out of a few, as a row of pills under a label. */
import { Pressable, Text, View } from "react-native";
import { useColors, Space, Radius, Type } from "@/lib/theme";

export function ChoicePills<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label?: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const c = useColors();
  return (
    <View style={{ gap: Space.xs }}>
      {label && <Text style={[Type.caption, { color: c.textMuted, marginLeft: Space.xs }]}>{label}</Text>}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
        {options.map((o) => {
          const active = o.value === value;
          return (
            <Pressable
              key={o.value}
              onPress={() => onChange(o.value)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={{
                paddingHorizontal: Space.md,
                minHeight: 36,
                justifyContent: "center",
                borderRadius: Radius.pill,
                borderWidth: 1,
                borderColor: active ? c.primary : c.cardBorder,
                backgroundColor: active ? c.primaryDim : c.card,
              }}
            >
              <Text style={[Type.caption, { color: active ? c.primary : c.textMuted, fontWeight: "600" }]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
