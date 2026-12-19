/**
 * People I work with: realtors, lawyers, lenders and others who are not
 * clients (web's /people). Opened from the menu on Clients.
 *
 * Phone scope (capture / glance / respond): find someone and call, text,
 * email or open their website; add or edit a person; see the deals they are
 * on. Adding realtors from a list and deleting a person stay on web.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Linking, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import type { WorkContact } from "@agent-runway/core/types/database";
import { REALTOR_ROLE, isRealtorRole } from "@agent-runway/core/lib/work-contacts";
import type { WorkContactDeal } from "@agent-runway/core/lib/work-contact-writers";
import { useT } from "@/lib/useT";
import { useColors, Radius, Space, Type } from "@/lib/theme";
import { Avatar, Button, EmptyState, Sheet } from "@/components/ui";
import { PersonForm } from "@/components/people/PersonForm";
import { PEOPLE_FILTERS, mailUrl, smsUrl, telUrl, visiblePeople, websiteUrl, type PeopleFilter } from "@/lib/people-view";
import { usePeopleStore } from "@/stores/people-store";
import { useToastStore } from "@/stores/toast-store";

type Open = { mode: "view"; person: WorkContact } | { mode: "edit"; person: WorkContact } | { mode: "new" } | null;

export default function PeopleScreen() {
  const c = useColors();
  const { t } = useT("clients");
  const { people, loaded, load } = usePeopleStore();
  const [filter, setFilter] = useState<PeopleFilter>("all");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [open, setOpen] = useState<Open>(null);

  // `personId` (a search result) opens that person, once.
  const router = useRouter();
  const { personId } = useLocalSearchParams<{ personId?: string }>();
  useEffect(() => {
    if (!personId) return;
    const person = people.find((p) => p.id === personId);
    if (person) setOpen({ mode: "view", person });
    if (person || loaded) router.setParams({ personId: undefined });
  }, [personId, people, loaded]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, []),
  );

  const shown = useMemo(() => visiblePeople(people, filter, query), [people, filter, query]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const sheetTitle =
    open?.mode === "new" ? t("people.newTitle") : open?.mode === "edit" ? t("people.editTitle") : open ? open.person.name : undefined;

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <ScrollView
        contentContainerStyle={{ padding: Space.xl, paddingBottom: 120, gap: Space.lg }}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={c.primary} />}
      >
        <Text style={[Type.caption, { color: c.textDim }]}>{t("people.subtitle")}</Text>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: Space.sm,
            paddingHorizontal: Space.md,
            borderRadius: Radius.md,
            borderWidth: 1,
            borderColor: c.cardBorder,
            backgroundColor: c.card,
          }}
        >
          <Ionicons name="search" size={18} color={c.textDim} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("people.searchPlaceholder")}
            placeholderTextColor={c.textDim}
            autoCorrect={false}
            clearButtonMode="while-editing"
            accessibilityLabel={t("people.searchPlaceholder")}
            style={[Type.body, { flex: 1, color: c.text, paddingVertical: Space.md }]}
          />
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: Space.sm }}>
          {PEOPLE_FILTERS.map((f) => {
            const on = f === filter;
            return (
              <Pressable
                key={f}
                onPress={() => setFilter(f)}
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
                  {t(`people.filters.${f}`)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        <Button label={t("people.add")} variant="secondary" icon="person-add-outline" onPress={() => setOpen({ mode: "new" })} />

        {loaded && people.length === 0 ? (
          <EmptyState icon="people-outline" title={t("people.emptyTitle")} subtitle={t("people.emptySubtitle")} />
        ) : loaded && shown.length === 0 ? (
          <Text style={[Type.body, { color: c.textDim, textAlign: "center", marginTop: Space.lg }]}>{t("people.noMatch")}</Text>
        ) : (
          <View style={{ gap: Space.sm }}>
            {shown.map((p) => (
              <PersonRow key={p.id} person={p} onPress={() => setOpen({ mode: "view", person: p })} />
            ))}
          </View>
        )}

        <Text style={[Type.caption, { color: c.textFaint, textAlign: "center", marginTop: Space.lg }]}>{t("people.fromAList")}</Text>
      </ScrollView>

      <Sheet visible={!!open} onClose={() => setOpen(null)} title={sheetTitle} maxHeight="95%">
        {open?.mode === "view" && (
          <PersonView key={open.person.id} person={open.person} onEdit={() => setOpen({ mode: "edit", person: open.person })} />
        )}
        {(open?.mode === "edit" || open?.mode === "new") && (
          <PersonForm
            initial={open.mode === "edit" ? open.person : null}
            defaultRole={REALTOR_ROLE}
            onSaved={(person) => {
              useToastStore.getState().show(t("people.saved"), "success");
              setOpen({ mode: "view", person });
            }}
            onCancel={() => setOpen(open.mode === "edit" ? { mode: "view", person: open.person } : null)}
          />
        )}
      </Sheet>
    </View>
  );
}

function PersonRow({ person, onPress }: { person: WorkContact; onPress: () => void }) {
  const c = useColors();
  const { t } = useT("clients");
  const line = [t(`people.roles.${person.role}`), person.company].filter(Boolean).join(" · ");
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${person.name}. ${line}`}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: Space.md,
        padding: Space.lg,
        borderRadius: Radius.lg,
        borderWidth: 1,
        borderColor: c.cardBorder,
        backgroundColor: c.card,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Avatar name={person.name} size="sm" />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={1}>
          {person.name}
        </Text>
        <Text style={[Type.caption, { color: c.textDim, marginTop: 2 }]} numberOfLines={1}>
          {line}
          {isRealtorRole(person.role) && person.on_my_team ? ` · ${t("people.myTeam")}` : ""}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={16} color={c.textFaint} />
    </Pressable>
  );
}

/** One person: buttons to reach them, their details, and the deals they are on. */
function PersonView({ person, onEdit }: { person: WorkContact; onEdit: () => void }) {
  const c = useColors();
  const { t } = useT(["clients", "deals"]);
  const dealsFor = usePeopleStore((s) => s.dealsFor);
  const [deals, setDeals] = useState<WorkContactDeal[] | null>(null);
  const realtor = isRealtorRole(person.role);

  useEffect(() => {
    let live = true;
    dealsFor(person.id).then((d) => {
      if (live) setDeals(d ?? []);
    });
    return () => {
      live = false;
    };
  }, [person.id]);

  const actions: { key: string; icon: keyof typeof Ionicons.glyphMap; label: string; url: string | null }[] = [
    { key: "call", icon: "call", label: t("people.actions.call"), url: telUrl(person.phone) },
    { key: "text", icon: "chatbubble", label: t("people.actions.text"), url: smsUrl(person.phone) },
    { key: "office", icon: "business", label: t("people.actions.callOffice"), url: realtor ? telUrl(person.office_phone) : null },
    { key: "email", icon: "mail", label: t("people.actions.email"), url: mailUrl(person.email) },
    { key: "web", icon: "globe", label: t("people.actions.website"), url: realtor ? websiteUrl(person.website) : null },
  ];
  const usable = actions.filter((a) => a.url);

  const subtitle = [t(`people.roles.${person.role}`), person.company].filter(Boolean).join(" · ");

  return (
    <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
      <Text style={[Type.body, { color: c.textDim }]}>
        {subtitle}
        {realtor && person.on_my_team ? ` · ${t("people.myTeam")}` : ""}
      </Text>

      {usable.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.sm }}>
          {usable.map((a) => (
            <Pressable
              key={a.key}
              onPress={() => Linking.openURL(a.url!)}
              accessibilityRole="link"
              accessibilityLabel={`${a.label} ${person.name}`}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: Space.xs,
                paddingHorizontal: Space.md,
                paddingVertical: Space.sm,
                borderRadius: Radius.pill,
                backgroundColor: c.primaryDim,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Ionicons name={a.icon} size={16} color={c.primary} />
              <Text style={[Type.caption, { color: c.primary, fontWeight: "700" }]}>{a.label}</Text>
            </Pressable>
          ))}
        </View>
      )}

      <Detail label={realtor ? t("people.fields.cell") : t("people.fields.phone")} value={person.phone} />
      {realtor && <Detail label={t("people.fields.officePhone")} value={person.office_phone} />}
      <Detail label={t("people.fields.email")} value={person.email} />
      {realtor && <Detail label={t("people.fields.website")} value={person.website} />}
      <Detail label={t("people.fields.notes")} value={person.notes} />

      <View style={{ gap: Space.sm }}>
        <Text style={[Type.label, { color: c.textMuted }]}>{t("people.deals")}</Text>
        {deals === null ? null : deals.length === 0 ? (
          <Text style={[Type.caption, { color: c.textDim }]}>{t("people.noDeals")}</Text>
        ) : (
          deals.map((d) => <DealLine key={d.partyId} deal={d} />)
        )}
      </View>

      <Button label={t("people.edit")} variant="secondary" icon="create-outline" onPress={onEdit} />
    </View>
  );
}

