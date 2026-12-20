/**
 * Log an offer on the client profile: for the client as a buyer (it goes with
 * their open buyer potential deal) or on their listing (it goes with their
 * latest listing). Checked and saved by core's writeOffer, the same as the
 * website. Shown in place inside the client's sheet (iOS shows one sheet at a
 * time).
 */
import { useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { localISODate } from "@agent-runway/core/lib/local-date";
import {
  DEAL_CONDITION_KINDS,
  OFFER_LOST_REASONS,
  OFFER_RESULTS,
  OFFER_SIDES,
} from "@agent-runway/core/lib/offers";
import { writeOffer, type OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import { newRecordId } from "@agent-runway/core/lib/record-writers";
import type { OfferSide } from "@agent-runway/core/types/database";
import { supabase } from "@/lib/supabase";
import { Space } from "@/lib/theme";
import {
  blankOfferForm,
  offerInputFromForm,
  showCivicWarning,
  toggleCondition,
  type OfferFormState,
} from "@/lib/offers-view";
import { Button } from "@/components/ui/Button";
import { ChoicePills } from "@/components/ui/ChoicePills";
import { DateField } from "@/components/ui/DateField";
import { Input } from "@/components/ui/Input";
import { useSheetDirty } from "@/components/ui/Sheet";
import { MultiPills, OptionalPills } from "./Pills";
import { useOfferSave } from "./useOfferSave";
import { FormError, Warning } from "./parts";

export interface OfferFormProps {
  clientId: string;
  /** The client's open buyer potential deal, for a buyer offer. */
  buyerDealId: string | null;
  /** The client's latest listing, for a listing offer. */
  listing: { id: string; address: string | null } | null;
  initialSide: OfferSide;
  onSaved: (outcome: OfferWriteOutcome) => void;
  onCancel: () => void;
}

export function OfferForm({ clientId, buyerDealId, listing, initialSide, onSaved, onCancel }: OfferFormProps) {
  const { t } = useTranslation("clients");
  const [today] = useState(() => localISODate());
  // One id per form: a retry after a lost reply saves the offer once.
  const [rowId] = useState(() => newRecordId());
  const prefill = (side: OfferSide) => (side === "listing" ? listing?.address ?? "" : "");
  const [blank] = useState(() => blankOfferForm(initialSide, today, prefill(initialSide)));
  const [form, setForm] = useState<OfferFormState>(blank);
  const set = (p: Partial<OfferFormState>) => setForm((f) => ({ ...f, ...p }));
  const { saving, error, run } = useOfferSave(t("offers.offline"));

  useSheetDirty(JSON.stringify(form) !== JSON.stringify(blank));

  const changeSide = (side: OfferSide) =>
    setForm((f) => ({
      ...f,
      side,
      // The listing's address fills in when nothing has been typed yet.
      propertyAddress: f.propertyAddress.trim() === "" || f.propertyAddress === prefill(f.side) ? prefill(side) : f.propertyAddress,
    }));

  const save = async () => {
    const input = offerInputFromForm(form, { clientId, buyerDealId, listingId: listing?.id ?? null });
    const out = await run((userId) => writeOffer(supabase, userId, input, { id: rowId }));
    if (out) onSaved(out);
  };

  return (
    <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
      <ChoicePills
        label={t("offers.form.side")}
        options={OFFER_SIDES.map((s) => ({ value: s, label: t(`offers.sides.${s}`) }))}
        value={form.side}
        onChange={changeSide}
      />

      <View style={{ gap: Space.xs }}>
        <Input
          label={t("offers.form.address")}
          value={form.propertyAddress}
          onChange={(propertyAddress) => set({ propertyAddress })}
          placeholder={t("offers.form.addressPlaceholder")}
          autoCapitalize="words"
        />
        {showCivicWarning(form.propertyAddress) && <Warning text={t("offers.noCivicNumber")} />}
      </View>

      <View style={{ flexDirection: "row", gap: Space.md }}>
        <View style={{ flex: 1 }}>
          <Input label={t("offers.form.listPrice")} value={form.listPrice} onChange={(listPrice) => set({ listPrice })} placeholder={t("offers.form.pricePlaceholder")} keyboardType="numeric" />
        </View>
        <View style={{ flex: 1 }}>
          <Input label={t("offers.form.offerPrice")} value={form.offerPrice} onChange={(offerPrice) => set({ offerPrice })} placeholder={t("offers.form.pricePlaceholder")} keyboardType="numeric" />
        </View>
      </View>
      <Input label={t("offers.form.escalationCap")} value={form.escalationCap} onChange={(escalationCap) => set({ escalationCap })} keyboardType="numeric" />

      <DateField label={t("offers.form.offerDate")} value={form.offerDate} onChange={(offerDate) => set({ offerDate })} />
      <Input label={t("offers.form.competingOffers")} value={form.competingOffers} onChange={(competingOffers) => set({ competingOffers })} keyboardType="number-pad" />

      <MultiPills
        label={t("offers.form.conditions")}
        options={DEAL_CONDITION_KINDS.map((k) => ({ value: k, label: t(`offers.conditions.${k}`) }))}
        value={form.conditions}
        onToggle={(k) => setForm((f) => ({ ...f, conditions: toggleCondition(f.conditions, k) }))}
      />

      <ChoicePills
        label={t("offers.form.result")}
        options={OFFER_RESULTS.map((r) => ({ value: r, label: t(`offers.results.${r}`) }))}
        value={form.result}
        onChange={(result) => set({ result })}
      />
      {form.result === "lost" && (
        <>
          <OptionalPills
            label={t("offers.form.lostReason")}
            options={OFFER_LOST_REASONS.map((r) => ({ value: r, label: t(`offers.lostReasons.${r}`) }))}
            value={form.lostReason}
            onChange={(lostReason) => set({ lostReason })}
          />
          <Input label={t("offers.form.winningPrice")} value={form.winningPrice} onChange={(winningPrice) => set({ winningPrice })} keyboardType="numeric" />
        </>
      )}

      <Input label={t("offers.form.notes")} value={form.notes} onChange={(notes) => set({ notes })} multiline />

      {error && <FormError text={error} />}
      <View style={{ gap: Space.sm }}>
        <Button label={saving ? t("offers.form.saving") : t("offers.form.save")} onPress={save} loading={saving} icon="checkmark" />
        <Button label={t("offers.form.cancel")} variant="ghost" onPress={onCancel} disabled={saving} />
      </View>
    </View>
  );
}
