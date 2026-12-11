/**
 * Full Morning Briefing screen — expanded version of Today's Focus.
 * Shows all briefing items organized by severity with actionable context.
 */

import { useMemo, useCallback, useState, useEffect, useRef } from "react";
import {
  View,
  Text,
  ScrollView,
  RefreshControl,
  Pressable,
  Animated,
  ActivityIndicator,
  type DimensionValue,
} from "react-native";
import { useRouter } from "expo-router";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { useDataStore } from "@/stores/data-store";
import type { BriefingItem } from "@/stores/data-store";
import { BriefingRow } from "@/components/BriefingRow";
import { MorningListSection } from "@/components/MorningListSection";
import { supabase } from "@/lib/supabase";
import { useT } from "@/lib/useT";
import { NAV } from "@/lib/app-nav";
import {
  useColors,
  Space,
  Radius,
  Type,
  fmtCurrency,
  fmtCompact,
  dayOfYear,
} from "@/lib/theme";
import {
  Sunrise,
  AlertTriangle,
  Eye,
  CalendarClock,
  CheckCircle2,
  TrendingUp,
  Briefcase,
  Users,
  Sparkles,
  ChevronDown,
} from "lucide-react-native";

// ── AI Briefing Types & Config ────────────────────────────────────────────────

const API_URL =
  process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";

interface AIBriefingContent {
  greeting: string;
  priorities: string[];
  alerts: string[];
  encouragement: string;
}

interface AIBriefingResponse {
  briefing: AIBriefingContent;
  generated_at: string;
  source: string;
}

const daysInYear = (y: number) => ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;

const SEVERITY_ORDER = { urgent: 0, attention: 1, upcoming: 2 } as const;

function groupBySeverity(items: BriefingItem[]) {
  const groups: Record<string, BriefingItem[]> = {
    urgent: [],
    attention: [],
    upcoming: [],
  };
  for (const item of items) {
    groups[item.severity]?.push(item);
  }
  return groups;
}

const SEVERITY_META = {
  urgent: {
    labelKey: "briefing.needsAttention",
    icon: AlertTriangle,
    color: "#EF4444",
    bg: "rgba(239,68,68,0.08)",
  },
  attention: {
    labelKey: "briefing.worthALook",
    icon: Eye,
    color: "#F59E0B",
    bg: "rgba(245,158,11,0.08)",
  },
  upcoming: {
    labelKey: "briefing.comingUp",
    icon: CalendarClock,
    color: "#3B5EF6",
    bg: "rgba(59,94,246,0.08)",
  },
} as const;

// ── Session-level cache for AI briefing (survives re-renders, resets on app restart) ──
let _aiBriefingCache: AIBriefingContent | null = null;

/**
 * The AI briefing as the card renders it, or null when the body isn't one.
 * The route serves a cached row (precomputed_insights.content) or a fresh
 * one; either way the card needs the four fields, and a missing list must
 * not crash it.
 */
function toBriefing(body: unknown): AIBriefingContent | null {
  const b = (body as Partial<AIBriefingResponse> | null)?.briefing as Partial<AIBriefingContent> | undefined;
  if (!b || typeof b.greeting !== "string") return null;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    greeting: b.greeting,
    priorities: strings(b.priorities),
    alerts: strings(b.alerts),
    encouragement: typeof b.encouragement === "string" ? b.encouragement : "",
  };
}

/**
 * `/api/briefing` (the web dashboard's AI morning briefing). It takes the
 * phone's Bearer token since 2026-10-14; before that it read only the web
 * session cookie, answered the phone 401, and this card never showed.
 * `/api/mobile/briefing` is a different thing (the CRM items list below).
 */
