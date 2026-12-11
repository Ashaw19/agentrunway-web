/**
 * "What I did since yesterday" on the phone briefing: what the email
 * assistant did since Andrew last pressed Done, questions first. The phone's
 * compact twin of web's components/assistant/morning-list-card.tsx.
 *
 * Thin: the list and its five actions live in the data store
 * (morningList, answerMorningReceipt, answerMorningContact, dismissMorningFlag,
 * undoMorningEmail, markMorningListDone), each reading the list again once it
 * lands; a line with a link opens that screen (morningLinkRoute); order,
 * enablement and wording keys are lib/morning-list-view.ts. A button stays
 * disabled while its request is out; a failure shows the route's own text,
 * else the screen's line. A receipt answer the route holds back (the bill may
 * already be in Agent Runway) asks first: Cancel or Add anyway, which sends
 * it again confirmed.
 */

import { useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Mail } from "lucide-react-native";
import { useRouter } from "expo-router";
import type { MorningEmailEntry, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import { useDataStore } from "@/stores/data-store";
import { useToastStore } from "@/stores/toast-store";
import { useT } from "@/lib/useT";
import { useColors, Space, Radius, Type } from "@/lib/theme";
import { Badge } from "@/components/ui/Badge";
import { CategoryPicker } from "@/components/money/CategoryPicker";
import {
  answeredTextKey,
  businessEnabled,
  confirmAlertText,
  isListEmpty,
  morningLinkRoute,
  needsCategoryPicker,
  orderedQuestions,
  type ReceiptDecision,
} from "@/lib/morning-list-view";

type Colors = ReturnType<typeof useColors>;

function SmallButton({
  label,
  onPress,
  disabled,
  primary,
  c,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  c: Colors;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      style={({ pressed }) => ({
        paddingHorizontal: Space.md,
        paddingVertical: 6,
        borderRadius: Radius.md,
        borderWidth: 1,
        borderColor: primary ? c.primary : c.primaryBorder,
        backgroundColor: primary ? c.primary : pressed ? c.primaryDim : "transparent",
        opacity: disabled ? 0.45 : 1,
      })}
    >
      <Text style={[Type.caption, { color: primary ? "#FFFFFF" : c.primary, fontWeight: "600" }]}>{label}</Text>
    </Pressable>
  );
}

function rowStyle(c: Colors) {
  return {
    borderRadius: Radius.md,
    borderWidth: 1,
    borderColor: c.cardBorder,
    backgroundColor: c.card,
    padding: Space.md,
    gap: Space.sm,
  } as const;
}

function ReceiptQuestion({ q, c }: { q: MorningQuestion; c: Colors }) {
  const { t } = useT("profile");
  const answer = useDataStore((s) => s.answerMorningReceipt);
  const [always, setAlways] = useState(true);
  const [picked, setPicked] = useState("");
  const [showCategories, setShowCategories] = useState(false);
  const [busy, setBusy] = useState(false);

  const send = async (decision: ReceiptDecision, confirm = false) => {
    setBusy(true);
    try {
      const result = await answer(q, decision, always, picked || null, confirm);
      const toast = useToastStore.getState();
      if (result.ok) toast.show(t(answeredTextKey(decision, result.noExpenseReason)), "success");
      else if ("needsConfirm" in result) {
        const ask = confirmAlertText(result.reason, t);
        Alert.alert(ask.title, ask.message, [
          { text: ask.cancel, style: "cancel" },
          { text: ask.counted, onPress: () => void send("already_counted") },
          { text: ask.confirm, onPress: () => void send(decision, true) },
        ]);
      } else toast.show(result.error ?? t("morningList.answerFailed"), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={rowStyle(c)}>
      <Text style={[Type.bodyBold, { color: c.text }]}>{q.title}</Text>
      {q.detail ? <Text style={[Type.caption, { color: c.textDim }]}>{q.detail}</Text> : null}
      {needsCategoryPicker(q) && (
        <CategoryPicker
          category={picked}
          setCategory={setPicked}
          showCategories={showCategories}
          setShowCategories={setShowCategories}
        />
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: Space.sm }}>
        <SmallButton
          label={t("morningList.business")}
          primary
          disabled={busy || !businessEnabled(q, picked || null)}
          onPress={() => void send("business")}
          c={c}
        />
        <SmallButton
          label={t("morningList.personal")}
          disabled={busy}
          onPress={() => void send("personal")}
          c={c}
        />
      </View>
      <Pressable
        onPress={() => setAlways((v) => !v)}
        disabled={busy}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: always, disabled: busy }}
        style={{ flexDirection: "row", alignItems: "center", gap: Space.xs }}
      >
        <Ionicons name={always ? "checkbox" : "square-outline"} size={18} color={always ? c.primary : c.textDim} />
        <Text style={[Type.caption, { color: c.textMuted }]}>{t("morningList.always")}</Text>
      </Pressable>
    </View>
  );
}

function ContactQuestion({ q, c }: { q: MorningQuestion; c: Colors }) {
  const { t } = useT("profile");
  const answer = useDataStore((s) => s.answerMorningContact);
  const [busy, setBusy] = useState(false);

  const send = async (trust: boolean) => {
    setBusy(true);
    try {
      const result = await answer(q.id, trust);
      const toast = useToastStore.getState();
      if (result.ok) toast.show(t(trust ? "morningList.contactTrusted" : "morningList.contactDeclined"), "success");
      else toast.show(result.error ?? t("morningList.answerFailed"), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={rowStyle(c)}>
      <Text style={[Type.bodyBold, { color: c.text }]}>{q.title}</Text>
      {q.detail ? <Text style={[Type.caption, { color: c.textDim }]}>{q.detail}</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: Space.sm }}>
        <SmallButton label={t("morningList.yes")} primary disabled={busy} onPress={() => void send(true)} c={c} />
        <SmallButton label={t("morningList.no")} disabled={busy} onPress={() => void send(false)} c={c} />
      </View>
    </View>
  );
}

function FlagQuestion({ q, c }: { q: MorningQuestion; c: Colors }) {
  const { t } = useT("profile");
  const dismiss = useDataStore((s) => s.dismissMorningFlag);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const result = await dismiss(q.id);
      if (!result.ok) useToastStore.getState().show(result.error ?? t("morningList.dismissFailed"), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={rowStyle(c)}>
      <Text style={[Type.bodyBold, { color: c.text }]}>{q.title}</Text>
      {q.detail ? <Text style={[Type.caption, { color: c.textDim }]}>{q.detail}</Text> : null}
      <View style={{ flexDirection: "row" }}>
        <SmallButton label={t("morningList.dismiss")} disabled={busy} onPress={() => void run()} c={c} />
      </View>
    </View>
  );
}

function EmailEntry({ entry, c }: { entry: MorningEmailEntry; c: Colors }) {
  const { t } = useT("profile");
  const router = useRouter();
  const undo = useDataStore((s) => s.undoMorningEmail);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const result = await undo(entry);
      if (!result.ok) useToastStore.getState().show(result.message ?? t("morningList.undoFailed"), "error");
    } finally {
      setBusy(false);
    }
  };

  const confirm = () => {
    Alert.alert(t("morningList.undoConfirm"), undefined, [
      { text: t("morningList.cancel"), style: "cancel" },
      { text: t("morningList.undo"), style: "destructive", onPress: () => void run() },
    ]);
  };

  return (
    <View style={rowStyle(c)}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: Space.xs }}>
        <Text style={[Type.bodyBold, { color: c.text }]}>{entry.who}</Text>
        {entry.replyDrafted && <Badge label={t("morningList.replyDrafted")} color={c.primary} size="sm" />}
        {entry.taxRelated && <Badge label={t("morningList.taxRelated")} color={c.warning} size="sm" />}
      </View>
      <Text style={[Type.caption, { color: c.textDim }]} numberOfLines={1}>
        {entry.subject}
      </Text>
      {entry.lines.map((line, i) => {
        const route = morningLinkRoute(line.link);
        return route ? (
          <Pressable key={i} onPress={() => router.push(route as never)} accessibilityRole="link">
            <Text style={[Type.caption, { color: c.primary }]}>{`• ${line.text}`}</Text>
          </Pressable>
        ) : (
          <Text key={i} style={[Type.caption, { color: c.textSecondary }]}>
            {`• ${line.text}`}
          </Text>
        );
      })}
      {entry.undoParts.length > 0 && (
        <View style={{ flexDirection: "row" }}>
          <SmallButton label={t("morningList.undo")} disabled={busy} onPress={confirm} c={c} />
        </View>
      )}
    </View>
  );
}

