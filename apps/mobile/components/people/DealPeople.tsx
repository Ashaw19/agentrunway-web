/**
 * People on this deal, inside a pipeline deal's or transaction's sheet on the
 * phone: the other realtor and their side (listing agent or buyer's agent),
 * the lawyer, the lender... The phone's half of web's deal documents panel
 * (components/deal-documents/deal-people-section.tsx), through the same core
 * writers.
 *
 * Everything happens inside the sheet it sits in: iOS shows one sheet at a
 * time, so picking someone or adding someone new swaps this section's view
 * instead of opening another sheet.
 */

import { useEffect, useMemo, useState } from "react";
import { Alert, Linking, Pressable, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { AgentSide, WorkContact } from "@agent-runway/core/types/database";
import type { DealRef } from "@agent-runway/core/lib/deal-documents/deal-files";
import { isRealtorRole, likelyOtherAgentSide, workContactSearchFields } from "@agent-runway/core/lib/work-contacts";
import type { DealPartyWithPerson } from "@agent-runway/core/lib/work-contact-writers";
import { useT } from "@/lib/useT";
import { useColors, Radius, Space, Type } from "@/lib/theme";
import { Button } from "@/components/ui";
import { PersonForm } from "./PersonForm";
import { telUrl } from "@/lib/people-view";
import { usePeopleStore } from "@/stores/people-store";

type View_ = { step: "list" } | { step: "pick" } | { step: "new" } | { step: "confirm"; person: WorkContact; side: AgentSide | null };

const SIDE_CHOICES: (AgentSide | null)[] = ["listing", "buyer", null];

export function DealPeople({ dealRef, dealSide }: { dealRef: DealRef; dealSide: "buyer" | "seller" | "both" }) {
  const c = useColors();
  const { t } = useT("clients");
  const { people, loaded, load, onDeal, addToDeal, setSide, removeFromDeal } = usePeopleStore();
  const [parties, setParties] = useState<DealPartyWithPerson[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<View_>({ step: "list" });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    const res = await onDeal(dealRef);
    setFailed(res === null);
    setParties(res ?? []);
  };

  // Keyed by its deal where it is used, so a different deal starts afresh.
  useEffect(() => {
    let live = true;
    onDeal(dealRef).then((res) => {
      if (!live) return;
      setFailed(res === null);
      setParties(res ?? []);
    });
    return () => {
      live = false;
    };
  }, []);

  const startPick = () => {
    if (!loaded) load();
    setQuery("");
    setView({ step: "pick" });
  };

  const choose = (person: WorkContact) =>
    setView({ step: "confirm", person, side: isRealtorRole(person.role) ? likelyOtherAgentSide(dealSide) : null });

  const add = async (person: WorkContact, side: AgentSide | null) => {
    setBusy(true);
    const ok = await addToDeal(dealRef, person.id, person.role, side);
    setBusy(false);
    if (ok) {
      setView({ step: "list" });
      await refresh();
    }
  };

  const changeSide = async (party: DealPartyWithPerson, side: AgentSide | null) => {
    if (party.agent_side === side) return;
    if (await setSide(party.id, side)) {
      setParties((ps) => (ps ?? []).map((p) => (p.id === party.id ? { ...p, agent_side: side } : p)));
    }
  };

  const confirmRemove = (party: DealPartyWithPerson) => {
    const name = party.work_contact?.name ?? "";
    Alert.alert(t("people.removeConfirmTitle", { name }), t("people.removeConfirmBody"), [
      { text: t("people.cancel"), style: "cancel" },
      {
        text: t("people.remove"),
        style: "destructive",
        onPress: async () => {
          if (await removeFromDeal(party.id)) setParties((ps) => (ps ?? []).filter((p) => p.id !== party.id));
        },
      },
    ]);
  };

  const pickable = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const onIt = new Set((parties ?? []).map((p) => `${p.work_contact_id}:${p.role}`));
    return people
      .filter((p) => !onIt.has(`${p.id}:${p.role}`))
      .filter((p) => !needle || workContactSearchFields(p).some((f) => (f ?? "").toLowerCase().includes(needle)))
      .slice(0, 30);
  }, [people, parties, query]);

  const heading = (
    <Text style={[Type.label, { color: c.textMuted }]}>{t("people.onDeal")}</Text>
  );

  if (view.step === "new") {
    return (
      <View style={{ gap: Space.md }}>
        {heading}
        <PersonForm onSaved={choose} onCancel={() => setView({ step: "pick" })} />
      </View>
    );
  }

  if (view.step === "confirm") {
    const realtor = isRealtorRole(view.person.role);
    return (
      <View style={{ gap: Space.md }}>
        {heading}
        <Text style={[Type.bodyBold, { color: c.text }]}>{view.person.name}</Text>
        <Text style={[Type.caption, { color: c.textDim }]}>
          {[t(`people.roles.${view.person.role}`), view.person.company].filter(Boolean).join(" · ")}
        </Text>
        {realtor && (
          <View style={{ gap: Space.xs }}>
            <Text style={[Type.caption, { color: c.textMuted }]}>{t("people.theirSide")}</Text>
            <SideChips value={view.side} onChange={(side) => setView({ ...view, side })} />
          </View>
        )}
        <Button label={t("people.addButton")} onPress={() => add(view.person, view.side)} loading={busy} icon="person-add" />
        <Button label={t("people.cancel")} variant="ghost" onPress={() => setView({ step: "pick" })} disabled={busy} />
      </View>
    );
  }

  if (view.step === "pick") {
    return (
      <View style={{ gap: Space.md }}>
        {heading}
        <Text style={[Type.bodyBold, { color: c.text }]}>{t("people.pickTitle")}</Text>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t("people.pickSearch")}
          placeholderTextColor={c.textDim}
          autoCorrect={false}
          accessibilityLabel={t("people.pickSearch")}
          style={[
            Type.body,
            {
              color: c.text,
              paddingHorizontal: Space.md,
              paddingVertical: Space.md,
              borderRadius: Radius.md,
              borderWidth: 1,
              borderColor: c.cardBorder,
              backgroundColor: c.card,
            },
          ]}
        />
        {pickable.map((p) => (
          <Pressable
            key={p.id}
            onPress={() => choose(p)}
            accessibilityRole="button"
            style={({ pressed }) => ({
              padding: Space.md,
              borderRadius: Radius.md,
              borderWidth: 1,
              borderColor: c.cardBorder,
              backgroundColor: c.card,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={1}>
              {p.name}
            </Text>
            <Text style={[Type.caption, { color: c.textDim }]} numberOfLines={1}>
              {[t(`people.roles.${p.role}`), p.company].filter(Boolean).join(" · ")}
            </Text>
          </Pressable>
        ))}
        <Button label={t("people.newPerson")} variant="secondary" icon="person-add-outline" onPress={() => setView({ step: "new" })} />
        <Button label={t("people.cancel")} variant="ghost" onPress={() => setView({ step: "list" })} />
      </View>
    );
  }

  return (
    <View style={{ gap: Space.sm }}>
      {heading}
      {parties === null ? null : failed ? (
        <Text style={[Type.caption, { color: c.danger }]}>{t("people.loadDealFailed")}</Text>
      ) : parties.length === 0 ? (
        <Text style={[Type.caption, { color: c.textDim }]}>{t("people.nobodyOnDeal")}</Text>
      ) : (
        parties.map((party) => {
          const person = party.work_contact;
          if (!person) return null;
          const realtor = isRealtorRole(party.role);
          const call = telUrl(person.phone) ?? telUrl(person.office_phone);
          return (
            <View
              key={party.id}
              style={{
                gap: Space.sm,
                padding: Space.md,
                borderRadius: Radius.md,
                borderWidth: 1,
                borderColor: c.cardBorder,
                backgroundColor: c.card,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={1}>
                    {person.name}
                  </Text>
                  <Text style={[Type.caption, { color: c.textDim }]} numberOfLines={1}>
                    {[
                      realtor && party.agent_side ? t(`people.sides.${party.agent_side}`) : t(`people.roles.${party.role}`),
                      person.company,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
                {call && (
                  <Pressable
                    onPress={() => Linking.openURL(call)}
                    accessibilityRole="link"
                    accessibilityLabel={`${t("people.actions.call")} ${person.name}`}
                    hitSlop={8}
                  >
                    <Ionicons name="call" size={20} color={c.primary} />
                  </Pressable>
                )}
                <Pressable
                  onPress={() => confirmRemove(party)}
                  accessibilityRole="button"
                  accessibilityLabel={`${t("people.remove")}: ${person.name}`}
                  hitSlop={8}
                >
                  <Ionicons name="close-circle-outline" size={22} color={c.textDim} />
                </Pressable>
              </View>
              {realtor && <SideChips value={party.agent_side} onChange={(side) => changeSide(party, side)} />}
            </View>
          );
        })
      )}
      <Button label={t("people.addToDeal")} variant="ghost" icon="person-add-outline" onPress={startPick} />
    </View>
  );
}

function SideChips({ value, onChange }: { value: AgentSide | null; onChange: (side: AgentSide | null) => void }) {
  const c = useColors();
  const { t } = useT("clients");
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
      {SIDE_CHOICES.map((side) => {
        const on = side === value;
        return (
          <Pressable
            key={side ?? "none"}
            onPress={() => onChange(side)}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            style={{
              paddingHorizontal: Space.md,
              paddingVertical: Space.xs + 2,
              borderRadius: Radius.pill,
              borderWidth: 1,
              borderColor: on ? c.primary : c.cardBorder,
              backgroundColor: on ? c.primaryDim : "transparent",
            }}
          >
            <Text style={[Type.caption, { color: on ? c.primary : c.textSecondary, fontWeight: on ? "700" : "500" }]}>
              {side ? t(`people.sides.${side}`) : t("people.sides.notSet")}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
