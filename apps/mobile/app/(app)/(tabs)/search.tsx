/**
 * Universal Search — Primary navigation action (center tab).
 *
 * Auto-focuses the search input on mount. Shows recent searches and quick
 * actions when empty, live-filtered results grouped by type while typing.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect, useRouter } from "expo-router";
import { NAV } from "@/lib/app-nav";
import { Ionicons } from "@expo/vector-icons";
import {
  Search as SearchIcon,
  X,
  Clock,
  Sparkles,
  Handshake,
  Receipt,
  UserRound,
  ChevronRight,
  Pencil,
} from "lucide-react-native";
import {
  useColors,
  useTheme,
  Space,
  Radius,
  Type,
  shadows,
  fmtCurrency,
  STAGE_COLORS,
  STATUS_COLORS,
} from "@/lib/theme";
import { useT } from "@/lib/useT";
import { storage } from "@/lib/mmkv";
import { openOpportunities, type OpenOpportunity } from "@/lib/potential-deals";
import { searchAll, type Found } from "@/lib/search";
import { useDataStore, type Client, type PipelineDeal, type Transaction } from "@/stores/data-store";
import { useOlderDealsStore } from "@/stores/older-deals-store";
import { usePeopleStore } from "@/stores/people-store";
import type { WorkContact } from "@agent-runway/core/types/database";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";

// ── Recent searches persistence ─────────────────────────────────────────────

const RECENT_KEY = "recent_searches";
const MAX_RECENT = 5;

function getRecentSearches(): string[] {
  try {
    const raw = storage.getString(RECENT_KEY);
    if (raw) return JSON.parse(raw) as string[];
  } catch {
    // ignore
  }
  return [];
}

function saveRecentSearch(query: string) {
  try {
    const current = getRecentSearches();
    const filtered = current.filter((q) => q.toLowerCase() !== query.toLowerCase());
    const next = [query, ...filtered].slice(0, MAX_RECENT);
    storage.set(RECENT_KEY, JSON.stringify(next));
    return next;
  } catch {
    return [query];
  }
}

function clearRecentSearches() {
  try {
    storage.delete(RECENT_KEY);
  } catch {
    // ignore
  }
}

// ── Section types for the FlatList ──────────────────────────────────────────

type SectionHeader = { type: "header"; title: string };
type ClientRow = { type: "client"; data: Client };
type PersonRow = { type: "person"; data: WorkContact };
type PotentialRow = { type: "potential"; data: PipelineDeal | OpenOpportunity };
type DealRow = { type: "deal"; data: Transaction };
type NoteRow = { type: "note"; text: string };
type EmptyRow = { type: "empty"; query: string };
type RecentRow = { type: "recent"; query: string };
type AskRow = { type: "ask"; query: string };
type RecentHeader = { type: "recentHeader" };

type ListItem =
  | SectionHeader
  | ClientRow
  | PersonRow
  | PotentialRow
  | DealRow
  | NoteRow
  | EmptyRow
  | RecentRow
  | AskRow
  | RecentHeader;

// ── Component ───────────────────────────────────────────────────────────────

export default function SearchScreen() {
  const c = useColors();
  const { mode } = useTheme();
  const sh = shadows(mode);
  const router = useRouter();
  const inputRef = useRef<TextInputInstance>(null);
  const { clients, pipeline, listings, referrals, transactions } = useDataStore();
  const { people, load: loadPeople } = usePeopleStore();
  const { deals: olderDeals, failed: olderFailed, load: loadOlder } = useOlderDealsStore();
  const addActivity = useDataStore((s) => s.addActivity);
  const { t } = useT("profile");

  const [query, setQuery] = useState("");
  const [recentSearches, setRecentSearches] = useState<string[]>(getRecentSearches);
  const [quickNoteClient, setQuickNoteClient] = useState<Client | null>(null);

  // People and earlier years' deals are read when Search opens.
  useFocusEffect(
    useCallback(() => {
      void loadPeople();
      void loadOlder();
    }, [loadPeople, loadOlder]),
  );

  // Auto-focus on mount
  useEffect(() => {
    const timeout = setTimeout(() => {
      inputRef.current?.focus();
    }, 100);
    return () => clearTimeout(timeout);
  }, []);

  // Compute results
  const results = useMemo(
    () =>
      searchAll(
        {
          clients,
          people,
          pipeline,
          opportunities: openOpportunities(listings, referrals, clients),
          deals: [...transactions, ...olderDeals],
        },
        query,
      ),
    [query, clients, people, pipeline, listings, referrals, transactions, olderDeals],
  );

  const totalResults = results ? Object.values(results).reduce((n, g: Found<unknown>) => n + g.total, 0) : 0;

  // Build flat list data
  const listData = useMemo<ListItem[]>(() => {
    // Empty query: ask Flight Crew, then recent searches. Adding things is
    // the "+" on each tab now (components/add), not quick actions here.
    if (!results) {
      const items: ListItem[] = [{ type: "ask", query: "" }];

      if (recentSearches.length > 0) {
        items.push({ type: "recentHeader" });
        recentSearches.forEach((q) => items.push({ type: "recent", query: q }));
      }
      return items;
    }

    // What was typed can be asked as well as found.
    const items: ListItem[] = [{ type: "ask", query: query.trim() }];

    if (totalResults === 0) items.push({ type: "empty", query });

    // A group longer than its rows says how many it holds.
    const group = <T,>(key: string, found: Found<T>, row: (data: T) => ListItem) => {
      if (found.total === 0) return;
      const title = t(`search.${key}`);
      items.push({
        type: "header",
        title: found.total > found.rows.length ? t("search.firstOf", { title, shown: found.rows.length, total: found.total }) : title,
      });
      items.push(...found.rows.map(row));
    };
    group("clients", results.clients, (data) => ({ type: "client", data }));
    group("people", results.people, (data) => ({ type: "person", data }));
    group("potentialDeals", results.potential, (data) => ({ type: "potential", data }));
    group("closedDeals", results.deals, (data) => ({ type: "deal", data }));

    if (olderFailed) items.push({ type: "note", text: t("search.olderNotLoaded") });

    return items;
  }, [results, totalResults, olderFailed, query, recentSearches, t]);

  // Handlers
  const handleClear = useCallback(() => {
    setQuery("");
    inputRef.current?.focus();
  }, []);

  const handleRecentTap = useCallback((q: string) => {
    setQuery(q);
  }, []);

  const handleClearRecent = useCallback(() => {
    clearRecentSearches();
    setRecentSearches([]);
  }, []);

  const handleResultTap = useCallback(
    (item: ClientRow | PersonRow | PotentialRow | DealRow) => {
      // Save to recent searches
      const updated = saveRecentSearch(query);
      setRecentSearches(updated);
      Keyboard.dismiss();

      // Open the record tapped, not just its tab.
      switch (item.type) {
        case "client":
          router.navigate({ pathname: NAV.clients, params: { clientId: item.data.id } });
          break;
        case "person":
          router.push({ pathname: NAV.people, params: { personId: item.data.id } });
          break;
        case "potential":
          router.navigate({ pathname: NAV.deals, params: "kind" in item.data ? { oppId: item.data.id } : { dealId: item.data.id } });
          break;
        case "deal":
          router.navigate({ pathname: NAV.deals, params: { txId: item.data.id } });
          break;
      }
    },
    [query, router]
  );

  // ── Render helpers ──────────────────────────────────────────────────────

  const renderItem = useCallback(
    ({ item }: { item: ListItem }) => {
      switch (item.type) {
        case "header":
          return <SectionHeaderView title={item.title} colors={c} />;
        case "client":
          return <ClientRowView item={item.data} colors={c} onPress={() => handleResultTap(item)} onQuickNote={() => setQuickNoteClient(item.data)} />;
        case "person":
          return <PersonRowView item={item.data} onPress={() => handleResultTap(item)} />;
        case "potential":
          return <PotentialRowView item={item.data} onPress={() => handleResultTap(item)} />;
        case "deal":
          return <DealRowView item={item.data} onPress={() => handleResultTap(item)} />;
        case "note":
          return (
            <Text style={[Type.caption, { color: c.textMuted, paddingHorizontal: Space.lg, paddingVertical: Space.md }]}>{item.text}</Text>
          );
        case "empty":
          return <EmptyView query={item.query} colors={c} t={t} />;
        case "recentHeader":
          return (
            <RecentHeaderView colors={c} onClear={handleClearRecent} t={t} />
          );
        case "recent":
          return <RecentRowView query={item.query} colors={c} onPress={() => handleRecentTap(item.query)} />;
        case "ask":
          return (
            <AskFlightCrewView
              query={item.query}
              colors={c}
              t={t}
              onPress={() => router.push({ pathname: NAV.flightCrew, params: item.query ? { q: item.query } : {} })}
            />
          );
        default:
          return null;
      }
    },
    [c, mode, sh, router, handleResultTap, handleRecentTap, handleClearRecent, setQuickNoteClient, t]
  );

  const keyExtractor = useCallback(
    (item: ListItem, index: number) => {
      switch (item.type) {
        case "header":
          return `h-${item.title}`;
        case "client":
          return `c-${item.data.id}`;
        case "person":
        case "potential":
        case "deal":
          return `${item.type}-${item.data.id}`;
        case "recent":
          return `r-${item.query}`;
        default:
          return `${item.type}-${index}`;
      }
    },
    []
  );

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.bg }]} edges={["top"]}>
      {/* Search input */}
      <View style={{ paddingHorizontal: Space.lg, paddingTop: Space.md, paddingBottom: Space.sm }}>
        <View
          style={[
            styles.inputContainer,
            {
              backgroundColor: c.card,
              borderColor: query ? c.primaryBorder : c.cardBorder,
              borderWidth: 1,
              borderRadius: Radius.xl,
              ...sh.card,
            },
          ]}
        >
          <SearchIcon size={20} color={c.textMuted} strokeWidth={2} />
          <TextInput
            ref={inputRef}
            style={[
              styles.input,
              Type.body,
              { color: c.text, flex: 1 },
            ]}
            placeholder={t("search.placeholder")}
            placeholderTextColor={c.textDim}
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {query.length > 0 && (
            <Pressable onPress={handleClear} hitSlop={12} style={styles.clearBtn}>
              <View style={[styles.clearCircle, { backgroundColor: c.textDim + "55" }]}>
                <X size={14} color={c.textMuted} strokeWidth={2.5} />
              </View>
            </Pressable>
          )}
        </View>
      </View>

      {/* Results */}
      <FlatList
        data={listData}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: Space.section }}
      />

      {/* Quick Note Sheet */}
      {quickNoteClient && (
        <QuickNoteSheet
          client={quickNoteClient}
          onClose={() => setQuickNoteClient(null)}
          onSave={async (type, description) => {
            const ok = await addActivity({
              client_id: quickNoteClient.id,
              type,
              description: description.trim() || null,
              activity_date: new Date().toISOString(),
            });
            if (ok) setQuickNoteClient(null); // if not, a toast says why and the note stays
          }}
          t={t}
        />
      )}
    </SafeAreaView>
  );
}

