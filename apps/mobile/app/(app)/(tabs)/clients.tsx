/**
 * Clients Screen — Premium, theme-aware client management.
 *
 * Features: real-time search, filter tabs, detail sheet with
 * call/text/email actions, contact activity logging via AppState,
 * post-contact bottom sheet with notes, inline call buttons,
 * and add-client modal.
 */

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import {
  View,
  Text,
  ScrollView,
  Pressable,
  RefreshControl,
  TextInput,
  Linking,
  Alert,
  AppState,
  Keyboard,
  StyleSheet,
  Animated,
  ActivityIndicator,
  Dimensions,
  ActionSheetIOS,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, useFocusEffect, useLocalSearchParams, useNavigation } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import {
  Phone,
  MessageSquare,
  Mail,
  Plus,
  Search,
  ChevronRight,
  Clock,
  UserPlus,
  TrendingUp,
  X,
  CheckCircle2,
  Circle,
} from "lucide-react-native";
import {
  useDataStore,
  type DraftTextResult,
  type TextPurpose,
  type Client,
  type ContactActivity,
  type PipelineDeal,
  type Transaction,
  type SmartListCounts,
} from "@/stores/data-store";
import {
  useColors,
  useTheme,
  shadows,
  Space,
  Radius,
  Type,
  STATUS_COLORS,
  STAGE_COLORS,
  getInitials,
  fmtCurrency,
} from "@/lib/theme";
import { loadClientConsent } from "@agent-runway/core/lib/consent-writes";
import { contactConsent } from "@/lib/contact-consent";
import { signedInUserId } from "@/lib/signed-in-user";
import { supabase } from "@/lib/supabase";
import { useHideOnScroll } from "@/lib/hide-on-scroll";
import { TaskFields } from "@/components/add/TaskSheet";
import { ADD_CLEARANCE, AddButton } from "@/components/add/AddButton";
import { NAV } from "@/lib/app-nav";
import { Card, Sheet, Badge, Avatar, Button, Input, EmptyState } from "@/components/ui";
import { Skeleton } from "@/components/ui/Skeleton";
import { useTranslation } from "react-i18next";
import { validateClient, FIELD_LIMITS } from "@agent-runway/core/validation/input-guards";
import { localDaysSince } from "@agent-runway/core/lib/local-date";
import { CALL_START_MS, afterCallReturn, telUrl } from "@/lib/post-call";
import { useSheetDirty } from "@/components/ui/Sheet";
import { useChangedSince } from "@/hooks/useChangedSince";
import {
  ClientFormFields,
  EMPTY_CLIENT_FORM,
  buildClientPayload,
  changedLabelsOnly,
  clientToFormState,
  type ClientFormState,
} from "@/components/ClientFormFields";
import { computeGCI } from "@agent-runway/core/types/database";
import { orderTopClientsFirst, topClients } from "@/lib/client-order";
import type { CaptureProposal } from "@agent-runway/core/lib/capture/types";
import { VoiceCaptureButton } from "@/components/voice/VoiceCaptureButton";
import { VoiceCaptureCard } from "@/components/voice/VoiceCaptureCard";
import { ConsentCard } from "@/components/ConsentCard";
import { ClientOfferPanel, ClientOffersSection, offerModeTitleKey, type OfferMode } from "@/components/offers";

// ── Constants ─────────────────────────────────────────────────────────────────

type Filter = "all" | "active" | "cruising";

type ContactType = "call" | "text" | "email";
type ActivityType = "call" | "text" | "email" | "meeting" | "showing" | "note";

const ACTIVE_STATUSES = new Set(["boarding", "scheduled", "in_flight"]);

const ACTIVITY_TYPE_ICONS: Record<ActivityType, keyof typeof Ionicons.glyphMap> = {
  call:    "call",
  text:    "chatbubble-ellipses",
  email:   "mail",
  meeting: "people",
  showing: "home",
  note:    "document-text",
};

/** A call, text or email started from this tab, waiting to be logged on the way back. */
interface PendingContact {
  /** When it was started (lib/post-call.ts). */
  at: number;
  clientId: string;
  clientName: string;
  type: ContactType;
  daysSinceContact: number | null;
  pipelineContext: string | null;
}

// ── Clients Skeleton ────────────────────────────────────────────────────────

function ClientsSkeleton() {
  const c = useColors();
  return (
    <View style={{ flex: 1, backgroundColor: c.bg, paddingHorizontal: Space.xl, paddingTop: Space.xl }}>
      {/* Header row */}
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Skeleton width={100} height={28} borderRadius={Radius.sm} />
        <Skeleton width={72} height={40} borderRadius={Radius.md} />
      </View>
      {/* Search bar */}
      <Skeleton width="100%" height={48} borderRadius={Radius.md} style={{ marginTop: Space.lg }} />
      {/* Filter tabs */}
      <View style={{ flexDirection: "row", gap: Space.sm, marginTop: Space.lg, marginBottom: Space.lg }}>
        <Skeleton width={0} height={44} borderRadius={Radius.md} style={{ flex: 1 }} />
        <Skeleton width={0} height={44} borderRadius={Radius.md} style={{ flex: 1 }} />
        <Skeleton width={0} height={44} borderRadius={Radius.md} style={{ flex: 1 }} />
      </View>
      {/* Client row skeletons */}
      {[0, 1, 2, 3, 4].map((i) => (
        <View
          key={i}
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingVertical: Space.md,
            gap: Space.md,
          }}
        >
          <Skeleton width={40} height={40} borderRadius={20} />
          <View style={{ flex: 1, gap: Space.xs }}>
            <Skeleton width={160} height={16} borderRadius={Radius.sm} />
            <Skeleton width={120} height={12} borderRadius={Radius.sm} />
          </View>
        </View>
      ))}
    </View>
  );
}

// ── Main Screen ──────────────────────────────────────────────────────────────