function useAIBriefing(reloadKey: number) {
  const [data, setData] = useState<AIBriefingContent | null>(_aiBriefingCache);
  const [loading, setLoading] = useState(_aiBriefingCache === null);

  useEffect(() => {
    // Loaded once per app session; a pull-to-refresh retries after a miss.
    if (_aiBriefingCache) return;
    let cancelled = false;
    setLoading(true);

    (async () => {
      try {
        const session = (await supabase.auth.getSession()).data.session;
        if (!session) return;

        const res = await fetch(`${API_URL}/api/briefing`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        if (!res.ok) {
          console.warn("AI briefing:", res.status);
          return;
        }

        const briefing = toBriefing(await res.json());
        if (briefing && !cancelled) {
          _aiBriefingCache = briefing;
          setData(briefing);
        }
      } catch (err) {
        // Card just won't show; the CRM briefing below still does.
        console.warn("AI briefing error:", err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  return { data, loading };
}

// ── AI Briefing Card ──────────────────────────────────────────────────────────

function AIBriefingCard({ c, reloadKey }: { c: ReturnType<typeof useColors>; reloadKey: number }) {
  const { data, loading } = useAIBriefing(reloadKey);
  const [collapsed, setCollapsed] = useState(false);
  const animHeight = useRef(new Animated.Value(1)).current;

  const toggle = useCallback(() => {
    Animated.timing(animHeight, {
      toValue: collapsed ? 1 : 0,
      duration: 250,
      useNativeDriver: false,
    }).start();
    setCollapsed((v) => !v);
  }, [collapsed, animHeight]);

  // Loading skeleton
  if (loading) {
    return (
      <View
        style={{
          marginHorizontal: Space.xl,
          marginBottom: Space.xl,
          backgroundColor: "rgba(99,102,241,0.06)",
          borderRadius: Radius.lg,
          borderWidth: 1,
          borderColor: "rgba(99,102,241,0.15)",
          padding: Space.lg,
          gap: Space.md,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
          <ActivityIndicator size="small" color={c.primary} />
          <Text style={{ ...Type.caption, color: c.primaryLight }}>
            Preparing your AI briefing...
          </Text>
        </View>
        {[80, 60, 70].map((w, i) => (
          <View
            key={i}
            style={{
              height: 12,
              width: `${w}%` as DimensionValue,
              backgroundColor: c.divider,
              borderRadius: 6,
            }}
          />
        ))}
      </View>
    );
  }

  // No data — hidden gracefully
  if (!data) return null;

  return (
    <View
      style={{
        marginHorizontal: Space.xl,
        marginBottom: Space.xl,
        borderRadius: Radius.lg,
        borderWidth: 1,
        borderColor: "rgba(99,102,241,0.20)",
        overflow: "hidden",
      }}
    >
      {/* Gradient-like tinted background */}
      <View
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: "rgba(99,102,241,0.06)",
        }}
      />

      {/* Header — always visible */}
      <Pressable
        onPress={toggle}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: Space.lg,
          paddingVertical: Space.md,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: Space.sm }}>
          <Sparkles size={16} color={c.primary} />
          <Text style={{ ...Type.label, color: c.primary, fontWeight: "700" }}>
            AI Morning Briefing
          </Text>
        </View>
        <Animated.View
          style={{
            transform: [
              {
                rotate: animHeight.interpolate({
                  inputRange: [0, 1],
                  outputRange: ["180deg", "0deg"],
                }),
              },
            ],
          }}
        >
          <ChevronDown size={16} color={c.primaryLight} />
        </Animated.View>
      </Pressable>

      {/* Collapsible body */}
      <Animated.View
        style={{
          maxHeight: animHeight.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 800],
          }),
          opacity: animHeight,
          overflow: "hidden",
        }}
      >
        <View style={{ paddingHorizontal: Space.lg, paddingBottom: Space.lg, gap: Space.md }}>
          {/* Greeting */}
          <Text style={{ ...Type.body, color: c.text, fontWeight: "600" }}>
            {data.greeting}
          </Text>

          {/* Priorities */}
          {data.priorities.length > 0 && (
            <View style={{ gap: Space.xs }}>
              <Text style={{ ...Type.label, color: c.textMuted, marginBottom: 2 }}>
                PRIORITIES
              </Text>
              {data.priorities.map((p, i) => (
                <Text key={i} style={{ ...Type.body, color: c.text }}>
                  {i + 1}. {p}
                </Text>
              ))}
            </View>
          )}

          {/* Alerts */}
          {data.alerts.length > 0 && (
            <View
              style={{
                backgroundColor: "rgba(245,158,11,0.10)",
                borderRadius: Radius.md,
                borderWidth: 1,
                borderColor: "rgba(245,158,11,0.25)",
                padding: Space.md,
                gap: Space.xs,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: Space.xs }}>
                <AlertTriangle size={13} color="#F59E0B" />
                <Text style={{ ...Type.label, color: "#F59E0B" }}>ALERTS</Text>
              </View>
              {data.alerts.map((a, i) => (
                <Text key={i} style={{ ...Type.caption, color: c.text }}>
                  {a}
                </Text>
              ))}
            </View>
          )}

          {/* Encouragement */}
          <Text style={{ ...Type.caption, color: c.primaryLight, fontStyle: "italic" }}>
            {data.encouragement}
          </Text>
        </View>
      </Animated.View>
    </View>
  );
}

export default function BriefingScreen() {
  const router = useRouter();
  const c = useColors();
  const { t } = useT("profile");
  const {
    todayBriefing,
    clients,
    pipeline,
    tasks,
    briefings,
    fetchAll,
    fetchBriefing,
    fetchMorningList,
    smartListCounts,
    runwayScore,
    ytdGci,
    ytdDealCount,
    settings,
  } = useDataStore();

  const [refreshing, setRefreshing] = useState(false);

  // The email assistant's list is read fresh each time the briefing opens;
  // the last copy shows meanwhile (and offline).
  useEffect(() => {
    void fetchMorningList();
  }, [fetchMorningList]);
  // Bumped by pull-to-refresh so the AI card retries if it didn't load.
  const [aiReloadKey, setAiReloadKey] = useState(0);

  const briefing = useMemo(
    () => todayBriefing(),
    // `briefings` is the engine-fetched cache; include it so the memo
    // recomputes when /api/mobile/briefing resolves (audit red flag #3).
    [clients, pipeline, tasks, briefings, todayBriefing]
  );
  const groups = useMemo(() => groupBySeverity(briefing), [briefing]);
  // The briefing lists tasks due today but not overdue ones, so an empty
  // briefing can't say "no urgent client actions" while any are overdue.
  const overdueTaskCount = useMemo(() => {
    const today = localISODate();
    return tasks.filter((task) => task.due_date && task.due_date < today).length;
  }, [tasks]);
  const counts = useMemo(() => smartListCounts(), [clients, pipeline]);
  const score = runwayScore();
  const gci = ytdGci();
  const deals = ytdDealCount();
  const goalGci = settings?.goal_gci ?? 0;

  const onRefresh = async () => {
    setRefreshing(true);
    // Refresh both the local data and the engine-emitted briefing in
    // parallel — the engine fetch is fire-and-forget on cold start but
    // explicit on pull-to-refresh. See audit red flag #3.
    setAiReloadKey((k) => k + 1);
    await Promise.all([fetchAll(), fetchBriefing(), fetchMorningList()]);
    setRefreshing(false);
  };

  const handleBriefingPress = useCallback(
    (item: BriefingItem) => {
      // Briefing is pushed over the tabs: a tab is reached by going back to
      // the tabs (dismissTo), never by pushing a second copy of them.
      if (item.type === "hot_pipeline") {
        router.dismissTo(NAV.deals);
      } else if (item.clientId) {
        router.dismissTo({ pathname: NAV.clients, params: { clientId: item.clientId } });
      } else if (item.type === "task_due_today") {
        router.push(NAV.checklist);
      }
    },
    [router]
  );

  const now = new Date();
  const hour = now.getHours();
  const timeOfDay =
    hour < 12 ? t("briefing.morning") : hour < 17 ? t("briefing.afternoon") : t("briefing.evening");
  const dateStr = now.toLocaleDateString("en-CA", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });

  // Progress through the year
  const doy = dayOfYear();
  const yearProgress = Math.round((doy / daysInYear(new Date().getFullYear())) * 100);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.bg }}
      contentContainerStyle={{ paddingBottom: 100 }}
      showsVerticalScrollIndicator={false}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={c.primary}
        />
      }
    >
      {/* ── Header ── */}
      <View
        style={{
          paddingHorizontal: Space.xl,
          paddingTop: Space.lg,
          paddingBottom: Space.xl,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: Space.sm,
            marginBottom: Space.sm,
          }}
        >
          <Sunrise size={20} color="#F59E0B" />
          <Text style={{ ...Type.caption, color: c.textDim }}>
            {t("briefing.greeting", { timeOfDay })}
          </Text>
        </View>
        <Text style={{ ...Type.hero, color: c.text }}>{dateStr}</Text>
      </View>

      {/* ── AI Morning Briefing ── */}
      <AIBriefingCard c={c} reloadKey={aiReloadKey} />

      {/* ── Quick Stats Row ── */}
      <View
        style={{
          flexDirection: "row",
          paddingHorizontal: Space.xl,
          gap: Space.md,
          marginBottom: Space.xxl,
        }}
      >
        <QuickStat
          icon={<TrendingUp size={14} color={c.gold} />}
          label={t("briefing.score")}
          value={String(score)}
          c={c}
        />
        <QuickStat
          icon={<Briefcase size={14} color={c.primaryLight} />}
          label={t("briefing.ytdGci")}
          value={fmtCompact(gci)}
          c={c}
        />
        <QuickStat
          icon={<Users size={14} color={c.cyan} />}
          label={t("briefing.deals")}
          value={String(deals)}
          c={c}
        />
      </View>

      {/* ── Goal pace indicator ── */}
      {goalGci > 0 && (
        <View
          style={{
            marginHorizontal: Space.xl,
            marginBottom: Space.xxl,
            backgroundColor: c.card,
            borderRadius: Radius.lg,
            borderWidth: 1,
            borderColor: c.cardBorder,
            padding: Space.md,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              marginBottom: Space.sm,
            }}
          >
            <Text style={{ ...Type.caption, color: c.textDim }}>
              {t("briefing.goalProgress", { day: doy })}
            </Text>
            <Text
              style={{ ...Type.caption, color: c.primary, fontWeight: "700" }}
            >
              {t("briefing.percentOfGoal", { percent: Math.round((gci / goalGci) * 100) })}
            </Text>
          </View>
          <View
            style={{
              height: 6,
              borderRadius: 3,
              backgroundColor: c.divider,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                height: 6,
                borderRadius: 3,
                width:
                  `${Math.min(Math.round((gci / goalGci) * 100), 100)}%` as DimensionValue,
                backgroundColor:
                  gci / goalGci >= doy / daysInYear(new Date().getFullYear()) ? "#10B981" : "#F59E0B",
              }}
            />
          </View>
          <Text
            style={{
              ...Type.micro,
              color: c.textDim,
              marginTop: Space.xs,
            }}
          >
            {gci / goalGci >= doy / daysInYear(new Date().getFullYear())
              ? t("briefing.aheadOfPace")
              : t("briefing.behindPace", { amount: fmtCompact(Math.max(0, goalGci * (doy / daysInYear(new Date().getFullYear())) - gci)) })}
          </Text>
        </View>
      )}

      {/* ── Smart List Summary ── */}
      {(counts.overdueFollowups > 0 ||
        counts.uncontactedLeads > 0 ||
        counts.hotPipeline > 0) && (
        <View
          style={{
            marginHorizontal: Space.xl,
            marginBottom: Space.xxl,
          }}
        >
          <Text
            style={{
              ...Type.label,
              color: c.textMuted,
              marginBottom: Space.md,
            }}
          >
            {t("briefing.atAGlance")}
          </Text>
          <View style={{ flexDirection: "row", gap: Space.sm, flexWrap: "wrap" }}>
            {counts.overdueFollowups > 0 && (
              <GlancePill
                count={counts.overdueFollowups}
                label={t("briefing.overdueFollowUps")}
                color="#EF4444"
              />
            )}
            {counts.uncontactedLeads > 0 && (
              <GlancePill
                count={counts.uncontactedLeads}
                label={t("briefing.newLeads")}
                color="#6366F1"
              />
            )}
            {counts.hotPipeline > 0 && (
              <GlancePill
                count={counts.hotPipeline}
                label={t("briefing.hotDeals")}
                color="#F59E0B"
              />
            )}
          </View>
        </View>
      )}

      {/* ── What the email assistant did (questions first) ── */}
      <MorningListSection />

      {/* ── Briefing items by severity ── */}
      {briefing.length > 0 ? (
        (["urgent", "attention", "upcoming"] as const).map((severity) => {
          const items = groups[severity];
          if (!items || items.length === 0) return null;
          const meta = SEVERITY_META[severity];
          const Icon = meta.icon;

          return (
            <View
              key={severity}
              style={{
                marginHorizontal: Space.xl,
                marginBottom: Space.xl,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: Space.sm,
                  marginBottom: Space.md,
                }}
              >
                <View
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 12,
                    backgroundColor: meta.bg,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon size={12} color={meta.color} />
                </View>
                <Text
                  style={{
                    ...Type.label,
                    color: meta.color,
                  }}
                >
                  {t(meta.labelKey).toUpperCase()}
                </Text>
                <View
                  style={{
                    backgroundColor: meta.bg,
                    paddingHorizontal: Space.sm,
                    paddingVertical: 2,
                    borderRadius: Radius.sm,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "700",
                      color: meta.color,
                    }}
                  >
                    {items.length}
                  </Text>
                </View>
              </View>
              {items.map((item) => (
                <BriefingRow
                  key={item.id}
                  item={item}
                  onPress={() => handleBriefingPress(item)}
                />
              ))}
            </View>
          );
        })
      ) : (
        <View
          style={{
            marginHorizontal: Space.xl,
            alignItems: "center",
            paddingVertical: Space.xxl * 2,
          }}
        >
          {overdueTaskCount > 0 ? (
            <AlertTriangle size={48} color={c.warning} />
          ) : (
            <CheckCircle2 size={48} color={c.success} />
          )}
          <Text
            style={{
              ...Type.h3,
              color: c.text,
              marginTop: Space.lg,
            }}
          >
            {overdueTaskCount > 0 ? t("briefing.nothingNew") : t("briefing.allClear")}
          </Text>
          <Text
            style={{
              ...Type.body,
              color: c.textDim,
              textAlign: "center",
              marginTop: Space.sm,
              paddingHorizontal: Space.xxl,
            }}
          >
            {overdueTaskCount > 0
              ? t("briefing.checklistOverdue", { count: overdueTaskCount })
              : t("briefing.noUrgentItems")}
          </Text>
        </View>
      )}

      {/* ── Footer tip ── */}
      <View
        style={{
          marginHorizontal: Space.xl,
          marginTop: Space.lg,
          backgroundColor: c.primaryDim,
          borderRadius: Radius.md,
          padding: Space.md,
          borderWidth: 1,
          borderColor: c.primaryBorder,
        }}
      >
        <Text
          style={{
            ...Type.caption,
            color: c.primaryLight,
            textAlign: "center",
          }}
        >
          {t("briefing.footerTip")}
        </Text>
      </View>
    </ScrollView>
  );
}

// ── Small Components ──

function QuickStat({
  icon,
  label,
  value,
  c,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  c: ReturnType<typeof useColors>;
}) {
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: c.card,
        borderRadius: Radius.lg,
        borderWidth: 1,
        borderColor: c.cardBorder,
        padding: Space.md,
        alignItems: "center",
      }}
    >
      {icon}
      <Text
        style={{
          fontSize: 18,
          fontWeight: "800",
          color: c.text,
          marginTop: Space.xs,
        }}
        numberOfLines={1}
        adjustsFontSizeToFit
      >
        {value}
      </Text>
      <Text style={{ ...Type.micro, color: c.textDim }}>{label}</Text>
    </View>
  );
}

function GlancePill({
  count,
  label,
  color,
}: {
  count: number;
  label: string;
  color: string;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: Space.xs,
        backgroundColor: color + "15",
        paddingHorizontal: Space.md,
        paddingVertical: Space.xs + 1,
        borderRadius: Radius.pill,
        borderWidth: 1,
        borderColor: color + "25",
      }}
    >
      <Text style={{ fontSize: 13, fontWeight: "800", color }}>{count}</Text>
      <Text style={{ fontSize: 12, fontWeight: "600", color }}>{label}</Text>
    </View>
  );
}