// ── Subcomponents ─────────────────────────────────────────────────────────

function SectionHeaderView({ title, colors: c }: { title: string; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={[styles.sectionHeader, { borderBottomColor: c.divider }]}>
      <Text style={[Type.label, { color: c.textMuted }]}>{title}</Text>
    </View>
  );
}

function ClientRowView({
  item,
  colors: c,
  onPress,
  onQuickNote,
}: {
  item: ReturnType<typeof useDataStore.getState>["clients"][number];
  colors: ReturnType<typeof useColors>;
  onPress: () => void;
  onQuickNote: () => void;
}) {
  const statusColor = STATUS_COLORS[item.status] ?? c.textMuted;
  const { t } = useT("clients");
  const statusLabel = t(`status.${item.status}`, { defaultValue: item.status });

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? c.primaryDim : "transparent" },
      ]}
    >
      <Avatar name={item.name} size="md" />
      <View style={styles.rowContent}>
        <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={1}>
          {item.name}
        </Text>
        {item.phone ? (
          <Text style={[Type.caption, { color: c.textMuted }]} numberOfLines={1}>
            {item.phone}
          </Text>
        ) : item.email ? (
          <Text style={[Type.caption, { color: c.textMuted }]} numberOfLines={1}>
            {item.email}
          </Text>
        ) : null}
      </View>
      <Badge label={statusLabel} color={statusColor} size="sm" />
      <Pressable
        onPress={(e) => {
          e.stopPropagation?.();
          onQuickNote();
        }}
        hitSlop={8}
        style={[styles.quickNoteBtn, { backgroundColor: c.primaryDim }]}
      >
        <Pencil size={14} color={c.primary} strokeWidth={2.5} />
      </Pressable>
      <ChevronRight size={16} color={c.textDim} strokeWidth={2} style={{ marginLeft: Space.xs }} />
    </Pressable>
  );
}

