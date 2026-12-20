/**
 * Log a showing of the seller's listing by another agent: the day, who showed
 * it, their brokerage, how interested the buyer was and the feedback. Saved
 * by core's writeListingShowing against the client's latest listing, the same
 * as the website. Shown in place inside the client's sheet.
 */
import { useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { LISTING_INTERESTS } from "@agent-runway/core/lib/offers";
import { writeListingShowing, type OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import { newRecordId } from "@agent-runway/core/lib/record-writers";
import type { ListingInterest } from "@agent-runway/core/types/database";
import { supabase } from "@/lib/supabase";
import { useColors, Space, Type } from "@/lib/theme";
import { showCivicWarning } from "@/lib/offers-view";
import { Button } from "@/components/ui/Button";
import { DateField } from "@/components/ui/DateField";
import { Input } from "@/components/ui/Input";
import { useSheetDirty } from "@/components/ui/Sheet";
import { OptionalPills } from "./Pills";
import { useOfferSave } from "./useOfferSave";
import { FormError, Warning } from "./parts";

interface ShowingState {
  showingDate: string;
  showingAgent: string;
  brokerage: string;
  interest: ListingInterest | null;
  feedback: string;
}

export function ListingShowingForm({
  clientId,
  listing,
  onSaved,
  onCancel,
}: {
  clientId: string;
  listing: { id: string; address: string | null };
  onSaved: (outcome: OfferWriteOutcome) => void;
  onCancel: () => void;
}) {
  const c = useColors();
  const { t } = useTranslation("clients");
  const [rowId] = useState(() => newRecordId());
  const [blank] = useState<ShowingState>(() => ({ showingDate: localISODate(), showingAgent: "", brokerage: "", interest: null, feedback: "" }));
  const [form, setForm] = useState<ShowingState>(blank);
  const set = (p: Partial<ShowingState>) => setForm((f) => ({ ...f, ...p }));
  const { saving, error, run } = useOfferSave(t("offers.showingOffline"));

  useSheetDirty(JSON.stringify(form) !== JSON.stringify(blank));

  const save = async () => {
    const out = await run((userId) =>
      writeListingShowing(
        supabase,
        userId,
        {
          clientId,
          listingAppointmentId: listing.id,
          showingDate: form.showingDate,
          showingAgent: form.showingAgent,
          brokerage: form.brokerage,
          interest: form.interest,
          feedback: form.feedback,
        },
        { id: rowId },
      ),
    );
    if (out) onSaved(out);
  };

  return (
    <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
      <View style={{ gap: Space.xs }}>
        <Text style={[Type.bodyBold, { color: c.text }]}>
          {listing.address ? t("offers.showing.of", { address: listing.address }) : t("offers.showing.ofListing")}
        </Text>
        {showCivicWarning(listing.address ?? "") && <Warning text={t("offers.noCivicNumber")} />}
      </View>

      <DateField label={t("offers.showing.date")} value={form.showingDate} onChange={(showingDate) => set({ showingDate })} />
      <Input label={t("offers.showing.agent")} value={form.showingAgent} onChange={(showingAgent) => set({ showingAgent })} autoCapitalize="words" />
      <Input label={t("offers.showing.brokerage")} value={form.brokerage} onChange={(brokerage) => set({ brokerage })} autoCapitalize="words" />
      <OptionalPills
        label={t("offers.showing.interest")}
        options={LISTING_INTERESTS.map((i) => ({ value: i, label: t(`offers.interests.${i}`) }))}
        value={form.interest}
        onChange={(interest) => set({ interest })}
      />
      <Input label={t("offers.showing.feedback")} value={form.feedback} onChange={(feedback) => set({ feedback })} multiline />

      {error && <FormError text={error} />}
      <View style={{ gap: Space.sm }}>
        <Button label={saving ? t("offers.showing.saving") : t("offers.showing.save")} onPress={save} loading={saving} icon="checkmark" />
        <Button label={t("offers.form.cancel")} variant="ghost" onPress={onCancel} disabled={saving} />
      </View>
    </View>
  );
}
