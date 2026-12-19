/**
 * Add a potential deal: a listing appointment, a buyer or a referral, the
 * website's three (its Add Opportunity form). What each needs and saves is
 * core's lib/potential-deal, shared with the website.
 */
import { useState } from "react";
import { Alert, View } from "react-native";
import { useTranslation } from "react-i18next";
import {
  blankPotentialDeal,
  defaultOddsText,
  POTENTIAL_DEAL_KINDS,
  potentialDealFields,
  type PotentialDealForm,
} from "@agent-runway/core/lib/potential-deal";
import { localISODate } from "@agent-runway/core/lib/local-date";
import type { OpportunityType, ReferralType } from "@agent-runway/core/types/database";
import { useDataStore } from "@/stores/data-store";
import { Space } from "@/lib/theme";
import { ClientNameField } from "@/components/ClientNameField";
import { Button } from "@/components/ui/Button";
import { ChoicePills } from "@/components/ui/ChoicePills";
import { DateField } from "@/components/ui/DateField";
import { Input } from "@/components/ui/Input";
import { QuarterField } from "@/components/ui/QuarterField";
import { Sheet, useSheetDirty } from "@/components/ui/Sheet";

const REFERRAL_TYPES: readonly ReferralType[] = ["buyer", "seller", "unknown"];

function PotentialDealFields({ onSaved }: { onSaved: () => void }) {
  const { t } = useTranslation("deals");
  const { t: tCommon } = useTranslation("common");
  const addPotentialDeal = useDataStore((s) => s.addPotentialDeal);
  const [today] = useState(() => localISODate());
  const [kind, setKind] = useState<OpportunityType>("listing_appointment");
  const [form, setForm] = useState<PotentialDealForm>(() => blankPotentialDeal("listing_appointment", today));
  const [saving, setSaving] = useState(false);
  const set = (p: Partial<PotentialDealForm>) => setForm((f) => ({ ...f, ...p }));

  useSheetDirty(JSON.stringify(form) !== JSON.stringify(blankPotentialDeal(kind, today)));

  const changeKind = (next: OpportunityType) => {
    // What was typed stays; odds nobody has changed follow the kind.
    setForm((f) => (f.odds === defaultOddsText(kind) ? { ...f, odds: defaultOddsText(next) } : f));
    setKind(next);
  };

  const save = async () => {
    const checked = potentialDealFields(kind, form, today);
    if (!checked.ok) {
      const { problem } = checked;
      Alert.alert(
        t("potential.checkTitle"),
        t(problem === "client_not_picked" && kind === "listing_appointment" ? "potential.problems.seller_not_picked" : `potential.problems.${problem}`),
      );
      return;
    }
    setSaving(true);
    const ok = await addPotentialDeal(kind, checked.fields);
    setSaving(false);
    if (ok) onSaved(); // if not, a toast says why and what was typed stays
  };

  return (
    <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
      <ChoicePills
        options={POTENTIAL_DEAL_KINDS.map((k) => ({ value: k, label: t(`potential.kinds.${k}`) }))}
        value={kind}
        onChange={changeKind}
      />

      {kind === "listing_appointment" && (
        <Input label={t("addDeal.addressLabel")} value={form.address} onChange={(address) => set({ address })} placeholder={t("addDeal.addressPlaceholder")} />
      )}
      {kind !== "referral" && (
        <ClientNameField
          label={t(kind === "buyer_prospect" ? "potential.buyer" : "potential.seller")}
          value={form.client.name}
          onChange={(name) => set({ client: { id: null, name } })}
          onPick={(client) => set({ client })}
          placeholder={t("potential.clientPlaceholder")}
        />
      )}
      {kind === "referral" && (
        <>
          <Input label={t("potential.referredName")} value={form.referredName} onChange={(referredName) => set({ referredName })} autoCapitalize="words" />
          <ClientNameField
            label={t("potential.referrer")}
            value={form.referrer.name}
            onChange={(name) => set({ referrer: { id: null, name } })}
            onPick={(referrer) => set({ referrer })}
          />
          <ChoicePills
            label={t("potential.referralType")}
            options={REFERRAL_TYPES.map((r) => ({ value: r, label: t(`potential.referralTypes.${r}`) }))}
            value={form.referralType}
            onChange={(referralType) => set({ referralType })}
          />
        </>
      )}
      {kind !== "buyer_prospect" && (
        <DateField
          label={t(kind === "referral" ? "potential.referralDate" : "potential.appointmentDate")}
          value={form.date}
          onChange={(date) => set({ date })}
          pastShortcuts={kind === "referral"}
        />
      )}
      {kind === "buyer_prospect" && (
        <Input label={t("potential.addressOptional")} value={form.address} onChange={(address) => set({ address })} placeholder={t("addDeal.addressPlaceholder")} />
      )}
      <Input
        label={t(kind === "listing_appointment" ? "potential.listPrice" : "detail.estimatedPrice")}
        value={form.price}
        onChange={(price) => set({ price })}
        placeholder={t("addDeal.pricePlaceholder")}
        keyboardType="numeric"
      />
      <View style={{ flexDirection: "row", gap: Space.md }}>
        <View style={{ flex: 1 }}>
          <Input label={t("addDeal.commissionLabel")} value={form.commission} onChange={(commission) => set({ commission })} placeholder={t("addDeal.commissionPlaceholder")} keyboardType="numeric" />
        </View>
        <View style={{ flex: 1 }}>
          <Input label={t("potential.odds")} value={form.odds} onChange={(odds) => set({ odds })} placeholder={defaultOddsText(kind)} keyboardType="numeric" />
        </View>
      </View>
      <QuarterField label={t("edit.expectedQuarterLabel")} notSureLabel={t("edit.notSureYet")} value={form.expectedClose} onChange={(expectedClose) => set({ expectedClose })} />
      <Input label={t("potential.notes")} value={form.notes} onChange={(notes) => set({ notes })} multiline />

      <Button label={saving ? tCommon("actions.saving") : tCommon("actions.save")} onPress={save} loading={saving} icon="checkmark" />
    </View>
  );
}

export function PotentialDealSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { t } = useTranslation("deals");
  // Mounted only while open, so each one starts blank.
  return (
    <Sheet visible={visible} onClose={onClose} title={t("potential.title")} maxHeight="95%">
      {visible && <PotentialDealFields onSaved={onClose} />}
    </Sheet>
  );
}