/** One found person or deal: icon, two lines, a badge. */
function FoundRow({ icon, color, title, line, badge, onPress }: {
  icon: React.ReactNode;
  color: string;
  title: string;
  line: string;
  badge: string;
  onPress: () => void;
}) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? c.primaryDim : "transparent" }]}
    >
      <View style={[styles.dealIcon, { backgroundColor: color + "38" }]}>{icon}</View>
      <View style={styles.rowContent}>
        <Text style={[Type.bodyBold, { color: c.text }]} numberOfLines={1}>{title}</Text>
        {!!line && <Text style={[Type.caption, { color: c.textMuted }]} numberOfLines={1}>{line}</Text>}
      </View>
      <Badge label={badge} color={color} size="sm" />
      <ChevronRight size={16} color={c.textDim} strokeWidth={2} style={{ marginLeft: Space.sm }} />
    </Pressable>
  );
}

const joined = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" \u00B7 ");

function PersonRowView({ item, onPress }: { item: WorkContact; onPress: () => void }) {
  const c = useColors();
  const { t } = useT("clients");
  return (
    <FoundRow
      icon={<UserRound size={18} color={c.primary} strokeWidth={2} />}
      color={c.primary}
      title={item.name}
      line={joined(item.company, item.phone)}
      badge={t(`people.roles.${item.role}`)}
      onPress={onPress}
    />
  );
}