export default function ClientsScreen() {
  const c = useColors();
  const { mode } = useTheme();
  const s = shadows(mode);
  const router = useRouter();
  const { t } = useTranslation("clients");
  const { t: tCommon } = useTranslation("common");
  const { t: tProfile } = useTranslation("profile");

  const {
    clients, clientRecords, fetchClients, addClient, addActivity, updateClient, isLoading, draftTexts, settings,
    smartListCounts, overdueFollowupClients, uncontactedLeadClients,
    clientPipelineContext,
  } = useDataStore();
  const [filter, setFilter] = useState<Filter>("all");
  const [smartFilter, setSmartFilter] = useState<"overdue" | "uncontacted" | null>(null);
  const [search, setSearch] = useState("");
  const plus = useHideOnScroll(`${filter} ${smartFilter} ${search}`);
  const [refreshing, setRefreshing] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [selectedClient, setSelectedClient] = useState<Client | null>(null);
  const [pendingContact, setPendingContact] = useState<PendingContact | null>(null);
  const [showPostContact, setShowPostContact] = useState(false);
  /** When the app last went to the background: a ref, so it holds even if iOS pauses the app before a re-render. */
  const wentAwayAt = useRef<number | null>(null);
  /** iOS's "Call …?" prompt was up: if the call then doesn't start, it was cancelled. */
  const promptShown = useRef(false);

  // ── Text queue (00179): pick clients, Flight Crew drafts a text for each ──
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showTextSheet, setShowTextSheet] = useState(false);
  const [textPurpose, setTextPurpose] = useState<TextPurpose>("check_in");
  const [textNote, setTextNote] = useState("");
  const [drafting, setDrafting] = useState(false);

  // ── Voice note: record → review the proposed writes → confirm ──

  useEffect(() => {
    if (clients.length === 0) fetchClients();
  }, []);

  // Opened for one client (the dashboard's "Open client"): show their profile
  // once, as soon as they're loaded. The param is cleared after, so opening
  // the same client again from the dashboard opens it again.
  const { clientId: openClientId, add: openAdd } = useLocalSearchParams<{ clientId?: string; add?: string }>();
  // This screen's own params: a link is cleared here even if another screen
  // is in front by then (router.setParams acts on the screen in front).
  const navigation = useNavigation();
  const clearParams = (keys: Record<string, undefined>) => (navigation as unknown as { setParams: (p: object) => void }).setParams(keys);

  // The "+" sheet's Client: open the add form once, then clear the param.
  useEffect(() => {
    if (openAdd !== "1") return;
    setShowAdd(true);
    clearParams({ add: undefined });
  }, [openAdd]);

  // The Contacts tools, which lived on More, and People I work with
  // (realtors, lawyers, lenders: not clients): a menu by the title.
  const openContactsMenu = () => {
    const options = [t("people.title"), tProfile("tools.importContacts"), tProfile("tools.fillFromContacts"), tCommon("nav.cancel")];
    const go = (i: number) => {
      if (i === 0) router.push(NAV.people);
      else if (i === 1) router.push(NAV.contactsImport);
      else if (i === 2) router.push(NAV.contactsFill);
    };
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions({ options, cancelButtonIndex: 3 }, go);
    } else {
      Alert.alert(t("title"), undefined, [
        { text: options[0], onPress: () => go(0) },
        { text: options[1], onPress: () => go(1) },
        { text: options[2], onPress: () => go(2) },
        { text: options[3], style: "cancel" },
      ]);
    }
  };
  useEffect(() => {
    if (!openClientId) return;
    const found = clients.find((cl) => cl.id === openClientId);
    if (found) setSelectedClient(found);
    // Not loaded yet: wait. Loaded and not there: drop the link, so it can't
    // open later out of the blue.
    if (found || (!isLoading && clients.length > 0)) clearParams({ clientId: undefined });
  }, [openClientId, clients, isLoading]);

  // Re-fetch on tab focus
  useFocusEffect(
    useCallback(() => {
      fetchClients();
    }, [])
  );

  // ── Back from the phone, Messages or Mail: ask to log it ──────────────────
  // Same rule as a call from Next up (lib/post-call.ts): only when the app
  // really went to the background, and within 2 hours. A cancelled "Call …?"
  // prompt is let go.
  useEffect(() => {
    if (!pendingContact || showPostContact) return;
    const answer = () => afterCallReturn({ at: pendingContact.at, backgroundedAt: wentAwayAt.current }, Date.now());
    let letGo: ReturnType<typeof setTimeout> | undefined;
    const sub = AppState.addEventListener("change", (state) => {
      clearTimeout(letGo);
      if (state === "background") {
        wentAwayAt.current = Date.now();
      } else if (state === "inactive") {
        promptShown.current = true;
      } else if (state === "active") {
        const next = answer();
        if (next === "ask") setShowPostContact(true);
        // The app can be in front for a moment between "Call" and the call.
        else if (next === "clear") letGo = setTimeout(() => { if (answer() === "clear") setPendingContact(null); }, CALL_START_MS);
      }
    });
    return () => { clearTimeout(letGo); sub.remove(); };
  }, [pendingContact, showPostContact]);

  // ── Actions ───────────────────────────────────────────────────────────────

  const onRefresh = async () => {
    setRefreshing(true);
    await fetchClients();
    setRefreshing(false);
  };

  const getContactContext = useCallback((client: Client) => {
    // Calendar days on the phone's own day: the sheet says "today" and
    // "yesterday" with this count.
    const daysSince = localDaysSince(client.last_contact_at);
    const pipeline = clientPipelineContext(client.name);
    return { daysSinceContact: daysSince, pipelineContext: pipeline };
  }, [clientPipelineContext]);

  /** Opens the phone, Messages or Mail. If it doesn't open there is nothing to log. */
  const startContact = useCallback((client: Client, type: ContactType, url: string, value: string) => {
    setShowPostContact(false);
    wentAwayAt.current = null;
    promptShown.current = false;
    setPendingContact({ clientId: client.id, clientName: client.name, type, at: Date.now(), ...getContactContext(client) });
    Linking.openURL(url).catch(() => {
      setPendingContact(null);
      if (promptShown.current) return; // "Call …?" was answered with Cancel
      const key = type === "call" ? "contact.phoneDidNotOpen" : type === "text" ? "contact.messagesDidNotOpen" : "contact.mailDidNotOpen";
      Alert.alert(client.name, t(key, { value }));
    });
  }, [getContactContext, t]);

  const handleCall = useCallback((client: Client) => {
    const url = telUrl(client.phone);
    if (!url) {
      Alert.alert(t("contact.noPhone"), t("contact.noPhoneBody"));
      return;
    }
    startContact(client, "call", url, client.phone ?? "");
  }, [startContact, t]);

  /**
   * Text and Email check the consent on file first (CASL). Covered: opens at
   * once. Lapsed, unsubscribed or not readable: says so, and the choice stays
   * with the agent.
   */
  const checkingConsent = useRef(false);
  const withConsent = useCallback(async (client: Client, type: "text" | "email", open: () => void) => {
    if (checkingConsent.current) return;
    checkingConsent.current = true;
    const found = await contactConsent(type === "text" ? "sms" : "email", async () => {
      const userId = await signedInUserId();
      return userId ? loadClientConsent(supabase, userId, client.id) : null;
    });
    checkingConsent.current = false;
    if (found.kind === "ok") {
      open();
      return;
    }
    Alert.alert(
      found.kind === "warn" ? t(`contact.consent.${found.state}`, { name: client.name }) : t("contact.consent.notChecked"),
      found.kind === "warn" ? found.reason : t("contact.consent.notCheckedBody", { name: client.name }),
      [
        ...(client.phone ? [{ text: t("contact.consent.callInstead"), onPress: () => handleCall(client) }] : []),
        { text: t(type === "text" ? "contact.consent.textAnyway" : "contact.consent.emailAnyway"), onPress: open },
        { text: tCommon("nav.cancel"), style: "cancel" as const },
      ],
    );
  }, [handleCall, t, tCommon]);

  const handleText = useCallback((client: Client) => {
    const url = telUrl(client.phone)?.replace(/^tel:/, "sms:");
    if (!url) {
      Alert.alert(t("contact.noPhone"), t("contact.noPhoneBody"));
      return;
    }
    void withConsent(client, "text", () => startContact(client, "text", url, client.phone ?? ""));
  }, [startContact, withConsent, t]);

  const handleEmail = useCallback((client: Client) => {
    const address = client.email?.trim();
    if (!address) {
      Alert.alert(t("contact.noEmail"), t("contact.noEmailBody"));
      return;
    }
    void withConsent(client, "email", () => startContact(client, "email", `mailto:${address}`, address));
  }, [startContact, withConsent, t]);

  const MAX_TEXTS = 10;

  const toggleSelected = useCallback((client: Client) => {
    setSelectedIds((prev) => {
      if (prev.includes(client.id)) return prev.filter((id) => id !== client.id);
      if (prev.length >= MAX_TEXTS) {
        Alert.alert("Up to 10 at a Time", "Flight Crew drafts up to 10 texts at once. Send these, then pick more.");
        return prev;
      }
      Haptics.selectionAsync();
      return [...prev, client.id];
    });
  }, []);

  const exitSelecting = useCallback(() => {
    setSelecting(false);
    setSelectedIds([]);
  }, []);

  const handleDraftTexts = useCallback(async () => {
    if (textPurpose === "custom" && !textNote.trim()) {
      Alert.alert("What Should It Say?", "Write a few words about what you'd like to tell them.");
      return;
    }
    setDrafting(true);
    const res = await draftTexts(selectedIds, textPurpose, textNote.trim() || null);
    setDrafting(false);
    if ("error" in res) {
      Alert.alert("Couldn't Draft Texts", res.error);
      return;
    }
    const ready = res.results.filter((r: DraftTextResult) => r.status === "created" || (r.status === "existing" && !r.reason));
    const callOnly = res.results.filter((r: DraftTextResult) => r.status === "call_only");
    const other = res.results.filter((r: DraftTextResult) => r.status === "skipped" || (r.status === "existing" && r.reason));
    const lines = [
      ready.length ? `${ready.length} text${ready.length === 1 ? "" : "s"} ready to send.` : null,
      ...callOnly.map((r: DraftTextResult) => `Call ${r.clientName} instead: ${r.reason ?? ""}`),
      ...other.map((r: DraftTextResult) => `${r.clientName}: ${r.reason ?? "not drafted"}`),
    ].filter(Boolean) as string[];
    setShowTextSheet(false);
    setTextNote("");
    exitSelecting();
    Haptics.notificationAsync(ready.length ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning);
    Alert.alert(
      ready.length ? "Texts Drafted" : "No Texts Drafted",
      lines.join("\n\n"),
      ready.length
        ? [
            { text: "Later", style: "cancel" },
            { text: "Open Texts", onPress: () => router.push({ pathname: "/profile/outreach", params: { tab: "texts" } }) },
          ]
        : [{ text: "OK" }],
    );
  }, [draftTexts, selectedIds, textPurpose, textNote, exitSelecting, router]);

  const handlePostContactLog = useCallback(
    async (activityType: ActivityType, notes: string) => {
      if (!pendingContact) return false;
      const ok = await addActivity({
        client_id: pendingContact.clientId,
        type: activityType,
        description: notes.trim() || null,
        activity_date: new Date().toISOString(),
      });
      if (!ok) return false; // a toast says why; what was typed stays
      setPendingContact(null);
      setShowPostContact(false);
      fetchClients();
      return true;
    },
    [pendingContact, addActivity, fetchClients]
  );

  const handlePostContactSkip = useCallback(() => {
    setPendingContact(null);
    setShowPostContact(false);
  }, []);

  // On an open profile the prompt shows in place: iOS won't put a second
  // sheet over the first, so it never appeared there, and then never again
  // until the app restarted (found 2026-12-18).
  const logPrompt = showPostContact && pendingContact ? (
    <PostContactForm
      contactType={pendingContact.type}
      clientName={pendingContact.clientName}
      daysSinceContact={pendingContact.daysSinceContact}
      pipelineContext={pendingContact.pipelineContext}
      onLog={handlePostContactLog}
      onSkip={handlePostContactSkip}
    />
  ) : null;
  const logTitle = pendingContact ? t(LOG_TITLE_KEY[pendingContact.type]) : "";

  // ── Derived data ──────────────────────────────────────────────────────────

  const active = useMemo(() => clients.filter((cl) => ACTIVE_STATUSES.has(cl.status)), [clients]);
  const cruising = useMemo(
    () => clients.filter((cl) => cl.status === "cruising"),
    [clients]
  );

  const slCounts = useMemo(() => smartListCounts(), [clients]);

  // Top clients first, by lifetime GCI as the web Clients table ranks them
  // (Hangar clients never rank); everyone else by most recent contact
  // (lib/client-order.ts).
  const top = useMemo(() => topClients(clients, clientRecords), [clients, clientRecords]);

  const filtered = useMemo(() => {
    // Smart filter takes precedence
    if (smartFilter === "overdue") {
      let list = overdueFollowupClients();
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        list = list.filter(
          (cl) =>
            cl.name.toLowerCase().includes(q) ||
            (cl.email && cl.email.toLowerCase().includes(q)) ||
            (cl.phone && cl.phone.toLowerCase().includes(q))
        );
      }
      return list;
    }
    if (smartFilter === "uncontacted") {
      let list = uncontactedLeadClients();
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        list = list.filter(
          (cl) =>
            cl.name.toLowerCase().includes(q) ||
            (cl.email && cl.email.toLowerCase().includes(q)) ||
            (cl.phone && cl.phone.toLowerCase().includes(q))
        );
      }
      return list;
    }

    let list =
      filter === "active" ? active : filter === "cruising" ? cruising : clients;

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (cl) =>
          cl.name.toLowerCase().includes(q) ||
          (cl.email && cl.email.toLowerCase().includes(q)) ||
          (cl.phone && cl.phone.toLowerCase().includes(q))
      );
    }

    return orderTopClientsFirst(list, top);
  }, [clients, active, cruising, filter, search, smartFilter, top]);

  // ── Filter tab definitions ────────────────────────────────────────────────

  const tabs: { key: Filter; label: string; count: number }[] = [
    { key: "all", label: t("filters.all"), count: clients.length },
    { key: "active", label: t("filters.active"), count: active.length },
    { key: "cruising", label: t("filters.cruising"), count: cruising.length },
  ];

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }}>
      {/* Loading Skeleton */}
      {isLoading && clients.length === 0 && (
        <View style={[StyleSheet.absoluteFill, { zIndex: 10, backgroundColor: c.bg }]}>
          <ClientsSkeleton />
        </View>
      )}

      {/* ── Header ── */}
      <View style={{ paddingHorizontal: Space.xl, paddingTop: Space.xl, paddingBottom: Space.xs }}>
        <View style={styles.headerRow}>
          {selecting ? (
            <Text style={[Type.h2, { color: c.text }]}>
              {selectedIds.length ? `${selectedIds.length} selected` : "Select clients"}
            </Text>
          ) : (
            <Text style={[Type.h1, { color: c.text }]}>{t("title")}</Text>
          )}
          <View style={{ flexDirection: "row", gap: Space.sm }}>
            {selecting ? (
              <>
                {selectedIds.length > 0 && (
                  <Button
                    label={`Text ${selectedIds.length}`}
                    variant="primary"
                    onPress={() => {
                      Keyboard.dismiss();
                      setShowTextSheet(true);
                    }}
                  />
                )}
                <Button label="Cancel" variant="ghost" onPress={exitSelecting} />
              </>
            ) : (
              <>
                <Button label="Select" variant="ghost" onPress={() => setSelecting(true)} />
                <Pressable
                  onPress={openContactsMenu}
                  accessibilityRole="button"
                  accessibilityLabel={`${t("people.title")}, ${tProfile("tools.importContacts")}`}
                  hitSlop={8}
                  style={({ pressed }) => ({
                    width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center",
                    backgroundColor: pressed ? c.primaryDim : "transparent",
                  })}
                >
                  <Ionicons name="ellipsis-horizontal-circle-outline" size={26} color={c.primary} />
                </Pressable>
              </>
            )}
          </View>
        </View>

        {/* ── Search Bar ── */}
        <View
          style={[
            styles.searchBar,
            {
              backgroundColor: c.card,
              borderColor: c.cardBorder,
              ...s.card,
            },
          ]}
        >
          <Search size={18} color={c.textDim} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder={t("search.placeholder")}
            placeholderTextColor={c.textDim}
            style={[Type.body, styles.searchInput, { color: c.text }]}
            returnKeyType="search"
            autoCorrect={false}
          />
          {search.length > 0 && (
            <Pressable onPress={() => setSearch("")} hitSlop={Space.sm}>
              <Ionicons name="close-circle" size={20} color={c.textDim} />
            </Pressable>
          )}
        </View>

        {/* ── Smart Lists ── */}
        {(slCounts.overdueFollowups > 0 || slCounts.uncontactedLeads > 0 || slCounts.hotPipeline > 0) && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginTop: Space.md, marginBottom: Space.xs }}
            contentContainerStyle={{ gap: Space.sm }}
          >
            {slCounts.overdueFollowups > 0 && (
              <Pressable
                onPress={() => {
                  setSmartFilter(smartFilter === "overdue" ? null : "overdue");
                  setFilter("all");
                }}
                style={({ pressed }) => [
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: Space.md,
                    paddingVertical: Space.sm,
                    borderRadius: Radius.pill,
                    gap: 6,
                    backgroundColor:
                      smartFilter === "overdue"
                        ? "#EF4444" + "38"
                        : c.card,
                    borderWidth: 1,
                    borderColor:
                      smartFilter === "overdue"
                        ? "#EF4444" + "66"
                        : c.cardBorder,
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Clock size={13} color="#EF4444" />
                <Text style={{ fontSize: 12, fontWeight: "700", color: "#EF4444" }}>
                  {slCounts.overdueFollowups} {t("smartLists.overdueFollowups")}
                </Text>
                {smartFilter === "overdue" && (
                  <X size={12} color="#EF4444" />
                )}
              </Pressable>
            )}
            {slCounts.uncontactedLeads > 0 && (
              <Pressable
                onPress={() => {
                  setSmartFilter(smartFilter === "uncontacted" ? null : "uncontacted");
                  setFilter("all");
                }}
                style={({ pressed }) => [
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: Space.md,
                    paddingVertical: Space.sm,
                    borderRadius: Radius.pill,
                    gap: 6,
                    backgroundColor:
                      smartFilter === "uncontacted"
                        ? "#F59E0B" + "38"
                        : c.card,
                    borderWidth: 1,
                    borderColor:
                      smartFilter === "uncontacted"
                        ? "#F59E0B" + "66"
                        : c.cardBorder,
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <UserPlus size={13} color="#F59E0B" />
                <Text style={{ fontSize: 12, fontWeight: "700", color: "#F59E0B" }}>
                  {slCounts.uncontactedLeads} {t("smartLists.uncontactedLeads")}
                </Text>
                {smartFilter === "uncontacted" && (
                  <X size={12} color="#F59E0B" />
                )}
              </Pressable>
            )}
            {slCounts.hotPipeline > 0 && (
              <Pressable
                onPress={() => router.push("/deals")}
                style={({ pressed }) => [
                  {
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: Space.md,
                    paddingVertical: Space.sm,
                    borderRadius: Radius.pill,
                    gap: 6,
                    backgroundColor: c.card,
                    borderWidth: 1,
                    borderColor: c.cardBorder,
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <TrendingUp size={13} color="#10B981" />
                <Text style={{ fontSize: 12, fontWeight: "700", color: "#10B981" }}>
                  {slCounts.hotPipeline} {t("smartLists.hotDeals")}
                </Text>
              </Pressable>
            )}
          </ScrollView>
        )}

        {/* ── Filter Tabs ── */}
        <View style={styles.tabs}>
          {tabs.map((f) => {
            const isActive = filter === f.key;
            return (
              <Pressable
                key={f.key}
                onPress={() => { setFilter(f.key); setSmartFilter(null); }}
                style={[
                  styles.tab,
                  {
                    backgroundColor: isActive ? c.primaryDim : c.card,
                    borderColor: isActive ? c.primaryBorder : c.cardBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    Type.caption,
                    { color: isActive ? c.primary : c.textDim, fontWeight: "700" },
                  ]}
                >
                  {f.label}
                </Text>
                {f.count > 0 && (
                  <View
                    style={[
                      styles.tabBadge,
                      {
                        backgroundColor: isActive ? c.primary : c.textFaint,
                      },
                    ]}
                  >
                    <Text style={[Type.micro, { color: "#FFFFFF" }]}>{f.count}</Text>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* ── Client List ── */}
      <ScrollView
        onScroll={plus.onScroll}
        scrollEventThrottle={32}
        contentContainerStyle={{
          paddingHorizontal: Space.xl,
          paddingTop: Space.md,
          paddingBottom: ADD_CLEARANCE,
          gap: Space.sm,
        }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        // Scrolling the list puts the search keyboard away.
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={c.primary}
          />
        }
      >
        {filtered.length === 0 ? (
          search.trim() ? (
            <EmptyState
              icon="search-outline"
              title={t("empty.noMatchTitle")}
              subtitle={t("empty.noMatchSubtitle", { query: search.trim() })}
            />
          ) : (
            <EmptyState
              icon="people-outline"
              title={t("empty.title")}
              subtitle={t("empty.subtitle")}
              actionLabel={t("empty.actionLabel")}
              onAction={() => setShowAdd(true)}
            />
          )
        ) : (
          filtered.map((cl) => (
            <ClientRow
              key={cl.id}
              client={cl}
              lifetimeGci={top.gciById.get(cl.id)}
              onPress={() => (selecting ? toggleSelected(cl) : setSelectedClient(cl))}
              onCall={handleCall}
              selecting={selecting}
              selected={selectedIds.includes(cl.id)}
            />
          ))
        )}
      </ScrollView>

      <Sheet visible={showTextSheet} onClose={() => !drafting && setShowTextSheet(false)} title="What's the text about?">
        <View style={{ gap: Space.sm }}>
          {([
            { key: "check_in", label: "Check in", hint: "A friendly personal hello that invites a reply." },
            { key: "market_update", label: "Offer a market update", hint: "Offers to send what homes near them are selling for." },
            { key: "custom", label: "My own message", hint: "Tell Flight Crew what to say; it writes it in your voice." },
            { key: "consent_request", label: "Ask to keep in touch", hint: "Asks a past client if they'd like the odd text from you, while their implied consent still holds." },
          ] as const).map((opt) => {
            const active = textPurpose === opt.key;
            return (
              <Pressable
                key={opt.key}
                onPress={() => setTextPurpose(opt.key)}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: Space.md,
                  padding: Space.md,
                  borderRadius: Radius.md,
                  borderWidth: 1,
                  borderColor: active ? c.primary : c.cardBorder,
                  backgroundColor: active ? c.primaryDim : c.card,
                }}
              >
                {active ? <CheckCircle2 size={18} color={c.primary} /> : <Circle size={18} color={c.textDim} />}
                <View style={{ flex: 1 }}>
                  <Text style={[Type.bodyBold, { color: c.text }]}>{opt.label}</Text>
                  <Text style={[Type.caption, { color: c.textDim }]}>{opt.hint}</Text>
                </View>
              </Pressable>
            );
          })}
          <TextInput
            value={textNote}
            onChangeText={setTextNote}
            placeholder={textPurpose === "custom" ? "What would you like to say?" : "Anything to mention? (optional)"}
            placeholderTextColor={c.textFaint}
            multiline
            maxLength={500}
            style={[
              Type.body,
              {
                color: c.text,
                minHeight: 70,
                padding: Space.md,
                borderRadius: Radius.md,
                borderWidth: 1,
                borderColor: c.cardBorder,
                backgroundColor: c.card,
                textAlignVertical: "top",
              },
            ]}
          />
          <Text style={[Type.caption, { color: c.textDim }]}>
            {settings?.text_footer === false
              ? "You review every text before it goes out."
              : "Each text ends with your name and \u201cReply STOP to opt out.\u201d You review every one before it goes out."}
          </Text>
          <Button
            label={drafting ? "Drafting…" : `Draft ${selectedIds.length} text${selectedIds.length === 1 ? "" : "s"}`}
            variant="primary"
            loading={drafting}
            disabled={drafting}
            onPress={handleDraftTexts}
          />
        </View>
      </Sheet>

      {/* ── Client Detail Sheet ── */}
      {selectedClient && (
        <ClientDetailSheet
          client={selectedClient}
          onClose={() => setSelectedClient(null)}
          onCall={handleCall}
          onText={handleText}
          onEmail={handleEmail}
          onUpdate={async (updates) => {
            const ok = await updateClient(selectedClient.id, updates);
            if (ok) {
              // Update the selected client reference with new values
              setSelectedClient((prev) => prev ? { ...prev, ...updates } : null);
            }
            return ok;
          }}
          logPrompt={logPrompt}
          logTitle={logTitle}
          onSkipLog={handlePostContactSkip}
        />
      )}

      {/* ── Post-Contact Logging Sheet (no profile open) ── */}
      {logPrompt && !selectedClient && (
        <Sheet visible onClose={handlePostContactSkip} title={logTitle}>
          {logPrompt}
        </Sheet>
      )}

      {/* ── The "+": add anything, voice notes included (components/add) ── */}
      {!selecting && !selectedClient && <AddButton hidden={plus.hidden} />}

      {/* ── Add Client Sheet ── */}
      <AddClientSheet
        visible={showAdd}
        onClose={() => setShowAdd(false)}
        onAdd={async (cl) => {
          const ok = await addClient(cl);
          if (ok) setShowAdd(false);
          return ok;
        }}
      />
    </SafeAreaView>
  );
}

// ── Client Row ──────────────────────────────────────────────────────────────

function ClientRow({
  client,
  lifetimeGci,
  onPress,
  onCall,
  selecting = false,
  selected = false,
}: {
  client: Client;
  /** The web table's Lifetime GCI; not set for $0 or Hangar clients. */
  lifetimeGci?: number;
  onPress: () => void;
  onCall: (c: Client) => void;
  /** Text queue: rows toggle a check instead of opening the client. */
  selecting?: boolean;
  selected?: boolean;
}) {
  const c = useColors();
  const { mode } = useTheme();
  const s = shadows(mode);
  const { t } = useTranslation("clients");
  const statusColor = STATUS_COLORS[client.status] ?? c.textDim;
  const statusLabel = t(`status.${client.status}`, { defaultValue: client.status });

  // Calendar days, not 24-hour blocks: a call at 10 pm is "1 day ago" the
  // next morning. The red over-30 colour reads the number the row prints.
  const daysSince = localDaysSince(client.last_contact_at);
  const isOverdue = daysSince === null || daysSince > 30;

  return (
    <Card onPress={onPress}>
      <View style={styles.rowInner}>
        {selecting && (
          selected
            ? <CheckCircle2 size={22} color={c.primary} />
            : <Circle size={22} color={c.textDim} />
        )}
        {/* Avatar */}
        <Avatar name={client.name} size="md" color={statusColor} />

        {/* Info */}
        <View style={styles.rowInfo}>
          <Text
            style={[Type.bodyBold, { color: c.text }]}
            numberOfLines={1}
          >
            {client.name}
          </Text>
          <View style={styles.rowMeta}>
            {client.phone && (
              <Text
                style={[Type.caption, { color: c.textMuted }]}
                numberOfLines={1}
              >
                {client.phone}
              </Text>
            )}
            {client.phone && client.email && (
              <Text style={[Type.caption, { color: c.textFaint }]}> | </Text>
            )}
            {client.email && (
              <Text
                style={[Type.caption, { color: c.textMuted, flexShrink: 1 }]}
                numberOfLines={1}
              >
                {client.email}
              </Text>
            )}
          </View>
          {lifetimeGci !== undefined && (
            <Text style={[Type.micro, { color: c.textMuted }]} numberOfLines={1}>
              {t("detail.lifetimeGciAmount", { amount: fmtCurrency(lifetimeGci) })}
            </Text>
          )}
        </View>

        {/* Right side */}
        <View style={styles.rowRight}>
          <Badge
            label={statusLabel}
            color={statusColor}
            size="sm"
          />
          {daysSince !== null ? (
            <Text
              style={[
                Type.micro,
                { color: isOverdue ? c.danger : c.textDim },
              ]}
            >
              {daysSince === 0 ? t("detail.today") : t("detail.daysAgo", { count: daysSince })}
            </Text>
          ) : (
            <Text style={[Type.micro, { color: c.danger }]}>
              {t("detail.never")}
            </Text>
          )}
        </View>

        {/* Inline call button */}
        {client.phone && !selecting ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation?.();
              onCall(client);
            }}
            hitSlop={4}
            style={[
              styles.inlineCallBtn,
              { backgroundColor: c.successDim },
            ]}
          >
            <Phone size={18} color={c.success} />
          </Pressable>
        ) : (
          <View style={{ width: 14 }}>
            <ChevronRight size={14} color={c.textFaint} />
          </View>
        )}

        {client.phone && <ChevronRight size={14} color={c.textFaint} />}
      </View>
    </Card>
  );
}

// ── Post-Contact Logging Form ──────────────────────────────────────────────

const LOG_TITLE_KEY: Record<ContactType, string> = {
  call: "contact.logCall",
  text: "contact.logText",
  email: "contact.logEmail",
};

function PostContactForm({
  contactType,
  clientName,
  daysSinceContact,
  pipelineContext,
  onLog,
  onSkip,
}: {
  contactType: ContactType;
  clientName: string;
  daysSinceContact: number | null;
  pipelineContext: string | null;
  /** False when it wasn't logged: the form stays as it is. */
  onLog: (activityType: ActivityType, notes: string) => Promise<boolean>;
  onSkip: () => void;
}) {
  const c = useColors();
  const { t } = useTranslation("clients");
  const [notes, setNotes] = useState("");
  // An email is logged as one: a note doesn't count as contact.
  const [activityType, setActivityType] = useState<ActivityType>(contactType);
  const [saving, setSaving] = useState(false);

  useSheetDirty(notes.trim() !== "");

  // Build context string
  const contextLine = daysSinceContact !== null
    ? daysSinceContact === 0
      ? t("postContact.contactedToday")
      : daysSinceContact === 1
        ? t("postContact.contactedYesterday")
        : t("postContact.firstContactIn", { count: daysSinceContact })
    : t("postContact.firstEverContact");

  // Suggested note based on pipeline
  const suggestedNote = pipelineContext
    ? `Follow-up re: ${pipelineContext}`
    : null;

  const activityTypes: ActivityType[] = contactType === "email"
    ? ["email", "call", "text", "meeting", "showing", "note"]
    : ["call", "text", "meeting", "showing", "note"];

  const handleLog = async () => {
    setSaving(true);
    const ok = await onLog(activityType, notes);
    if (ok) {
      try { Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); } catch {}
      return; // logged: this form is gone
    }
    setSaving(false);
  };

  return (
    <View>
      {/* Client name + context */}
      <View style={styles.postContactClientRow}>
        <Ionicons name="person-circle" size={24} color={c.primary} />
        <View style={{ flex: 1 }}>
          <Text style={[Type.h3, { color: c.text }]} numberOfLines={1}>
            {clientName}
          </Text>
          <Text style={[Type.caption, { color: daysSinceContact !== null && daysSinceContact > 14 ? "#F59E0B" : c.textDim, marginTop: 2 }]}>
            {contextLine}
          </Text>
        </View>
      </View>

      {/* Pipeline context badge */}
      {pipelineContext && (
        <View style={{
          backgroundColor: c.primaryDim,
          borderRadius: Radius.md,
          padding: Space.md,
          marginBottom: Space.lg,
          borderWidth: 1,
          borderColor: c.primaryBorder,
          flexDirection: "row",
          alignItems: "center",
          gap: Space.sm,
        }}>
          <Ionicons name="briefcase-outline" size={14} color={c.primary} />
          <Text style={[Type.caption, { color: c.primaryLight, flex: 1 }]}>
            {pipelineContext}
          </Text>
        </View>
      )}

      {/* Activity type selector */}
      <Text style={[Type.caption, { color: c.textMuted, marginBottom: Space.sm, marginLeft: Space.xs }]}>
        {t("postContact.activityType")}
      </Text>
      <View style={styles.activityTypeRow}>
        {activityTypes.map((at) => {
          const isSelected = activityType === at;
          return (
            <Pressable
              key={at}
              onPress={() => setActivityType(at)}
              style={[
                styles.activityTypeChip,
                {
                  backgroundColor: isSelected ? c.primaryDim : c.card,
                  borderColor: isSelected ? c.primaryBorder : c.cardBorder,
                },
              ]}
            >
              <Ionicons
                name={ACTIVITY_TYPE_ICONS[at]}
                size={14}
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
                {t(`activity.${at}`)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Notes input with suggested note */}
      <View style={{ marginTop: Space.lg }}>
        <Input
          label={t("postContact.notesLabel")}
          value={notes}
          onChange={setNotes}
          placeholder={suggestedNote ?? t("postContact.notesPlaceholder")}
          multiline
        />
        {suggestedNote && !notes && (
          <Pressable
            onPress={() => setNotes(suggestedNote)}
            style={{ marginTop: Space.xs }}
          >
            <Text style={[Type.micro, { color: c.primary }]}>
              {t("postContact.tapToUse", { note: suggestedNote })}
            </Text>
          </Pressable>
        )}
      </View>

      {/* Action buttons */}
      <View style={{ marginTop: Space.xl, gap: Space.sm }}>
        <Button
          label={saving ? t("postContact.logging") : t("postContact.logAndClose")}
          onPress={handleLog}
          loading={saving}
          variant="primary"
          icon="checkmark-circle"
        />
        <Pressable
          onPress={onSkip}
          style={styles.skipBtn}
        >
          <Text style={[Type.bodyBold, { color: c.textMuted, textAlign: "center" }]}>
            {t("postContact.skipLabel")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

// ── Activity Timeline Colors ─────────────────────────────────────────────────

const ACTIVITY_DOT_COLORS: Record<string, string> = {
  call:    "#10B981", // green
  email:   "#3B82F6", // blue
  text:    "#6366F1", // indigo
  showing: "#F59E0B", // amber
  note:    "#6B7280", // gray
  meeting: "#6B7280", // gray
  offer:   "#8B5CF6", // purple
};

// Stage labels now use t("status.*") from i18n

const TX_STATUS_COLORS: Record<string, string> = {
  closed:  "#10B981",
  pending: "#F59E0B",
  fallen:  "#EF4444",
};

// ── Relative Date Helper ─────────────────────────────────────────────────────

function relativeDate(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diffMs = now - then;
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  // Under a day, hours. From there on, days by the phone's calendar:
  // "Yesterday" is the day before today, not 24 to 48 hours back.
  const diffDays = localDaysSince(dateStr) ?? 0;
  if (diffHours < 24 || diffDays < 1) return `${diffHours}h ago`;
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays} days ago`;
  if (diffDays < 14) return "Last week";
  if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`;
  if (diffDays < 60) return "Last month";
  return `${Math.floor(diffDays / 30)} months ago`;
}

// ── Client Detail Sheet ─────────────────────────────────────────────────────

function ClientDetailSheet({
  client,
  onClose,
  onCall,
  onText,
  onEmail,
  onUpdate,
  logPrompt,
  logTitle,
  onSkipLog,
}: {
  client: Client;
  onClose: () => void;
  onCall: (c: Client) => void;
  onText: (c: Client) => void;
  onEmail: (c: Client) => void;
  onUpdate: (
    updates: Partial<Omit<Client, "id" | "created_at" | "last_contact_at">>,
  ) => Promise<boolean>;
  /** The "log it" form after a call, text or email: shown here in place (no second sheet). */
  logPrompt: React.ReactNode;
  logTitle: string;
  onSkipLog: () => void;
}) {
  const c = useColors();
  const { t } = useTranslation("clients");
  const { t: tCommon } = useTranslation("common");
  const statusColor = STATUS_COLORS[client.status] ?? c.textDim;

  const {
    clientActivities,
    fetchClientActivities,
    getClientDeals,
    quickLogActivity,
  } = useDataStore();

  const [quickLogging, setQuickLogging] = useState<string | null>(null);
  // A voice note recorded on this profile: reviewed here, in place (no second sheet).
  const [voiceProposal, setVoiceProposal] = useState<CaptureProposal | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  // A to-do for this client, on its own form in place (no second sheet).
  const [addingTask, setAddingTask] = useState(false);
  // An offer or a listing showing, logged or opened in place (no second sheet).
  const [offerMode, setOfferMode] = useState<OfferMode | null>(null);

  const [activitiesLoading, setActivitiesLoading] = useState(true);
  const [activitiesUnread, setActivitiesUnread] = useState(false);

  // Edit mode state — wraps the shared ClientFormFields plus the existing
  // status pill row + the new archive controls.
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState<ClientFormState>(() =>
    clientToFormState(client),
  );
  const [editStatus, setEditStatus] = useState(client.status);
  const [editArchived, setEditArchived] = useState<boolean>(
    !!client.archived_at,
  );
  const [editArchiveReason, setEditArchiveReason] =
    useState<NonNullable<Client["archive_reason"]>>(
      client.archive_reason ?? "do_not_contact",
    );
  const [savingEdit, setSavingEdit] = useState(false);

  // Reset edit form when client changes
  useEffect(() => {
    setEditForm(clientToFormState(client));
    setEditStatus(client.status);
    setEditArchived(!!client.archived_at);
    setEditArchiveReason(client.archive_reason ?? "do_not_contact");
  }, [client]);

  const patchEdit = useCallback(
    (p: Partial<ClientFormState>) =>
      setEditForm((prev) => ({ ...prev, ...p })),
    [],
  );

  const handleCancelEdit = useCallback(() => {
    setEditForm(clientToFormState(client));
    setEditStatus(client.status);
    setEditArchived(!!client.archived_at);
    setEditArchiveReason(client.archive_reason ?? "do_not_contact");
    setEditing(false);
  }, [client]);

  const handleSaveEdit = useCallback(async () => {
    // Compose canonical name from first/last (mirrors web)
    const fullName =
      `${editForm.first_name.trim()} ${editForm.last_name.trim()}`.trim() ||
      client.name;
    if (!fullName) return;
    setSavingEdit(true);

    const payload = changedLabelsOnly(buildClientPayload(editForm), client);
    const updates: Partial<Omit<Client, "id" | "created_at" | "last_contact_at">> = {
      name: fullName.slice(0, FIELD_LIMITS.clientName),
      status: editStatus,
      ...payload,
      archived_at: editArchived
        ? client.archived_at ?? new Date().toISOString()
        : null,
      archive_reason: editArchived ? editArchiveReason : null,
    };
    const ok = await onUpdate(updates);
    setSavingEdit(false);
    if (ok) setEditing(false);
  }, [editForm, editStatus, editArchived, editArchiveReason, onUpdate, client]);

  // Fetch activities when sheet opens
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const read = await fetchClientActivities(client.id);
        if (!cancelled) setActivitiesUnread(!read);
      } finally {
        if (!cancelled) setActivitiesLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [client.id]);

  const activities = clientActivities[client.id] ?? [];
  const deals = useMemo(() => getClientDeals(client.name), [client.name]);

  const FLIGHT_STATUSES: { key: string; label: string }[] = [
    { key: "boarding", label: t("status.boarding") },
    { key: "scheduled", label: t("status.scheduled") },
    { key: "in_flight", label: t("status.in_flight") },
    { key: "cruising", label: t("status.cruising") },
  ];

  const editChanged = useChangedSince(`${client.id}:${editing}`, [editForm, editStatus, editArchived, editArchiveReason]);

  // Anything half done on the profile comes first; the prompt waits for it.
  const asking = !!logPrompt && !editing && !voiceProposal && !consentOpen && !addingTask && !offerMode;
  if (asking) {
    return (
      <Sheet visible onClose={onSkipLog} title={logTitle} maxHeight="95%">
        {logPrompt}
      </Sheet>
    );
  }

  const sheetTitle = editing
    ? t("editClient.title")
    : voiceProposal
      ? "Review your note"
      : addingTask
        ? t("detail.followUp")
        : offerMode
          ? t(offerModeTitleKey(offerMode))
          : client.name;
  const editButton = editing || voiceProposal || addingTask || offerMode ? undefined : (
    <Pressable onPress={() => setEditing(true)} hitSlop={8} accessibilityRole="button" style={[styles.editBtn, { backgroundColor: c.primaryDim }]}>
      <Ionicons name="create-outline" size={16} color={c.primary} />
      <Text style={[Type.caption, { color: c.primary, fontWeight: "700" }]}>{t("editClient.edit")}</Text>
    </Pressable>
  );

  return (
    <Sheet visible onClose={onClose} title={sheetTitle} action={editButton} maxHeight="95%" dirty={editing && editChanged}>
      {editing ? (
        /* ── Edit Mode ── */
        <View style={{ gap: Space.md }}>
          {/* Flight status pills — kept at the top because it's the most-edited field */}
          <View style={{ gap: Space.xs }}>
            <Text style={[Type.caption, { color: c.textMuted, marginLeft: Space.xs }]}>
              {t("detail.flightStatus")}
            </Text>
            <View style={styles.statusPillRow}>
              {FLIGHT_STATUSES.map((fs) => {
                const isSelected = editStatus === fs.key;
                const pillColor = STATUS_COLORS[fs.key] ?? c.textDim;
                return (
                  <Pressable
                    key={fs.key}
                    onPress={() => setEditStatus(fs.key)}
                    style={[
                      styles.statusPill,
                      {
                        backgroundColor: isSelected ? pillColor + "38" : c.card,
                        borderColor: isSelected ? pillColor + "80" : c.cardBorder,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.statusPillDot,
                        { backgroundColor: pillColor },
                      ]}
                    />
                    <Text
                      style={[
                        Type.caption,
                        {
                          color: isSelected ? pillColor : c.textDim,
                          fontWeight: isSelected ? "700" : "500",
                        },
                      ]}
                    >
                      {fs.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <ClientFormFields state={editForm} setState={patchEdit} />

          {/* ── Archive ── */}
          <View
            style={{
              gap: Space.sm,
              padding: Space.md,
              borderRadius: Radius.md,
              borderWidth: 1,
              borderColor: c.cardBorder,
              backgroundColor: c.card,
            }}
          >
            <Pressable
              onPress={() => setEditArchived((a) => !a)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: Space.sm,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <View
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 4,
                  borderWidth: 2,
                  borderColor: editArchived ? c.warning : c.cardBorder,
                  backgroundColor: editArchived ? c.warning : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {editArchived && (
                  <Ionicons name="checkmark" size={14} color="#FFFFFF" />
                )}
              </View>
              <Text style={[Type.bodyBold, { color: c.text, flex: 1 }]}>
                {t("editClient.archiveLabel")}
              </Text>
            </Pressable>
            {editArchived && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: Space.xs }}>
                {(["deceased", "moved_away", "do_not_contact", "other"] as const).map(
                  (r) => {
                    const selected = editArchiveReason === r;
                    return (
                      <Pressable
                        key={r}
                        onPress={() => setEditArchiveReason(r)}
                        style={({ pressed }) => ({
                          paddingHorizontal: Space.md,
                          height: 30,
                          borderRadius: Radius.pill,
                          borderWidth: 1,
                          borderColor: selected ? c.warning : c.cardBorder,
                          backgroundColor: selected ? c.warningDim : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                          opacity: pressed ? 0.7 : 1,
                        })}
                      >
                        <Text
                          style={[
                            Type.caption,
                            {
                              color: selected ? c.warning : c.textSecondary,
                              fontWeight: selected ? "700" : "500",
                            },
                          ]}
                        >
                          {t(`editClient.archiveReasons.${r}`)}
                        </Text>
                      </Pressable>
                    );
                  },
                )}
              </View>
            )}
          </View>

          {/* Save / Cancel */}
          <View style={{ marginTop: Space.sm, gap: Space.sm }}>
            <Button
              label={savingEdit ? t("editClient.saving") : t("editClient.save")}
              onPress={handleSaveEdit}
              loading={savingEdit}
              disabled={
                !(editForm.first_name.trim() || editForm.last_name.trim() || client.name)
              }
              variant="primary"
              icon="checkmark-circle"
            />
            <Pressable onPress={handleCancelEdit} style={styles.skipBtn}>
              <Text style={[Type.bodyBold, { color: c.textMuted, textAlign: "center" }]}>
                {tCommon("nav.cancel")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : voiceProposal ? (
        /* ── Voice note review: confirm saves, cancel saves nothing ── */
        <VoiceCaptureCard
          proposal={voiceProposal}
          onClose={() => {
            setVoiceProposal(null);
            void fetchClientActivities(client.id);
          }}
        />
      ) : addingTask ? (
        <>
          <TaskFields forClient={{ id: client.id, name: client.name }} onSaved={() => setAddingTask(false)} />
          <Pressable onPress={() => setAddingTask(false)} style={styles.skipBtn}>
            <Text style={[Type.bodyBold, { color: c.textMuted, textAlign: "center" }]}>{tCommon("nav.cancel")}</Text>
          </Pressable>
        </>
      ) : offerMode ? (
        <ClientOfferPanel clientId={client.id} mode={offerMode} onDone={() => setOfferMode(null)} />
      ) : (
        /* ── View Mode (existing) ── */
        <>
      {/* ── Client Header ── */}
      <View style={styles.detailHeader}>
        <Avatar name={client.name} size="lg" color={statusColor} />
        <View style={{ flex: 1, gap: Space.xs }}>
          <Text style={[Type.h2, { color: c.text }]}>{client.name}</Text>
          <Badge
            label={t(`status.${client.status}`, { defaultValue: client.status })}
            color={statusColor}
            size="sm"
          />
          {/* Auto-transition countdown removed: landed stage was collapsed into cruising. */}
        </View>
      </View>

      {/* ── Contact Info Card ── */}
      {(client.email || client.phone) && (
        <View
          style={[
            styles.infoCard,
            {
              backgroundColor: c.card,
              borderColor: c.cardBorder,
            },
          ]}
        >
          {client.email && (
            <View style={styles.infoRow}>
              <Ionicons name="mail-outline" size={16} color={c.textMuted} />
              <Text style={[Type.body, { color: c.textSecondary, flex: 1 }]}>
                {client.email}
              </Text>
            </View>
          )}
          {client.phone && (
            <View style={styles.infoRow}>
              <Ionicons name="call-outline" size={16} color={c.textMuted} />
              <Text style={[Type.body, { color: c.textSecondary, flex: 1 }]}>
                {client.phone}
              </Text>
            </View>
          )}
        </View>
      )}

      {/* ── Action Buttons ── */}
      <View style={styles.actionRow}>
        <ActionButton
          icon="call"
          label={t("contact.call")}
          color={c.success}
          onPress={() => onCall(client)}
        />
        <ActionButton
          icon="chatbubble-ellipses"
          label={t("contact.text")}
          color={c.blue}
          onPress={() => onText(client)}
        />
        <ActionButton
          icon="mail"
          label={t("contact.email")}
          color={c.purple}
          onPress={() => onEmail(client)}
        />
      </View>

      {/* ── Quick-Log Buttons (one-tap, no sheet) ── */}
      <View style={{ marginBottom: Space.lg }}>
        <Text style={[Type.label, { color: c.textMuted, marginBottom: Space.sm }]}>
          {t("quickLog.title")}
        </Text>
        <View style={{ flexDirection: "row", gap: Space.sm }}>
          {(
            [
              { key: "call", label: t("quickLog.justCalled"), icon: "call" as const, color: "#10B981" },
              { key: "text", label: t("quickLog.justTexted"), icon: "chatbubble-ellipses" as const, color: "#3B82F6" },
              { key: "voicemail", label: t("quickLog.voicemail"), icon: "recording" as const, color: "#8B5CF6" },
            ] as const
          ).map((q) => (
            <Pressable
              key={q.key}
              onPress={async () => {
                setQuickLogging(q.key);
                try {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                } catch {}
                await quickLogActivity(client.id, q.key as any);
                await fetchClientActivities(client.id);
                setQuickLogging(null);
              }}
              disabled={quickLogging !== null}
              style={({ pressed }) => [
                {
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  paddingVertical: Space.sm + 2,
                  borderRadius: Radius.md,
                  backgroundColor: quickLogging === q.key ? q.color + "55" : q.color + "26",
                  borderWidth: 1,
                  borderColor: q.color + "55",
                },
                pressed && { opacity: 0.7, transform: [{ scale: 0.96 }] },
              ]}
            >
              <Ionicons name={q.icon} size={14} color={q.color} />
              <Text style={{ fontSize: 11, fontWeight: "700", color: q.color }}>
                {quickLogging === q.key ? t("quickLog.logged") : q.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      {/* ── Follow up on a day: a to-do for this client ── */}
      <View style={{ marginBottom: Space.lg }}>
        <Button label={t("detail.followUp")} variant="secondary" icon="calendar-outline" onPress={() => setAddingTask(true)} />
      </View>

      {/* ── Voice note: "she" is this client ── */}
      <View style={{ marginBottom: Space.lg }}>
        <VoiceCaptureButton
          variant="inline"
          context={{ clientId: client.id, clientName: client.name }}
          onProposal={setVoiceProposal}
        />
      </View>
      {/* ── Consent (CASL consent ledger, 00183): badge + Record consent ── */}
      <ConsentCard clientId={client.id} onOpenChange={setConsentOpen} />

      {/* ── Tags ── */}
      {client.tags.length > 0 && (
        <View style={styles.tagsRow}>
          {client.tags.map((t) => (
            <Badge key={t} label={t} size="sm" />
          ))}
        </View>
      )}

      {/* ── Notes ── */}
      {!!client.notes && (
        <View
          style={[
            styles.notesCard,
            {
              backgroundColor: c.card,
              borderColor: c.cardBorder,
            },
          ]}
        >
          <Text style={[Type.caption, { color: c.textMuted, marginBottom: Space.xs }]}>
            {t("detail.notes")}
          </Text>
          <Text style={[Type.body, { color: c.textSecondary }]}>
            {client.notes}
          </Text>
        </View>
      )}

      {/* ── Offers, listing showings and a short look-back (00220) ── */}
      <ClientOffersSection clientId={client.id} onOpen={setOfferMode} />

      {/* ── Activity Timeline ── */}
      <View style={{ marginTop: Space.xl }}>
        <Text style={[Type.label, { color: c.textMuted, marginBottom: Space.md }]}>
          {t("detail.recentActivity")}
        </Text>
        {activitiesLoading && activities.length === 0 ? (
          <View style={{ alignItems: "center", paddingVertical: Space.xl }}>
            <ActivityIndicator size="small" color={c.primary} />
          </View>
        ) : activities.length === 0 ? (
          <Text style={[Type.body, { color: c.textDim, marginBottom: Space.lg }]}>
            {t(activitiesUnread ? "detail.activityNotLoaded" : "detail.noActivity")}
          </Text>
        ) : (
          <View style={{ marginBottom: Space.md }}>
            {activities.map((act, idx) => {
              const isLast = idx === activities.length - 1;
              const dotColor = ACTIVITY_DOT_COLORS[act.type] ?? c.textDim;
              const typeLabel =
                t(`activity.${act.type}`, { defaultValue: act.type });
              return (
                <View key={act.id} style={styles.timelineRow}>
                  {/* Left: dot + connecting line */}
                  <View style={styles.timelineLeft}>
                    <View
                      style={[
                        styles.timelineDot,
                        { backgroundColor: dotColor },
                      ]}
                    />
                    {!isLast && (
                      <View
                        style={[
                          styles.timelineLine,
                          { backgroundColor: c.divider },
                        ]}
                      />
                    )}
                  </View>

                  {/* Right: content */}
                  <View style={styles.timelineContent}>
                    <View style={styles.timelineHeader}>
                      <Text
                        style={[
                          Type.caption,
                          { color: dotColor, fontWeight: "700" },
                        ]}
                      >
                        {typeLabel}
                      </Text>
                      <Text style={[Type.micro, { color: c.textDim }]}>
                        {relativeDate(act.activity_date)}
                      </Text>
                    </View>
                    {act.description ? (
                      <Text
                        style={[
                          Type.body,
                          { color: c.textSecondary, marginTop: 2 },
                        ]}
                        numberOfLines={2}
                      >
                        {act.description}
                      </Text>
                    ) : null}
                  </View>
                </View>
              );
            })}
            {activitiesUnread && (
              <Text style={[Type.caption, { color: c.textDim }]}>{t("detail.activityNotLoaded")}</Text>
            )}
          </View>
        )}
      </View>

      {/* ── Linked Deals ── */}
      <View style={{ marginTop: Space.lg }}>
        <Text style={[Type.label, { color: c.textMuted, marginBottom: Space.md }]}>
          {t("detail.deals")}
        </Text>
        {deals.pipeline.length === 0 && deals.transactions.length === 0 ? (
          <Text style={[Type.body, { color: c.textDim, marginBottom: Space.lg }]}>
            {t("detail.noLinkedDeals")}
          </Text>
        ) : (
          <View style={{ gap: Space.sm, marginBottom: Space.lg }}>
            {/* Pipeline deals */}
            {deals.pipeline.map((deal) => {
              const stageColor = STAGE_COLORS[deal.stage] ?? c.textDim;
              return (
                <View
                  key={deal.id}
                  style={[
                    styles.dealRow,
                    {
                      backgroundColor: c.card,
                      borderColor: c.cardBorder,
                    },
                  ]}
                >
                  <Badge
                    label={t(`status.${deal.stage}`, { defaultValue: deal.stage })}
                    color={stageColor}
                    size="sm"
                  />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text
                      style={[Type.caption, { color: c.text }]}
                      numberOfLines={1}
                    >
                      {deal.address || t("detail.noAddress")}
                    </Text>
                    <Text style={[Type.micro, { color: c.textDim }]}>
                      {t("detail.estimated", { amount: fmtCurrency(deal.estimated_price) })}
                    </Text>
                  </View>
                </View>
              );
            })}

            {/* Transactions */}
            {deals.transactions.map((tx) => {
              const txColor = TX_STATUS_COLORS[tx.status] ?? c.textDim;
              const gci = computeGCI(tx);
              return (
                <View
                  key={tx.id}
                  style={[
                    styles.dealRow,
                    {
                      backgroundColor: c.card,
                      borderColor: c.cardBorder,
                    },
                  ]}
                >
                  <Badge
                    label={tx.status.charAt(0).toUpperCase() + tx.status.slice(1)}
                    color={txColor}
                    size="sm"
                  />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text
                      style={[Type.caption, { color: c.text }]}
                      numberOfLines={1}
                    >
                      {tx.address || t("detail.noAddress")}
                    </Text>
                    <Text style={[Type.micro, { color: c.textDim }]}>
                      {t("detail.gciAmount", { amount: fmtCurrency(gci) })}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>
        </>
      )}
    </Sheet>
  );
}

// ── Action Button ───────────────────────────────────────────────────────────

function ActionButton({
  icon,
  label,
  color,
  onPress,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  color: string;
  onPress: () => void;
}) {
  const scaleAnim = useState(() => new Animated.Value(1))[0];

  const handlePressIn = () => {
    Animated.timing(scaleAnim, {
      toValue: 0.95,
      duration: 100,
      useNativeDriver: true,
    }).start();
  };

  const handlePressOut = () => {
    Animated.timing(scaleAnim, {
      toValue: 1,
      duration: 100,
      useNativeDriver: true,
    }).start();
  };

  return (
    <Pressable
      onPress={onPress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={{ flex: 1 }}
    >
      <Animated.View
        style={[
          styles.actionBtn,
          {
            backgroundColor: color + "38",
            borderColor: color + "66",
            transform: [{ scale: scaleAnim }],
          },
        ]}
      >
        <Ionicons name={icon} size={22} color={color} />
        <Text style={[Type.caption, { color, fontWeight: "700" }]}>{label}</Text>
      </Animated.View>
    </Pressable>
  );
}

// ── Add Client Sheet ────────────────────────────────────────────────────────

function AddClientSheet({
  visible,
  onClose,
  onAdd,
}: {
  visible: boolean;
  onClose: () => void;
  onAdd: (
    c: Partial<Omit<Client, "id" | "created_at">> & {
      name: string;
      status: string;
      tags: string[];
    },
  ) => Promise<boolean>;
}) {
  const c = useColors();
  const { t } = useTranslation("clients");
  const [form, setForm] = useState<ClientFormState>(EMPTY_CLIENT_FORM);
  const [saving, setSaving] = useState(false);

  const patch = useCallback(
    (p: Partial<ClientFormState>) => setForm((prev) => ({ ...prev, ...p })),
    [],
  );

  // Derived name (display + dedup key on the server)
  const fullName = `${form.first_name.trim()} ${form.last_name.trim()}`.trim();

  const handleSubmit = async () => {
    // ── Validate the high-impact fields (email + phone) ─────────────────
    const v = validateClient({
      name: fullName,
      email: form.email.trim() || null,
      phone: form.phone.trim() || null,
    });
    if (!v.valid) {
      Alert.alert("Invalid", v.errors[0]);
      return;
    }
    if (!fullName) {
      Alert.alert("Invalid", t("addClient.missingName"));
      return;
    }
    setSaving(true);
    const payload = buildClientPayload(form);
    const ok = await onAdd({
      name: fullName.slice(0, FIELD_LIMITS.clientName),
      status: "boarding",
      tags: [],
      ...payload,
    });
    setSaving(false);
    if (ok) {
      setForm(EMPTY_CLIENT_FORM);
    }
  };

  const handleClose = () => {
    setForm(EMPTY_CLIENT_FORM);
    onClose();
  };

  return (
    <Sheet
      visible={visible}
      onClose={handleClose}
      title={t("addClient.title")}
      maxHeight="95%"
      dirty={JSON.stringify(form) !== JSON.stringify(EMPTY_CLIENT_FORM)}
    >
      <View style={{ gap: Space.md, paddingBottom: Space.lg }}>
        <ClientFormFields state={form} setState={patch} />
        <View style={{ marginTop: Space.sm }}>
          <Button
            label={saving ? t("addClient.adding") : t("addClient.save")}
            onPress={handleSubmit}
            loading={saving}
            disabled={!fullName}
            variant="primary"
            icon="person-add"
          />
        </View>
      </View>
    </Sheet>
  );
}

// ── Styles ──────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  // Header
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },

  // Search bar
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.sm,
    marginTop: Space.lg,
    paddingHorizontal: Space.lg,
    height: 48,
    borderRadius: Radius.md,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    height: 48,
    paddingVertical: 0,
  },

  // Filter tabs
  tabs: {
    flexDirection: "row",
    gap: Space.sm,
    marginTop: Space.md,
    marginBottom: Space.xs,
  },
  tab: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Space.xs,
    height: 44,
    borderRadius: Radius.sm,
    borderWidth: 1,
  },
  tabBadge: {
    minWidth: 20,
    height: 20,
    borderRadius: Radius.pill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: Space.xs,
  },

  // Client row
  rowInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.md,
    minHeight: 48,
  },
  rowInfo: {
    flex: 1,
    gap: 2,
  },
  rowMeta: {
    flexDirection: "row",
    alignItems: "center",
  },
  rowRight: {
    alignItems: "flex-end",
    gap: Space.xs,
  },

  // Inline call button
  inlineCallBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },

  // Post-contact sheet
  postContactClientRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.sm,
    marginBottom: Space.xl,
  },
  activityTypeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Space.sm,
    marginBottom: Space.xs,
  },
  activityTypeChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.xs,
    paddingHorizontal: Space.md,
    height: 36,
    borderRadius: Radius.pill,
    borderWidth: 1,
  },
  skipBtn: {
    paddingVertical: Space.md,
  },

  // Detail sheet
  detailHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.lg,
    marginBottom: Space.xl,
  },
  infoCard: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Space.lg,
    gap: Space.md,
    marginBottom: Space.lg,
  },
  infoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.sm,
  },

  // Action buttons
  actionRow: {
    flexDirection: "row",
    gap: Space.md,
    marginBottom: Space.lg,
  },
  actionBtn: {
    borderRadius: Radius.md,
    paddingVertical: Space.lg,
    alignItems: "center",
    gap: Space.sm,
    borderWidth: 1,
  },

  // Tags & notes
  tagsRow: {
    flexDirection: "row",
    gap: Space.sm,
    flexWrap: "wrap",
    marginBottom: Space.md,
  },
  notesCard: {
    borderRadius: Radius.md,
    borderWidth: 1,
    padding: Space.lg,
  },

  // Activity timeline
  timelineRow: {
    flexDirection: "row",
    minHeight: 48,
  },
  timelineLeft: {
    width: 20,
    alignItems: "center",
  },
  timelineDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 5,
  },
  timelineLine: {
    width: 1,
    flex: 1,
    marginTop: 4,
    marginBottom: 4,
  },
  timelineContent: {
    flex: 1,
    paddingLeft: Space.sm,
    paddingBottom: Space.md,
  },
  timelineHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },

  // Deal rows
  dealRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.md,
    padding: Space.md,
    borderRadius: Radius.md,
    borderWidth: 1,
  },

  // Edit button
  editBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.xs,
    paddingHorizontal: Space.md,
    height: 32,
    borderRadius: Radius.pill,
  },

  // Status pill row (edit mode)
  statusPillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Space.sm,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: Space.xs,
    paddingHorizontal: Space.md,
    height: 34,
    borderRadius: Radius.pill,
    borderWidth: 1,
  },
  statusPillDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
});
