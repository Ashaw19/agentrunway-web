/**
 * Add or edit someone in People I work with, on the phone. The same fields as
 * web's form (components/people/person-fields.tsx): for a realtor, Brokerage
 * and Cell, plus Office phone, Website and On my team. Saved through core's
 * writer (stores/people-store.ts), so a phone save and a web save agree.
 *
 * Used on its own screen and inside a deal's sheet (iOS shows one sheet at a
 * time, so it never opens a sheet of its own).
 */

import { useMemo, useState } from "react";
import { Pressable, ScrollView, Switch, Text, View } from "react-native";
import type { WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import {
  REALTOR_ROLE,
  WORK_CONTACT_ROLES,
  isClosingDateRole,
  isRealtorRole,
} from "@agent-runway/core/lib/work-contacts";
import { useT } from "@/lib/useT";
import { useColors, Radius, Space, Type } from "@/lib/theme";
import { Button, Input } from "@/components/ui";
import { useSheetDirty } from "@/components/ui/Sheet";
import { useChangedSince } from "@/hooks/useChangedSince";
import { usePeopleStore } from "@/stores/people-store";

export function PersonForm({
  initial,
  defaultRole = REALTOR_ROLE,
  onSaved,
  onCancel,
}: {
  initial?: WorkContact | null;
  defaultRole?: WorkContactRole;
  onSaved: (person: WorkContact) => void;
  onCancel: () => void;
}) {
  const c = useColors();
  const { t } = useT("clients");
  const save = usePeopleStore((s) => s.save);

  const [name, setName] = useState(initial?.name ?? "");
  const [role, setRole] = useState<WorkContactRole>(initial?.role ?? defaultRole);
  const [company, setCompany] = useState(initial?.company ?? "");
  const [phone, setPhone] = useState(initial?.phone ?? "");
  const [officePhone, setOfficePhone] = useState(initial?.office_phone ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [website, setWebsite] = useState(initial?.website ?? "");
  const [onMyTeam, setOnMyTeam] = useState(initial?.on_my_team ?? false);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  // A new person is trusted, as on web. On an edit the answer is sent only
  // when it is changed here, so an unanswered person stays unanswered.
  const [trusted, setTrusted] = useState(initial ? !!initial.confirmed_at : true);
  const [trustTouched, setTrustTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>();

  useSheetDirty(useChangedSince(initial?.id, [name, role, company, phone, officePhone, email, website, onMyTeam, notes, trusted]));

  const realtor = isRealtorRole(role);
  const roles = useMemo(() => WORK_CONTACT_ROLES.map((r) => r.id), []);

  const submit = async () => {
    if (!name.trim()) {
      setNameError(t("people.errors.name"));
      return;
    }
    setSaving(true);
    const saved = await save({
      id: initial?.id,
      name,
      role,
      company,
      phone,
      officePhone: realtor ? officePhone : initial?.office_phone ?? null,
      website: realtor ? website : initial?.website ?? null,
      onMyTeam: realtor ? onMyTeam : false,
      email,
      notes,
      ...(!initial || trustTouched ? { trusted: isClosingDateRole(role) ? trusted : false } : {}),
    });
    setSaving(false);
    if (saved) onSaved(saved);
  };

  return (
    <View style={{ gap: Space.lg }}>
      <Input
        label={t("people.fields.name")}
        value={name}
        onChange={(v) => {
          setName(v);
          if (nameError) setNameError(undefined);
        }}
        autoCapitalize="words"
        error={nameError}
      />

      <View style={{ gap: Space.xs }}>
        <Text style={[Type.caption, { color: c.textMuted, marginLeft: Space.xs }]}>{t("people.fields.role")}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Space.sm }}>
          {roles.map((id) => {
            const on = id === role;
            return (
              <Pressable
                key={id}
                onPress={() => setRole(id)}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                style={{
                  paddingHorizontal: Space.md,
                  paddingVertical: Space.sm,
                  borderRadius: Radius.pill,
                  borderWidth: 1,
                  borderColor: on ? c.primary : c.cardBorder,
                  backgroundColor: on ? c.primaryDim : c.card,
                }}
              >
                <Text style={[Type.caption, { color: on ? c.primary : c.textSecondary, fontWeight: on ? "700" : "500" }]}>
                  {t(`people.roles.${id}`)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <Input
        label={realtor ? t("people.fields.brokerage") : t("people.fields.company")}
        value={company}
        onChange={setCompany}
        autoCapitalize="words"
      />
      <Input
        label={realtor ? t("people.fields.cell") : t("people.fields.phone")}
        value={phone}
        onChange={setPhone}
        keyboardType="phone-pad"
      />
      {realtor && (
        <Input label={t("people.fields.officePhone")} value={officePhone} onChange={setOfficePhone} keyboardType="phone-pad" />
      )}
      <Input
        label={t("people.fields.email")}
        value={email}
        onChange={setEmail}
        keyboardType="email-address"
        autoCapitalize="none"
      />
      {realtor && (
        <Input label={t("people.fields.website")} value={website} onChange={setWebsite} keyboardType="url" autoCapitalize="none" />
      )}

      {realtor && (
        <SwitchRow
          label={t("people.fields.onMyTeam")}
          help={t("people.fields.onMyTeamHelp")}
          value={onMyTeam}
          onChange={setOnMyTeam}
        />
      )}
      {isClosingDateRole(role) && (
        <SwitchRow
          label={t("people.fields.trusted")}
          value={trusted}
          onChange={(v) => {
            setTrusted(v);
            setTrustTouched(true);
          }}
        />
      )}

      <Input label={t("people.fields.notes")} value={notes} onChange={setNotes} multiline />

      <View style={{ gap: Space.sm }}>
        <Button label={saving ? t("people.saving") : t("people.save")} onPress={submit} loading={saving} icon="checkmark" />
        <Button label={t("people.cancel")} variant="ghost" onPress={onCancel} disabled={saving} />
      </View>
    </View>
  );
}

function SwitchRow({
  label,
  help,
  value,
  onChange,
}: {
  label: string;
  help?: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  const c = useColors();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: Space.md,
        padding: Space.lg,
        borderRadius: Radius.md,
        borderWidth: 1,
        borderColor: c.cardBorder,
        backgroundColor: c.card,
      }}
    >
      <View style={{ flex: 1 }}>
        <Text style={[Type.bodyBold, { color: c.text }]}>{label}</Text>
        {help ? <Text style={[Type.caption, { color: c.textDim, marginTop: 2 }]}>{help}</Text> : null}
      </View>
      <Switch
        value={value}
        onValueChange={onChange}
        trackColor={{ false: c.textFaint, true: c.primary }}
        thumbColor="#FFFFFF"
        ios_backgroundColor={c.textFaint}
        accessibilityLabel={label}
      />
    </View>
  );
}