/** A pipeline row, a listing appointment or a referral. */
function PotentialRowView({ item, onPress }: { item: PipelineDeal | OpenOpportunity; onPress: () => void }) {
  const c = useColors();
  const { t } = useT("deals");
  if ("kind" in item) {
    return (
      <FoundRow
        icon={<Handshake size={18} color={c.primary} strokeWidth={2} />}
        color={c.primary}
        title={item.title}
        line={joined(item.price > 0 && fmtCurrency(item.price), item.address, !!item.referrer && t("potential.referredBy", { name: item.referrer }))}
        badge={t(`potential.kinds.${item.kind}`)}
        onPress={onPress}
      />
    );
  }
  const color = STAGE_COLORS[item.stage] ?? c.textMuted;
  return (
    <FoundRow
      icon={<Handshake size={18} color={color} strokeWidth={2} />}
      color={color}
      title={item.address || item.client_name || t("pipeline.untitledDeal")}
      line={joined(item.estimated_price > 0 && fmtCurrency(item.estimated_price), !!item.address && item.client_name)}
      badge={t(`stages.${item.stage}`)}
      onPress={onPress}
    />
  );
}

/** A deal of any year, with the month it closed. */
function DealRowView({ item, onPress }: { item: Transaction; onPress: () => void }) {
  const c = useColors();
  const { t } = useT("profile");
  const color = item.status === "closed" ? c.success : item.status === "pending" ? c.warning : c.danger;
  const month = new Date(item.date.slice(0, 10) + "T12:00:00").toLocaleDateString("en-CA", { month: "short", year: "numeric" });
  return (
    <FoundRow
      icon={<Receipt size={18} color={color} strokeWidth={2} />}
      color={color}
      title={item.address || item.client_name || t("search.noAddress")}
      line={joined(month, !!item.address && item.client_name)}
      badge={t(`search.dealStatus.${item.status}`)}
      onPress={onPress}
    />
  );
}

