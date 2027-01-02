/**
 * One Flight Control card, opened: every way to reach the person, "Already in
 * touch?" for when it happened some other way, and the whole draft below (last,
 * so a long email never pushes the button off the screen).
 *
 * Added 2027-01-02. The agent texts friends on their birthday and would never
 * email them, and the card only offered the email.
 */
import { useRef, useState } from "react";
import { Alert, Linking, Platform, Pressable, Text, View } from "react-native";
import * as Haptics from "expo-haptics";
import { Mail, MessageSquare, Phone } from "lucide-react-native";
import { addDaysISO, localISODate } from "@agent-runway/core/lib/local-date";
import type { ContactedHow } from "@agent-runway/core/lib/queued-drafts";
import { CONSENT_LAPSING_TYPE } from "@agent-runway/core/lib/suggestion-dismissals";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { ChoicePills } from "@/components/ui/ChoicePills";
import { DateField } from "@/components/ui/DateField";
import { withConsent } from "@/lib/consent-prompt";
import { telUrl } from "@/lib/post-call";
import { smsUrl } from "@/lib/people-view";
import { textPhone } from "@/lib/send-queued-text";
import { Radius, Space, Type, useColors } from "@/lib/theme";
import { useT } from "@/lib/useT";
import { useDataStore, type OutreachItem } from "@/stores/data-store";
import { useToastStore } from "@/stores/toast-store";

type When = "today" | "yesterday" | "other";

export function ReachOutSheet({
  item,
  visible,
  about,
  onSendDraft,
  onClose,
}: {
  /** The card that was opened. Give each opening its own `key`, so the choices start afresh. */
  item: OutreachItem;
  visible: boolean;
  /** What the draft is for, in words ("Birthday"). */
  about: string;
  /** Opens the draft itself: the email in Outlook, or the text in Messages. */
  onSendDraft: (item: OutreachItem) => void;
  onClose: () => void;
}) {
  const c = useColors();
  const { t } = useT("clients");
  const { t: tCommon } = useT("common");
  const markContactedInstead = useDataStore((s) => s.markContactedInstead);

  const [how, setHow] = useState<ContactedHow>("text");
  const [when, setWhen] = useState<When>("today");
  const [otherDay, setOtherDay] = useState(() => addDaysISO(localISODate(), -2));
  const [saving, setSaving] = useState(false);
  const sendAfterClose = useRef<OutreachItem | null>(null);

  const isText = item.channel === "sms";
  const name = item.clients?.name ?? "";
  const phone = textPhone(item);
  const subject = isText ? "" : item.final_subject || item.ai_subject || "";
  const body = item.final_body || item.ai_body || "";

  const openApp = (url: string | null, failed: "contact.phoneDidNotOpen" | "contact.messagesDidNotOpen") => {
    if (!url) {
      Alert.alert(t("contact.noPhone"), t("contact.noPhoneBody"));
      return;
    }
    Linking.openURL(url).catch(() => Alert.alert(name, t(failed, { value: phone ?? "" })));
  };
  const call = () => {
    setHow("call");
    openApp(telUrl(phone), "contact.phoneDidNotOpen");
  };
  // Messages and Outlook can't open over a sheet that is still on screen.
  const sendDraft = () => {
    if (Platform.OS === "ios") sendAfterClose.current = item;
    else onSendDraft(item);
    onClose();
  };
  const text = () => {
    if (isText) {
      sendDraft();
      return;
    }
    const url = smsUrl(phone);
    if (!url) {
      openApp(null, "contact.messagesDidNotOpen");
      return;
    }
    void withConsent({
      client: { id: item.client_id, name, phone },
      type: "text",
      open: () => {
        setHow("text");
        openApp(url, "contact.messagesDidNotOpen");
      },
      call,
      t,
      tCommon,
    });
  };

  const mark = async () => {
    const today = localISODate();
    const day = when === "today" ? today : when === "yesterday" ? addDaysISO(today, -1) : otherDay;
    if (day > today) {
      useToastStore.getState().show(t("reachOut.future"), "error");
      return;
    }
    setSaving(true);
    const ok = await markContactedInstead(item, { how, day, about });
    setSaving(false);
    if (!ok) return; // a toast on the sheet says why
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    useToastStore.getState().show(t("reachOut.marked", { name }), "success");
    onClose();
  };

  const heading = (label: string) => <Text style={[Type.bodyBold, { color: c.text }]}>{label}</Text>;
  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      onDismiss={() => {
        const next = sendAfterClose.current;
        sendAfterClose.current = null;
        if (next) onSendDraft(next);
      }}
      title={name}
    >
      <View style={{ gap: Space.lg, paddingBottom: Space.md }}>
        <View style={{ gap: Space.sm }}>
          {heading(t("reachOut.reachOut"))}
          <View style={{ flexDirection: "row", gap: Space.sm }}>
            <Way label={t("contact.text")} Icon={MessageSquare} onPress={text} />
            <Way label={t("contact.call")} Icon={Phone} onPress={call} />
            {!isText && <Way label={t("contact.email")} Icon={Mail} onPress={sendDraft} />}
          </View>
        </View>

        <View style={{ gap: Space.md }}>
          {heading(t("reachOut.already"))}
          <ChoicePills
            label={t("reachOut.how")}
            value={how}
            onChange={setHow}
            options={[
              { value: "text", label: t("contact.text") },
              { value: "call", label: t("contact.call") },
              { value: "meeting", label: t("reachOut.inPerson") },
              { value: "email", label: t("contact.email") },
            ]}
          />
          <ChoicePills
            label={t("reachOut.when")}
            value={when}
            onChange={setWhen}
            options={[
              { value: "today", label: t("reachOut.today") },
              { value: "yesterday", label: t("reachOut.yesterday") },
              { value: "other", label: t("reachOut.otherDay") },
            ]}
          />
          {when === "other" && <DateField label={t("reachOut.day")} value={otherDay} onChange={setOtherDay} />}
          <Button label={t("reachOut.mark")} icon="checkmark-circle-outline" loading={saving} onPress={() => void mark()} />
          <Text style={[Type.caption, { color: c.textDim }]}>
            {t(item.opportunity_type === CONSENT_LAPSING_TYPE ? "reachOut.consentNote" : "reachOut.markHint")}
          </Text>
        </View>

        <View style={{ padding: Space.md, borderRadius: Radius.lg, backgroundColor: c.card, borderWidth: 1, borderColor: c.cardBorder, gap: Space.sm }}>
          {!!about && <Text style={[Type.caption, { color: c.textMuted }]}>{about}</Text>}
          {!!subject && <Text style={[Type.bodyBold, { color: c.text }]}>{subject}</Text>}
          <Text style={[Type.body, { color: c.textSecondary }]}>{body}</Text>
        </View>
      </View>
    </Sheet>
  );
}

/** One way to reach them: a third of the row, big enough for a thumb. */
function Way({ label, Icon, onPress }: { label: string; Icon: typeof Mail; onPress: () => void }) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flex: 1,
        alignItems: "center",
        gap: Space.xs,
        paddingVertical: Space.md,
        borderRadius: Radius.lg,
        backgroundColor: c.primaryDim,
        borderWidth: 1,
        borderColor: c.primaryBorder,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Icon size={20} color={c.primary} />
      <Text style={[Type.caption, { color: c.primary, fontWeight: "700" }]}>{label}</Text>
    </Pressable>
  );
}
