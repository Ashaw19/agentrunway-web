/**
 * Today's Briefing: the morning briefing (facts on record and people with a
 * reason to hear from him), the year's figures, and what the email assistant
 * did. The Next up card's number is this screen's (lib/daily-briefing.ts).
 */

import { useCallback, useState, useEffect, useRef } from "react";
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
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import { useDataStore } from "@/stores/data-store";
import { MorningListSection } from "@/components/MorningListSection";
import { briefingFor, type DailyBriefing } from "@/lib/daily-briefing";
import { useT } from "@/lib/useT";
import {
  useColors,
  Space,
  Radius,
  Type,
  fmtCompact,
  dayOfYear,
} from "@/lib/theme";
import {
  Sunrise,
  AlertTriangle,
  TrendingUp,
  Briefcase,
  Users,
  ClipboardList,
  ChevronDown,
} from "lucide-react-native";

const daysInYear = (y: number) => ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;

// ── Briefing card ────────────────────────────────────────────────────────────

function DailyBriefingCard({ c, data, loading }: { c: ReturnType<typeof useColors>; data: DailyBriefing | null; loading: boolean }) {
  const { t } = useT("profile");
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

  // Loading skeleton, until there is one to show
  if (loading && !data) {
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
            {t("briefing.cardLoading")}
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
          <ClipboardList size={16} color={c.primary} />
          <Text style={{ ...Type.label, color: c.primary, fontWeight: "700" }}>
            {t("briefing.cardTitle")}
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
            outputRange: [0, 2000],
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
                {t("briefing.cardToday")}
              </Text>
              {data.priorities.map((p, i) => (
                <Text key={i} style={{ ...Type.body, color: c.text }}>
                  {"\u2022"} {p}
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
                <Text style={{ ...Type.label, color: "#F59E0B" }}>{t("briefing.cardAlerts")}</Text>
              </View>
              {data.alerts.map((a, i) => (
                <Text key={i} style={{ ...Type.caption, color: c.text }}>
                  {a}
                </Text>
              ))}
            </View>
          )}
        </View>
      </Animated.View>
    </View>
  );
}

export default function BriefingScreen() {
  const c = useColors();
  const { t } = useT("profile");
  const {
    dailyBriefing,
    fetchAll,
    fetchDailyBriefing,
    fetchMorningList,
    runwayScore,
    ytdGci,
    ytdDealCount,
    settings,
  } = useDataStore();

  const [refreshing, setRefreshing] = useState(false);

  // Both are read fresh each time the briefing opens; the last copies show
  // meanwhile (and offline), but never another day's briefing.
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let open = true;
    void fetchMorningList();
    void fetchDailyBriefing().finally(() => {
      if (open) setLoading(false);
    });
    return () => { open = false; };
  }, [fetchMorningList, fetchDailyBriefing]);

  const score = runwayScore();
  const gci = ytdGci();
  const deals = ytdDealCount();
  const goalGci = settings?.goal_gci ?? 0;

  const onRefresh = async () => {
    setRefreshing(true);
    // fetchAll reads both briefings again too, in the background: wait for them here.
    await Promise.all([fetchAll(), fetchDailyBriefing(), fetchMorningList()]);
    setRefreshing(false);
  };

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

      {/* ── What's on record for today ── */}
      <DailyBriefingCard c={c} data={briefingFor(dailyBriefing, atlanticISODate())} loading={loading} />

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

      {/* ── What the email assistant did (questions first) ── */}
      <MorningListSection />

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