function EmptyView({ query, colors: c, t }: { query: string; colors: ReturnType<typeof useColors>; t: (key: string, opts?: any) => string }) {
  return (
    <View style={styles.emptyContainer}>
      <SearchIcon size={48} color={c.textDim} strokeWidth={1.2} />
      <Text style={[Type.h3, { color: c.text, marginTop: Space.lg, textAlign: "center" }]}>
        {t("search.noResults", { query })}
      </Text>
      <Text style={[Type.caption, { color: c.textMuted, marginTop: Space.sm, textAlign: "center" }]}>
        {t("search.noResultsHint")}
      </Text>
    </View>
  );
}

function RecentHeaderView({
  colors: c,
  onClear,
  t,
}: {
  colors: ReturnType<typeof useColors>;
  onClear: () => void;
  t: (key: string) => string;
}) {
  return (
    <View style={[styles.sectionHeader, { borderBottomColor: c.divider }]}>
      <Text style={[Type.label, { color: c.textMuted }]}>{t("search.recentSearches")}</Text>
      <Pressable onPress={onClear} hitSlop={8}>
        <Text style={[Type.caption, { color: c.primary }]}>{t("search.clear")}</Text>
      </Pressable>
    </View>
  );
}

function RecentRowView({
  query,
  colors: c,
  onPress,
}: {
  query: string;
  colors: ReturnType<typeof useColors>;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.recentRow,
        { backgroundColor: pressed ? c.primaryDim : "transparent" },
      ]}
    >
      <Clock size={16} color={c.textDim} strokeWidth={2} />
      <Text style={[Type.body, { color: c.textSecondary, flex: 1, marginLeft: Space.md }]} numberOfLines={1}>
        {query}
      </Text>
      <ChevronRight size={14} color={c.textDim} strokeWidth={2} />
    </Pressable>
  );
}

/** Ask Flight Crew: what was typed goes to the chat, ready to send. */
function AskFlightCrewView({
  query,
  colors: c,
  t,
  onPress,
}: {
  query: string;
  colors: ReturnType<typeof useColors>;
  t: (key: string, opts?: Record<string, unknown>) => string;
  onPress: () => void;
}) {
  return (
    <View style={{ paddingHorizontal: Space.lg, paddingTop: Space.sm, paddingBottom: Space.xs }}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: Space.md,
          padding: Space.md,
          borderRadius: Radius.lg,
          backgroundColor: pressed ? c.primaryBorder : c.primaryDim,
        })}
      >
        <View style={{ width: 34, height: 34, borderRadius: Radius.md, backgroundColor: c.primary, alignItems: "center", justifyContent: "center" }}>
          <Sparkles size={18} color="#FFFFFF" strokeWidth={2} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[Type.bodyBold, { color: c.primary }]}>{t("search.askFlightCrew")}</Text>
          <Text style={[Type.caption, { color: c.textMuted }]} numberOfLines={2}>
            {query ? `\u201C${query}\u201D` : t("search.askHint")}
          </Text>
        </View>
      </Pressable>
    </View>
  );
}

// ── Quick Note Sheet ────────────────────────────────────────────────────────

type QuickNoteActivityType = "call" | "text" | "showing" | "meeting" | "note";

const QUICK_NOTE_TYPE_KEYS: { key: QuickNoteActivityType; labelKey: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { key: "note", labelKey: "search.activityTypes.note", icon: "document-text" },
  { key: "call", labelKey: "search.activityTypes.call", icon: "call" },
  { key: "text", labelKey: "search.activityTypes.text", icon: "chatbubble-ellipses" },
  { key: "showing", labelKey: "search.activityTypes.showing", icon: "home" },
  { key: "meeting", labelKey: "search.activityTypes.meeting", icon: "people" },
];

