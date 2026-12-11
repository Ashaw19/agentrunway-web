/**
 * "Kept for your records" on the phone's Expenses view: receipts from email
 * that are already counted (a recurring expense, an expense already in Agent
 * Runway), never expenses, each opening its file. Reads GET
 * /api/receipts/filed with the session's token; shows nothing while loading,
 * offline, on a failed read, or when there are none. Totals never include
 * these. The phone's twin of web's components/expenses/filed-receipts-card.tsx.
 */
import { useEffect, useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import type { FiledReceiptView } from "@agent-runway/core/lib/filed-receipts";
import { supabase } from "@/lib/supabase";
import { useT } from "@/lib/useT";
import { useColors, Space, Radius, Type } from "@/lib/theme";
import { countedInKey, toFiledReceipts } from "@/lib/filed-receipts-view";

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";

function money(n: number): string {
  return `$${n.toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function FiledReceiptsSection() {
  const c = useColors();
  const { t } = useT("profile");
  const [rows, setRows] = useState<FiledReceiptView[]>([]);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const { data } = await supabase.auth.getSession();
        const token = data.session?.access_token;
        if (!token) return;
        const res = await fetch(`${API_URL}/api/receipts/filed`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const list = toFiledReceipts(await res.json());
        if (live) setRows(list);
      } catch {
        // Offline or a failed read: nothing shown.
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  if (rows.length === 0) return null;

  return (
    <View style={{ marginTop: Space.xl, gap: Space.sm }}>
      <Text style={[Type.label, { color: c.textMuted }]}>{t("filedReceipts.title")}</Text>
      <Text style={[Type.caption, { color: c.textDim }]}>{t("filedReceipts.description")}</Text>
      {rows.map((r) => {
        const why = countedInKey(r);
        return (
          <Pressable
            key={r.id}
            disabled={!r.fileUrl}
            onPress={() => {
              if (r.fileUrl) void Linking.openURL(r.fileUrl);
            }}
            accessibilityRole={r.fileUrl ? "link" : undefined}
            style={{ borderRadius: Radius.md, borderWidth: 1, borderColor: c.cardBorder, backgroundColor: c.card, padding: Space.md, gap: 2 }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: Space.sm }}>
              <Text style={[Type.bodyBold, { color: c.text, flexShrink: 1 }]}>{r.vendor}</Text>
              <Text style={[Type.caption, { color: c.textSecondary }]}>{r.total != null ? money(r.total) : t("filedReceipts.noTotal")}</Text>
            </View>
            <Text style={[Type.caption, { color: c.textDim }]}>
              {(r.receiptDate ?? t("receiptLog.noDate")) + " · " + t(why.key, why.opts)}
            </Text>
            {r.fileUrl ? <Text style={[Type.caption, { color: c.primary }]}>{t("filedReceipts.view")}</Text> : null}
          </Pressable>
        );
      })}
    </View>
  );
}