function Detail({ label, value }: { label: string; value: string | null | undefined }) {
  const c = useColors();
  if (!value) return null;
  return (
    <View style={{ gap: 2 }}>
      <Text style={[Type.label, { color: c.textMuted }]}>{label}</Text>
      <Text style={[Type.body, { color: c.text }]} selectable>
        {value}
      </Text>
    </View>
  );
}

/** "Listing agent · 1 Example St", then "Your side: Buyer · Offer". */
function DealLine({ deal }: { deal: WorkContactDeal }) {
  const c = useColors();
  const { t } = useT(["clients", "deals"]);
  const role =
    isRealtorRole(deal.role) && deal.agentSide ? t(`clients:people.sides.${deal.agentSide}`) : t(`clients:people.roles.${deal.role}`);
  const state = deal.kind === "stage" ? t(`deals:stages.${deal.state}`, { defaultValue: deal.state }) : t(`clients:people.statuses.${deal.state}`, { defaultValue: deal.state });
  return (
    <View style={{ padding: Space.md, borderRadius: Radius.md, borderWidth: 1, borderColor: c.cardBorder, backgroundColor: c.card }}>
      <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={1}>
        {[role, deal.address].filter(Boolean).join(" · ")}
      </Text>
      <Text style={[Type.caption, { color: c.textDim, marginTop: 2 }]}>
        {`${t("clients:people.yourSide", { side: t(`clients:people.dealSides.${deal.side}`) })} · ${state}`}
      </Text>
    </View>
  );
}