function QuickNoteSheet({
  client,
  onClose,
  onSave,
  t,
}: {
  client: Client;
  onClose: () => void;
  onSave: (type: QuickNoteActivityType, description: string) => Promise<void>;
  t: (key: string) => string;
}) {
  const c = useColors();
  const [activityType, setActivityType] = useState<QuickNoteActivityType>("note");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<TextInputInstance>(null);

  useEffect(() => {
    const timeout = setTimeout(() => inputRef.current?.focus(), 300);
    return () => clearTimeout(timeout);
  }, []);

  const handleSave = async () => {
    if (!description.trim()) return;
    setSaving(true);
    await onSave(activityType, description);
    setSaving(false);
  };

  return (
    <Sheet visible onClose={onClose} title={t("search.quickNote")} dirty={description.trim() !== ""}>
      {/* Client name */}
      <View style={quickNoteStyles.clientRow}>
        <Ionicons name="person-circle" size={22} color={c.primary} />
        <Text style={[Type.bodyBold, { color: c.text, flex: 1 }]} numberOfLines={1}>
          {client.name}
        </Text>
      </View>

      {/* Activity type pills */}
      <View style={quickNoteStyles.typeRow}>
        {QUICK_NOTE_TYPE_KEYS.map((item) => {
          const isSelected = activityType === item.key;
          return (
            <Pressable
              key={item.key}
              onPress={() => setActivityType(item.key)}
              style={[
                quickNoteStyles.typeChip,
                {
                  backgroundColor: isSelected ? c.primaryDim : c.card,
                  borderColor: isSelected ? c.primaryBorder : c.cardBorder,
                },
              ]}
            >
              <Ionicons
                name={item.icon}
                size={13}
                color={isSelected ? c.primary : c.textDim}
              />
              <Text
                style={[
                  Type.caption,
                  {
                    color: isSelected ? c.primary : c.textDim,
                    fontWeight: isSelected ? "700" : "500",
                  },
                ]}
              >
                {t(item.labelKey)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {activityType === "note" && (
        <Text style={[Type.caption, { color: c.textMuted, marginTop: 4 }]}>
          {t("search.noteNotContact")}
        </Text>
      )}

      {/* Note input */}
      <TextInput
        ref={inputRef}
        value={description}
        onChangeText={setDescription}
        placeholder={t("search.quickNotePlaceholder")}
        placeholderTextColor={c.textDim}
        multiline
        style={[
          Type.body,
          quickNoteStyles.noteInput,
          {
            color: c.text,
            backgroundColor: c.card,
            borderColor: c.cardBorder,
          },
        ]}
      />

      {/* Actions */}
      <View style={{ marginTop: Space.lg, gap: Space.sm }}>
        <Button
          label={saving ? t("search.saving") : t("search.save")}
          onPress={handleSave}
          loading={saving}
          disabled={!description.trim()}
          variant="primary"
        />
        <Pressable onPress={onClose} style={{ paddingVertical: Space.md }}>
          <Text style={[Type.bodyBold, { color: c.textMuted, textAlign: "center" }]}>
            {t("search.cancel")}
          </Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

const quickNoteStyles = StyleSheet.create({
  clientRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.sm,
    marginBottom: Space.lg,
  },
  typeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Space.sm,
    marginBottom: Space.lg,
  },
  typeChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.xs,
    paddingHorizontal: Space.md,
    height: 34,
    borderRadius: Radius.pill,
    borderWidth: 1,
  },
  noteInput: {
    borderWidth: 1.5,
    borderRadius: Radius.md,
    paddingHorizontal: Space.lg,
    paddingVertical: Space.md,
    minHeight: 100,
    textAlignVertical: "top",
  },
});

// ── Styles ──────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  inputContainer: {
    flexDirection: "row",
    alignItems: "center",
    height: 48,
    paddingHorizontal: Space.md,
    gap: Space.sm,
  },
  input: {
    flex: 1,
    height: 48,
    paddingVertical: 0,
  },
  clearBtn: {
    padding: Space.xs,
  },
  clearCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: Space.lg,
    paddingTop: Space.xl,
    paddingBottom: Space.sm,
    borderBottomWidth: 1,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: Space.lg,
    paddingVertical: Space.md,
    minHeight: 56,
    gap: Space.md,
  },
  rowContent: {
    flex: 1,
    gap: 2,
  },
  dealIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  recentRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: Space.lg,
    paddingVertical: Space.md,
    minHeight: 48,
  },
  emptyContainer: {
    alignItems: "center",
    justifyContent: "center",
    paddingTop: Space.hero,
    paddingHorizontal: Space.xxxl,
  },
  quickNoteBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
});
