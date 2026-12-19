/**
 * A change Flight Crew wants to make: what it is, with Confirm and Cancel.
 * Once answered, the buttons give way to what happened.
 */
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { NAV } from "@/lib/app-nav";
import { useColors, Radius, Space, Type } from "@/lib/theme";
import { UNSURE_WRITE_COPY } from "@agent-runway/core/lib/unsure-write";
import { changeWasMade, resultText, type Approval } from "@/lib/flight-crew/approvals";

export function ApprovalCard({ approval, onConfirm, onCancel }: { approval: Approval; onConfirm: () => void; onCancel: () => void }) {
  const c = useColors();
  const router = useRouter();
  const { status, description, result } = approval;
  const made = changeWasMade(approval);
  const tone = made ? c.success : status === "cancelled" ? c.cardBorder : c.warning;
  const heading = { waiting: "Make this change?", running: "Making this change…", done: made ? "Done" : "This change wasn't made", cancelled: "Cancelled", unsure: "Not sure this saved" }[status];

  return (
    <View style={{ marginTop: Space.sm, padding: Space.md, gap: Space.sm, borderRadius: Radius.lg, borderWidth: 1, borderColor: tone, backgroundColor: c.card }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
        {status === "running" && <ActivityIndicator size="small" color={c.primary} />}
        <Text style={{ ...Type.bodyBold, color: c.text }}>{heading}</Text>
      </View>
      <Text style={{ ...Type.body, color: c.textSecondary }}>{status === "done" && result ? resultText(result) : description}</Text>
      {status === "unsure" && (
        <>
          <Text style={{ ...Type.caption, color: c.textMuted }}>{UNSURE_WRITE_COPY}</Text>
          <CardButton label="Open AI Activity" onPress={() => router.push(NAV.aiActivity)} />
        </>
      )}
      {status === "waiting" && (
        <View style={{ flexDirection: "row", gap: Space.sm }}>
          <CardButton label="Cancel" onPress={onCancel} />
          <CardButton label="Confirm" onPress={onConfirm} filled />
        </View>
      )}
    </View>
  );
}

function CardButton({ label, onPress, filled }: { label: string; onPress: () => void; filled?: boolean }) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flexGrow: 1,
        minHeight: 44,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: Space.md,
        borderRadius: Radius.md,
        borderWidth: 1,
        borderColor: filled ? c.primary : c.cardBorder,
        backgroundColor: filled ? c.primary : "transparent",
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <Text style={{ ...Type.bodyBold, color: filled ? "#FFFFFF" : c.text }}>{label}</Text>
    </Pressable>
  );
}
