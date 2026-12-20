/**
 * One offer, opened from the client profile: set its result (lost with the
 * reason and winning price), record that an accepted offer fell through (the
 * day and the condition), or delete it. Saved by core's updateOffer and
 * deleteOffer, the same as the website. Shown in place inside the sheet.
 */
import { useState } from "react";
import { Alert, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { DEAL_CONDITION_KINDS, OFFER_LOST_REASONS, OFFER_RESULTS } from "@agent-runway/core/lib/offers";
import { deleteOffer, updateOffer, type OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import type { Offer } from "@agent-runway/core/types/database";
import { supabase } from "@/lib/supabase";
import { fmtCurrency, useColors, Radius, Space, Type } from "@/lib/theme";
import { offerChangesFromPick, resultPickFromOffer, type OfferResultPick } from "@/lib/offers-view";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ChoicePills } from "@/components/ui/ChoicePills";
import { DateField } from "@/components/ui/DateField";
import { Input } from "@/components/ui/Input";
import { useSheetDirty } from "@/components/ui/Sheet";
import { OptionalPills } from "./Pills";
import { useOfferSave } from "./useOfferSave";
import { FormError, shortDay, useResultColor } from "./parts";

export function OfferDetail({
  offer,
  onSaved,
  onDeleted,
  onCancel,
}: {
  offer: Offer;
  onSaved: (outcome: OfferWriteOutcome) => void;
  onDeleted: () => void;
  onCancel: () => void;
}) {
  const c = useColors();
  const { t, i18n } = useTranslation("clients");
  const resultColor = useResultColor();
  const [today] = useState(() => localISODate());
  const [start] = useState(() => resultPickFromOffer(offer, today));
  const [pick, setPick] = useState<OfferResultPick>(start);
  const set = (p: Partial<OfferResultPick>) => setPick((s) => ({ ...s, ...p }));
  const save = useOfferSave(t("offers.changeOffline"));
  const remove = useOfferSave(t("offers.changeOffline"));
  const busy = save.saving || remove.saving;
  const failure = save.error ?? remove.error;

  useSheetDirty(JSON.stringify(pick) !== JSON.stringify(start));

  const day = (iso: string) => shortDay(iso, i18n.language);
  const collapsed = !!offer.collapsed_on;

  const saveChanges = async () => {
    const changes = offerChangesFromPick(offer, pick, today);
    const out = await save.run((userId) => updateOffer(supabase, userId, offer.id, changes));
    if (out) onSaved(out);
  };

  const confirmDelete = () => {
    Alert.alert(t("offers.detail.deleteTitle"), t("offers.detail.deleteBody"), [
      { text: t("offers.detail.cancel"), style: "cancel" },
      {
        text: t("offers.detail.deleteConfirm"),
        style: "destructive",
        onPress: async () => {
          const out = await remove.run((userId) => deleteOffer(supabase, userId, offer.id));
          if (out) onDeleted();
        },
      },
    ]);
  };

  const facts = [
    offer.list_price != null ? t("offers.detail.listPrice", { amount: fmtCurrency(Number(offer.list_price)) }) : null,
    offer.escalation_cap != null ? t("offers.detail.escalation", { amount: fmtCurrency(Number(offer.escalation_cap)) }) : null,
    offer.competing_offers != null ? t("offers.detail.others", { n: offer.competing_offers }) : null,
  ].filter((f): f is string => !!f);

  return (
    <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
      {/* What the offer was */}
      <View style={{ gap: Space.xs, padding: Space.md, borderRadius: Radius.md, borderWidth: 1, borderColor: c.cardBorder, backgroundColor: c.card }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
          <Text style={[Type.bodyBold, { color: c.text, flex: 1 }]}>{offer.property_address}</Text>
          <Badge
            label={collapsed ? t("offers.fellThroughBadge") : t(`offers.results.${offer.result}`)}
            color={resultColor(offer.result, collapsed)}
            size="sm"
          />
        </View>
        <Text style={[Type.caption, { color: c.textSecondary }]}>
          {t(`offers.sideLong.${offer.side}`)} · {offer.offer_price != null ? fmtCurrency(Number(offer.offer_price)) : ""} · {day(offer.offer_date)}
        </Text>
        {facts.length > 0 && <Text style={[Type.caption, { color: c.textMuted }]}>{facts.join(" · ")}</Text>}
        <Text style={[Type.caption, { color: c.textMuted }]}>
          {offer.conditions.length > 0 ? offer.conditions.map((k) => t(`offers.conditions.${k}`)).join(", ") : t("offers.detail.noConditions")}
        </Text>
        {offer.result === "lost" && offer.winning_price != null && (
          <Text style={[Type.caption, { color: c.textMuted }]}>{t("offers.detail.winning", { amount: fmtCurrency(Number(offer.winning_price)) })}</Text>
        )}
        {collapsed && offer.collapsed_on && (
          <Text style={[Type.caption, { color: c.danger }]}>
            {t("offers.detail.fellThroughLine", {
              date: day(offer.collapsed_on),
              condition: t(`offers.conditions.${offer.collapse_condition ?? "other"}`),
            })}
          </Text>
        )}
        {!!offer.notes && <Text style={[Type.caption, { color: c.textSecondary }]}>{offer.notes}</Text>}
      </View>

      {/* Its result */}
      <ChoicePills
        label={t("offers.detail.result")}
        options={OFFER_RESULTS.map((r) => ({ value: r, label: t(`offers.results.${r}`) }))}
        value={pick.result}
        onChange={(result) => set({ result })}
      />
      {pick.result === "lost" && (
        <>
          <OptionalPills
            label={t("offers.form.lostReason")}
            options={OFFER_LOST_REASONS.map((r) => ({ value: r, label: t(`offers.lostReasons.${r}`) }))}
            value={pick.lostReason}
            onChange={(lostReason) => set({ lostReason })}
          />
          <Input label={t("offers.form.winningPrice")} value={pick.winningPrice} onChange={(winningPrice) => set({ winningPrice })} keyboardType="numeric" />
        </>
      )}

      {/* An accepted offer that fell through */}
      {pick.result === "accepted" && (
        <View style={{ gap: Space.md }}>
          <Button
            label={t("offers.detail.fellThrough")}
            variant={pick.fellThrough ? "danger" : "secondary"}
            icon={pick.fellThrough ? "close-circle" : "alert-circle-outline"}
            onPress={() => set({ fellThrough: !pick.fellThrough })}
          />
          {pick.fellThrough && (
            <>
              <DateField label={t("offers.detail.fellThroughOn")} value={pick.collapsedOn} onChange={(collapsedOn) => set({ collapsedOn })} />
              <OptionalPills
                label={t("offers.detail.fellThroughCondition")}
                options={[
                  // The offer's own conditions first.
                  ...offer.conditions,
                  ...DEAL_CONDITION_KINDS.filter((k) => !offer.conditions.includes(k)),
                ].map((k) => ({ value: k, label: t(`offers.conditions.${k}`) }))}
                value={pick.collapseCondition}
                onChange={(collapseCondition) => set({ collapseCondition })}
              />
            </>
          )}
        </View>
      )}

      {failure && <FormError text={failure} />}
      <View style={{ gap: Space.sm }}>
        <Button label={save.saving ? t("offers.detail.saving") : t("offers.detail.save")} onPress={saveChanges} loading={save.saving} disabled={busy} icon="checkmark" />
        <Button label={remove.saving ? t("offers.detail.deleting") : t("offers.detail.delete")} variant="danger" onPress={confirmDelete} loading={remove.saving} disabled={busy} icon="trash-outline" />
        <Button label={t("offers.detail.cancel")} variant="ghost" onPress={onCancel} disabled={busy} />
      </View>
    </View>
  );
}