export function MorningListSection() {
  const c = useColors();
  const { t } = useT("profile");
  const list = useDataStore((s) => s.morningList);
  const markDone = useDataStore((s) => s.markMorningListDone);
  const [doneBusy, setDoneBusy] = useState(false);

  // Nothing read yet (or ever): the section stays out of the way.
  if (!list) return null;

  const questions = orderedQuestions(list.questions);

  const done = async () => {
    setDoneBusy(true);
    try {
      const result = await markDone();
      if (result.ok) useToastStore.getState().show(t("morningList.markedDone"), "success");
      else useToastStore.getState().show(result.error ?? t("morningList.doneFailed"), "error");
    } finally {
      setDoneBusy(false);
    }
  };

  return (
    <View style={{ marginHorizontal: Space.xl, marginBottom: Space.xl, gap: Space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
        <Mail size={14} color={c.primary} />
        <Text style={[Type.label, { color: c.primary }]}>{t("morningList.title")}</Text>
      </View>

      {isListEmpty(list) && <Text style={[Type.caption, { color: c.textDim }]}>{t("morningList.empty")}</Text>}

      {questions.length > 0 && (
        <View style={{ gap: Space.sm }}>
          <Text style={[Type.label, { color: c.textMuted }]}>{t("morningList.needsAnswer")}</Text>
          {questions.map((q) =>
            q.kind === "receipt" ? (
              <ReceiptQuestion key={`${q.kind}-${q.id}`} q={q} c={c} />
            ) : q.kind === "contact" ? (
              <ContactQuestion key={`${q.kind}-${q.id}`} q={q} c={c} />
            ) : (
              <FlagQuestion key={`${q.kind}-${q.id}`} q={q} c={c} />
            ),
          )}
        </View>
      )}

      {list.emails.length > 0 && (
        <View style={{ gap: Space.sm }}>
          <Text style={[Type.label, { color: c.textMuted }]}>{t("morningList.whatIDid")}</Text>
          {list.emails.map((e) => (
            <EmailEntry key={e.graphId} entry={e} c={c} />
          ))}
        </View>
      )}

      {list.truncated && <Text style={[Type.micro, { color: c.textDim }]}>{t("morningList.truncated")}</Text>}

      <View style={{ flexDirection: "row" }}>
        <SmallButton label={t("morningList.done")} primary disabled={doneBusy} onPress={() => void done()} c={c} />
      </View>
    </View>
  );
}
