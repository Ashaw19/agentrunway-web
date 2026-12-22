"use client";
/* eslint-disable react-hooks/exhaustive-deps */

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Users,
  Search,
  PieChart,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Plus,
  Upload,
  Square,
  CheckCheck,
  Activity,
  ListTodo,
  Gem,
  Shield,
  AlertTriangle,
  Briefcase,
  MapPin,
  Phone,
  Link2,
  DollarSign,
  UserPlus,
  Pencil,
  FileText,
  MoreHorizontal,
  Archive,
  RotateCcw,
  Plane,
  Rocket,
  Crown,
  Wind,
  GitBranch,
  Loader2,
  Save,
  X,
  CalendarDays,
  Sparkles,
  ChevronDown,
  Layers,
  Handshake,
  Hand,
  Star,
  PartyPopper,
  Clock,
  Mail,
  MessageSquare,
  Home,
  StickyNote,
  Trash2,
} from "lucide-react";
import { ShowingsSection } from "./showings-section";
import { ClientOffersSection } from "./offers/client-offers-section";
import { ClientLookbackPanel } from "./offers/client-lookback-panel";
import { fmtCurrency, fmtCompact } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { toNameSearch } from "@/lib/crm/client-identity";
import { clusterDuplicateClients, findPossibleDuplicatePairs, pairKey } from "@/lib/crm/duplicate-detection";
import { dismissGroup, groupDismissed, loadDismissedPairs, pairsOf } from "@/lib/crm/duplicate-dismissals";
import { deleteClients, fetchAllClients, type DeleteClientsResult } from "@/lib/crm/delete-clients";
import {
  achievementBadgeIds,
  buildAllGroups,
  buildClientGroup,
  CLIENTS_TABLE_DEFAULT_SORT,
  computeSourceStats,
  dominantSide,
  firstClassThreshold as computeFirstClassThreshold,
  isArchivedClient,
  repeatClientStats,
  rewardBudgetBasisGci,
  sortTableGroups,
  type AchievementBadgeId,
  type ClientGroup,
  type ClientTableSortCol as SortCol,
  type ClientTableSortDir as SortDir,
} from "@/lib/crm/client-groups";
import { CLIENT_PANEL_DRAFT_TYPES } from "@/lib/crm/outreach-draft-actions";
import { hasClosedDeal } from "@/lib/crm/contactable-records";
import { DuplicateReviewDialog } from "./duplicate-review-dialog";
import type {
  Client,
  ClientRecord,
  ContactActivity,
  ContactTask,
  ActivityType,
  TaskPriority,
  UserSettings,
  ClientRelationship,
  ClientRecordCoParty,
  ClientStatus,
  PhoneType,
  PreferredContact,
  ClientTimeframe,
  RelationshipType,
  FlightPlan,
  FlightPlanStep,
  ArchiveReason,
  PropertyShowing,
  CommunicationTone,
  LeadSource,
  PropertyUse,
  ListingAppointment,
  ListingStatus,
  BuyerFinancingType,
  ClientNote,
} from "@/lib/types/database";
import {
  LISTING_STATUS_LABELS,
  BUYER_FINANCING_LABELS,
} from "@/lib/types/database";
import {
  ACTIVITY_TYPE_LABELS,
  ACTIVITY_TYPE_ICONS,
  CLIENT_STATUS_LABELS,
  CLIENT_STATUS_COLORS,
  PHONE_TYPE_LABELS,
  PREFERRED_CONTACT_LABELS,
  CLIENT_TIMEFRAME_LABELS,
  RELATIONSHIP_TYPE_LABELS,
  COMMUNICATION_TONE_LABELS,
  COMMUNICATION_TONE_DESCRIPTIONS,
  PROPERTY_USE_LABELS,
} from "@/lib/types/database";
import {
  computeClientValuations,
  TIER_CONFIG,
  type ClientValuation,
  type ClientValuationResult,
} from "@/lib/engines/client-valuation-engine";
import { survivalResult } from "@/lib/engines/survival-engine";
import { createClient } from "@/lib/supabase/client";
import { describeSupabaseError } from "@/lib/supabase-errors";
import { CrmDashboardTab } from "./tabs/crm-dashboard-tab";
import { InsightsTab } from "./tabs/insights-tab";
import { FlightPlansTab } from "./tabs/flight-plans-tab";
import {
  TagPicker,
  getCountryLabels,
  FlightStatusStrip,
  relativeDate,
  fmtDate,
  fmtMonthYear,
  todayIso,
  nowIso,
} from "./shared";
import { PipelineTab } from "./tabs/pipeline-tab";
import { useVoiceDraft } from "@/lib/voice/voice-draft-context";
import type { VoiceDraft } from "@/lib/voice/types";
import Link from "next/link";
import { toast } from "sonner";
import { PersonGroupPicker } from "./components/person-group-picker";
import { markMemoryStaleClient } from "@/lib/ai/mark-memory-stale";
import { dealFieldFeedsMemory } from "@/lib/ai/client-memory-deals";
import { CompleteItemDialog } from "@/components/checklist/complete-item-dialog";
import { AddToChecklistButton } from "@/components/checklist/add-to-checklist-button";
import { validateClient, FIELD_LIMITS } from "@agent-runway/core/validation/input-guards";
import { goLiveDateFor } from "@agent-runway/core/lib/listing-go-live";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { formatBirthdate } from "@agent-runway/core/lib/contact-match";
import { parseMoneyLoose } from "@/lib/import/normalizers/normalize-money";
import { normalizeDateFormats } from "@/lib/import/normalizers/normalize-dates";
import { WorkflowSuggestionsPanel } from "@/components/workflow-suggestions-panel";
import { ClientConversationPanel } from "@/components/client-conversation-panel";
import { CockpitStrip, CockpitStat, ScoreDial, SEMANTIC, GOLD, magnitudePct, FlightLog, type FlightLogItem, CRM_SECTION_CARD, CRM_SECTION_HEADER, CRM_SECTION_ICON_CHIP } from "@/components/cockpit-ui";
import { activityDirection } from "@/lib/crm/activity-direction";
import { localDateTimeToInstant } from "@/lib/crm/local-datetime";
import { ClientMemoryPanel } from "./components/client-memory-panel";
import { ClientConsentSection } from "./components/client-consent-section";
import { flightPlanMessageStep } from "@/lib/crm/flight-plan-consent";
import { loadClientConsent } from "@agent-runway/core/lib/consent-writes";
import type { ConsentInputs } from "@agent-runway/core/lib/consent-ledger";
import { tierFromScore } from "@/lib/engines/engagement-engine";
import { Sparkline } from "@/components/sparkline";
import { HoverCard, HoverCardTrigger, HoverCardContent } from "@/components/ui/hover-card";
import { buildClientGciSpark } from "@/lib/charts/client-gci-spark";

// ── Props ─────────────────────────────────────────────────────────────────────

/** Client profile tabs (Andrew, 2026-10-09): the profile was ~20 sections in one scroll. */
type ProfileTab = "overview" | "activity" | "deals" | "lookback" | "crew";
const PROFILE_TABS: { id: ProfileTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "activity", label: "Activity" },
  { id: "deals",    label: "Deals" },
  { id: "lookback", label: "Look back" },
  { id: "crew",     label: "Flight Crew" },
];

interface Props {
  clients: Client[];
  records: ClientRecord[];
  activities: ContactActivity[];
  tasks: ContactTask[];
  settings: UserSettings | null;
  /**
   * Projected net income for tax, the dashboard's: `yearTaxEstimate(...).netForTax`
   * (core/engines/deal-tax-portion). The client tiers' After Tax factor is the
   * marginal rate at this figure.
   */
  netForTax: number;
  /** Expected each month: `ytdExpenseTotals(...).monthlyRecurring`, the dashboard's monthly expenses. */
  monthlyRecurring: number;
  relationships: ClientRelationship[];
  coParties: ClientRecordCoParty[];
  flightPlans: FlightPlan[];
  flightPlanSteps: FlightPlanStep[];
  showings: PropertyShowing[];
  listingAppointments: ListingAppointment[];
  /** User ID — required for all client-side Supabase operations */
  userId: string;
  /** Open this client's profile on load (/crm?client=<id>, e.g. from the Checklist). */
  openClientId?: string | null;
}

// ── Types ─────────────────────────────────────────────────────────────────────

type TabId = "clients" | "crm" | "insights" | "portfolio" | "flight_plans" | "pipeline";

// CSV import state
interface CsvRow {
  [col: string]: string;
}
type ImportStep = "upload" | "map" | "confirm" | "done";

// ── Date helpers ──────────────────────────────────────────────────────────────

// relativeDate, fmtDate, fmtMonthYear, todayIso and nowIso come from ./shared.

function monthsAgo(iso: string): number {
  const d = new Date(iso + "T12:00:00");
  const now = new Date();
  return (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
}

function _relativeTimeLabel(iso: string): string {
  const m = monthsAgo(iso);
  if (m <= 0) return "This month";
  if (m === 1) return "1 month ago";
  if (m < 12) return `${m} months ago`;
  const y = Math.floor(m / 12);
  return y === 1 ? "1 year ago" : `${y} years ago`;
}

function recencyAccent(iso: string | null): string {
  if (!iso) return "bg-border/60";
  const m = monthsAgo(iso);
  if (m < 6) return "bg-emerald-500"; // §9.1 healthy
  if (m < 18) return "bg-amber-500"; // §9.1 watch
  return "bg-red-500"; // §9.1 at-risk
}

// Restraint pass (2026-07-04 aesthetics review): the recency signal is
// already carried by the row's left edge bar (recencyAccent). Colouring the
// date text too double-encoded it and added a third colour channel per row.
function recencyTextClass(_iso: string | null): string {
  return "text-muted-foreground";
}


// ── Lead Source options ────────────────────────────────────────────────────────

type LeadSourceGroup = { label: string; options: LeadSource[] };

const LEAD_SOURCE_GROUPS: LeadSourceGroup[] = [
  {
    label: "Personal Network",
    options: ["SOI", "Referral — Past Client", "Referral — Agent", "Referral — General"],
  },
  {
    label: "Portals",
    options: ["Realtor.ca", "Zillow", "Zolo", "HouseSigma", "Point2 Homes"],
  },
  {
    label: "Brokerages",
    options: ["Royal LePage", "RE/MAX", "EXIT Realty", "Century 21", "REAL Broker", "eXp Realty", "Keller Williams", "Brokerage Website"],
  },
  {
    label: "Events & Outreach",
    options: ["Open House", "Door Knocking", "Direct Mail", "Sphere Event"],
  },
  {
    label: "Digital",
    options: ["Social Media", "Google Ads", "Facebook Ads", "YouTube", "TikTok", "Podcast / Media", "Cold Call"],
  },
  {
    label: "Other",
    options: ["Other"],
  },
];

// ── Achievement Badges ────────────────────────────────────────────────────────

type RewardGenerosity   = "thoughtful" | "generous" | "lavish";

interface AchievementBadge {
  id: AchievementBadgeId;
  label: string;
  /** One-liner shown under the badge name in the tooltip */
  earned: string;
  /** Category description (no dollar amounts — those are computed dynamically) */
  rewardCategory: string;
  /** Tailwind gradient + ring for the badge disc */
  ringCls: string;
  bgCls: string;
}

/** Generosity multiplier as a fraction of the relevant deal's GCI */
const GENEROSITY_PCT: Record<RewardGenerosity, number> = {
  thoughtful: 0.0075, // 0.75 % of GCI
  generous:   0.015,  // 1.5 %
  lavish:     0.025,  // 2.5 %
};

const GENEROSITY_LABELS: Record<RewardGenerosity, { label: string; sub: string }> = {
  thoughtful: { label: "Thoughtful",  sub: "~0.75% of deal GCI" },
  generous:   { label: "Generous",    sub: "~1.5% of deal GCI"  },
  lavish:     { label: "Lavish",      sub: "~2.5% of deal GCI"  },
};

/** Round budget to nearest $5, minimum $10 */
function calcRewardBudget(gci: number, generosity: RewardGenerosity): number {
  return Math.max(10, Math.round((gci * GENEROSITY_PCT[generosity]) / 5) * 5);
}

/** Returns a quick, budget-appropriate gift idea shown instantly in the tooltip
 *  (before any AI call is made). No dollar amounts — just a category + example. */
function quickGiftTip(budget: number): string {
  if (budget < 30)  return "Tim Hortons or local coffee shop gift card + handwritten note.";
  if (budget < 60)  return "Canadian Tire or Amazon gift card — a new homeowner's to-do list is endless.";
  if (budget < 100) return "Home Depot or Costco gift card — practical and universally appreciated.";
  if (budget < 180) return "Local restaurant or The Keg gift card for a nice dinner out.";
  return "A spa day, experience gift, or premium restaurant — something genuinely memorable.";
}

const ACHIEVEMENT_DEFS: Record<AchievementBadgeId, AchievementBadge> = {
  high_yield: {
    id: "high_yield",
    label: "High Yield",
    earned: "Closed a deal worth $10K+ in GCI",
    rewardCategory: "A polished gift that matches the quality of the deal — fine dining, premium wine, or a curated local experience.",
    ringCls: "ring-emerald-400",
    bgCls:   "bg-gradient-to-br from-emerald-500 to-teal-600",
  },
  frequent_flyer: {
    id: "frequent_flyer",
    label: "Frequent Flyer",
    earned: "Has flown with you 2 or more times",
    rewardCategory: "A personal touch — handwritten card, local coffee shop or restaurant gift card.",
    ringCls: "ring-sky-400",
    bgCls:   "bg-gradient-to-br from-sky-500 to-blue-600",
  },
  silver_wings: {
    id: "silver_wings",
    label: "Silver Wings",
    earned: "5+ transactions — a true repeat client",
    rewardCategory: "A curated gift box — artisan food, spa products, or a meaningful local experience.",
    ringCls: "ring-slate-400",
    bgCls:   "bg-gradient-to-br from-slate-400 to-slate-600",
  },
  tailwind_club: {
    id: "tailwind_club",
    label: "Tailwind Club",
    earned: "10+ transactions — a lifetime loyalist",
    rewardCategory: "A signature experience — tasting tour, event tickets, or a weekend getaway voucher.",
    ringCls: "ring-amber-400",
    bgCls:   "bg-gradient-to-br from-amber-400 to-orange-500",
  },
  first_class: {
    id: "first_class",
    label: "First Class",
    earned: "Top 5% of all clients by lifetime GCI",
    rewardCategory: "A luxury experience that shows this client truly made your career.",
    ringCls: "ring-violet-400",
    bgCls:   "bg-gradient-to-br from-violet-500 to-purple-700",
  },
};

// ── Badge icon component (aviation-themed disc + hover tooltip) ───────────────

function AchievementBadgeIcon({
  badge,
  rewardBudget,
  generosity,
  size = 24,
  showLabel = false,
}: {
  badge: AchievementBadge;
  rewardBudget?: number;
  generosity?: RewardGenerosity;
  size?: number;
  showLabel?: boolean;
}) {
  const iconSize = Math.round(size * 0.52);
  const IconComponent: React.ComponentType<{ size?: number; className?: string }> =
    badge.id === "high_yield"       ? Gem
    : badge.id === "frequent_flyer" ? Plane
    : badge.id === "silver_wings"   ? Wind
    : badge.id === "tailwind_club"  ? Rocket
    : Crown;

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex flex-col items-center cursor-default">
            {/* Disc */}
            <span
              className={cn(
                "rounded-full flex items-center justify-center ring-2 shadow-sm shrink-0",
                badge.bgCls,
                badge.ringCls,
              )}
              style={{ width: size, height: size }}
            >
              <IconComponent size={iconSize} className="text-white drop-shadow-sm" />
            </span>
            {showLabel && (
              <span className="text-[10px] font-medium text-muted-foreground mt-1 whitespace-nowrap leading-tight">
                {badge.label}
              </span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          sideOffset={8}
          className="w-60 p-3 rounded-xl border border-border/80 bg-popover shadow-xl text-left"
        >
          <div className="flex flex-col gap-1.5">
            <span className="flex items-center gap-1.5">
              <span
                className={cn("h-5 w-5 rounded-full flex items-center justify-center ring-1 shrink-0", badge.bgCls, badge.ringCls)}
              >
                <IconComponent size={10} className="text-white" />
              </span>
              <span className="text-xs font-bold text-foreground">{badge.label}</span>
            </span>
            <span className="text-[11px] text-muted-foreground leading-snug">{badge.earned}</span>
            <span className="text-[11px] leading-snug text-foreground/80 border-t border-border/40 pt-1.5 break-words">
              {rewardBudget !== undefined ? quickGiftTip(rewardBudget) : badge.rewardCategory}
            </span>
            {rewardBudget !== undefined && generosity && (
              <span className="text-[11px] font-semibold text-primary border-t border-border/40 pt-1.5 flex items-center gap-1 flex-wrap">
                <span>Suggested budget:</span>
                <span className="tabular-nums">~{fmtCurrency(rewardBudget)}</span>
                <span className="text-muted-foreground font-normal">· {GENEROSITY_LABELS[generosity].label}</span>
              </span>
            )}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function computeAchievements(group: ClientGroup, firstClassThreshold: number): AchievementBadge[] {
  return achievementBadgeIds(group, firstClassThreshold).map((id) => ACHIEVEMENT_DEFS[id]);
}

// ── Priority style ────────────────────────────────────────────────────────────

const PRIORITY_STYLES: Record<TaskPriority, string> = {
  high:   "bg-red-50 text-red-700 border-red-200",
  normal: "bg-blue-50 text-blue-700 border-blue-200",
  low:    "bg-gray-50 text-gray-600 border-gray-200",
};

// ── Helpers ───────────────────────────────────────────────────────────────────

const SIDE_STYLES: Record<string, { label: string; cls: string }> = {
  buyer:  { label: "Buyer",  cls: "bg-blue-50 text-blue-700 border-blue-200" },
  seller: { label: "Seller", cls: "bg-purple-50 text-purple-700 border-purple-200" },
  both:   { label: "Both",   cls: "bg-teal-50 text-teal-700 border-teal-200" },
};

// Lifecycle-stage header gradient. Must agree with the canonical
// CLIENT_STATUS_COLORS (boarding=sky, scheduled=slate, in_flight=violet,
// cruising=blue) — cruising was previously rose/pink, which disagreed with the
// status pill rendered inches away in the same panel.
const STATUS_HEADER_GRADIENT: Record<ClientStatus, string> = {
  boarding:  "from-sky-500 to-sky-600",
  scheduled: "from-slate-500 to-slate-600",
  in_flight: "from-violet-500 to-purple-600",
  cruising:  "from-blue-500 to-blue-600",
};

// Lifecycle-stage hex for the detail panel's left edge — the *-400 shade of
// each status's CLIENT_STATUS_COLORS dot, so the edge reads as the same
// lifecycle axis as the status pill in the same panel.
const STATUS_EDGE_HEX: Record<ClientStatus, string> = {
  boarding:  "#38BDF8", // sky-400
  scheduled: "#94A3B8", // slate-400
  in_flight: "#A78BFA", // violet-400
  cruising:  "#60A5FA", // blue-400
};

// One control class for every filter in the Clients control strip, so the row
// reads as a single instrument instead of mixed pills + selects.
const FILTER_CONTROL_CLS =
  "rounded-full px-3 py-1 text-xs font-semibold border border-slate-200 bg-white text-slate-600 hover:border-primary/40 transition-colors cursor-pointer outline-none";

// Activity glyph for the flight-log rail (lucide, replacing the emoji map). The
// node's COLOUR carries direction; this icon carries the activity TYPE.
function activityLucideIcon(type: ActivityType) {
  const cls = "h-3 w-3";
  switch (type) {
    case "call":    return <Phone className={cls} />;
    case "email":   return <Mail className={cls} />;
    case "text":    return <MessageSquare className={cls} />;
    case "showing": return <Home className={cls} />;
    case "meeting": return <Handshake className={cls} />;
    case "offer":   return <FileText className={cls} />;
    case "note":    return <StickyNote className={cls} />;
    default:        return <Activity className={cls} />;
  }
}

// dominantSide and sortTableGroups (the table's column sort) live in
// lib/crm/client-groups.ts (core): the phone's Clients list reads the same
// default order.

// ── Name Search Normalization ─────────────────────────────────────────────────

/**
 * Convert a display name to a canonical search key used for deduplication.
 *
 * Rules applied:
 *   1. Trim surrounding whitespace
 *   2. Lowercase
 *   3. NFD decompose → strip combining diacritics (é → e, ô → o, etc.)
 *   4. Normalize apostrophe variants (curly ' and ʼ) to straight '
 *
 * This ensures "Hébert", "Hebert", and "HÉBERT" all map to the same key.
 * Critical for the francophone Canadian market where accented surnames are common.
 *
 * Moved to lib/crm/client-identity.ts (2026-07) so the new duplicate-merge
 * tool uses byte-identical normalization -- imported below, not redefined.
 * NOTE (found during that move): despite this comment's original claim, the
 * regex here never actually folded the curly right-single-quote (U+2019) --
 * only the rarer U+02BC modifier-letter-apostrophe. Preserved exactly as-is
 * (not "fixed") because existing clients.name_search values in the DB were
 * computed with this exact behavior; widening it would need a backfill of
 * every existing row, which is a separate, deliberate change -- flagged as
 * a follow-up, not bundled into this PR.
 */

// ── CSV Parsing ───────────────────────────────────────────────────────────────

function normalizePhoneType(raw: string): PhoneType {
  const s = raw.toLowerCase().trim();
  if (s === "iphone" || s === "mobile" || s === "cell") return "mobile";
  if (s === "home") return "home";
  if (s === "work" || s === "office") return "work";
  return "mobile";
}

const CSV_ROW_CAP = 5_000;

/**
 * Sanitize a cell value to prevent CSV formula injection on EXPORT.
 * Cells starting with =, +, -, @, |, \t could execute as formulas
 * when exported data is opened in Excel/Google Sheets.
 *
 * WARNING: Do NOT use this on import — it corrupts legitimate data
 * (e.g. phone numbers starting with "+", names starting with "-").
 */
function _sanitizeCellValueForExport(val: string): string {
  if (!val) return val;
  const first = val.charAt(0);
  if (first === "=" || first === "+" || first === "-" || first === "@" || first === "|" || first === "\t") {
    return "'" + val;
  }
  // Also strip null bytes
  return val.replace(/\0/g, "");
}

/**
 * Clean a cell value on IMPORT — only strip null bytes.
 * Formula injection prevention is not needed here because we're
 * reading data into the database, not writing to a spreadsheet.
 */
function cleanImportValue(val: string): string {
  if (!val) return val;
  return val.replace(/\0/g, "");
}

/** Split comma-separated tags string into a clean array. */
function parseTags(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw.split(",").map((t) => t.trim()).filter(Boolean);
}

/**
 * Parse a price/budget string like "$450,000", "CAD 450,000", or
 * "ca$450 000" into a number. Uses the shared loose money parser so
 * brokerage CSV exports that prefix CAD / use NBSPs don't silently
 * parse to null and undercount the pre-transactional pipeline.
 */
function parsePrice(raw: string): number | null {
  const num = parseMoneyLoose(raw);
  // Reject NaN AND ±Infinity (bare isNaN lets Infinity through) and non-positive.
  return !Number.isFinite(num) || num <= 0 ? null : num;
}

/**
 * Parse a date string from a CRM export into ISO timestamp.
 *
 * Document-level slash-date disambiguation runs in normalizeDateFormats
 * BEFORE this is reached (see processImportText). For a "YYYY-MM-DD"
 * input we anchor at LOCAL noon rather than letting V8 resolve to UTC
 * midnight — otherwise toISOString() can shift the day by ±1 in the
 * agent's timezone, silently mangling created/last-activity dates.
 */
function parseImportDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.exec(trimmed);
  if (dateOnly) {
    const [y, m, d] = trimmed.split("-").map(Number);
    const parsed = new Date(y, m - 1, d, 12, 0, 0, 0);
    // Reject impossible calendar dates ("2024-13-45", "2024-00-00") instead of
    // letting the Date constructor roll them over into a wrong-but-valid date.
    if (
      parsed.getFullYear() !== y ||
      parsed.getMonth() !== m - 1 ||
      parsed.getDate() !== d
    ) {
      return null;
    }
    return parsed.toISOString();
  }
  const d = new Date(trimmed);
  if (isNaN(d.getTime())) return null;
  return d.toISOString();
}

/**
 * Normalize a North American phone number to (XXX) XXX-XXXX format.
 * Leaves non-NA numbers (fewer than 10 digits) untouched.
 */
function normalizePhone(raw: string): string {
  if (!raw) return raw;
  const digits = raw.replace(/\D/g, "");
  // 11 digits starting with 1 → strip country code
  const na = digits.length === 11 && digits[0] === "1" ? digits.slice(1) : digits;
  if (na.length === 10) {
    return `(${na.slice(0, 3)}) ${na.slice(3, 6)}-${na.slice(6)}`;
  }
  return raw; // leave non-NA numbers as-is
}

/**
 * Best-effort guess of which flight status an external CSV value should map
 * to. Used to pre-populate the smart-column value translation UI so the user
 * usually just has to confirm rather than build the mapping from scratch.
 *
 * Conservative on purpose: when in doubt, returns "skip" so the auto-promotion
 * logic from Phase 1 (closed-deal/active-pipeline matching) takes over.
 */
function guessStatusFromValue(
  raw: string
): "skip" | "boarding" | "scheduled" | "in_flight" | "cruising" {
  const v = raw.toLowerCase().trim();
  if (!v) return "skip";

  // Cruising — past clients, sphere, dormant, archived
  if (
    /\b(past|sphere|sphere of influence|soi|client(s)? - closed|closed (client|deal)|archived?|cold|inactive|dormant|nurture|long.?term|long.?time|farm|database|repeat)\b/.test(v) ||
    v === "cruising" || v === "client" || v === "clients"
  ) {
    return "cruising";
  }

  // In-flight — active deals, under contract, offer, pending close
  if (
    /\b(under contract|in.?contract|pending|offer|firm|conditional|escrow|closing|active (deal|listing)|hot)\b/.test(v) ||
    v === "in flight" || v === "in-flight" || v === "in_flight"
  ) {
    return "in_flight";
  }

  // Scheduled — future-intent, deferred, after holidays, etc.
  if (
    /\b(scheduled|future|later|defer|deferred|holding|queued|on hold|next year|after )/.test(v) ||
    v === "scheduled"
  ) {
    return "scheduled";
  }

  // Boarding — new leads, prospects, qualifying, fresh inquiry
  if (
    /\b(new|lead|leads|prospect|prospects|inquir|fresh|qualifying|warm|active)\b/.test(v) ||
    v === "boarding"
  ) {
    return "boarding";
  }

  // Unknown — let Phase 1 auto-promotion decide
  return "skip";
}

// Sniff the most likely delimiter by counting unquoted occurrences in the first
// non-empty line. fr-CA / fr-FR / de Excel exports use ";", Google Contacts
// .tsv uses "\t", everything else is ",".
function sniffDelimiter(input: string): "," | ";" | "\t" {
  let inQuotes = false;
  const counts: { ",": number; ";": number; "\t": number } = { ",": 0, ";": 0, "\t": 0 };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      if (inQuotes && input[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === "\r" || ch === "\n")) {
      if (counts[","] + counts[";"] + counts["\t"] > 0) break;
    } else if (!inQuotes && (ch === "," || ch === ";" || ch === "\t")) {
      counts[ch] += 1;
    }
  }
  if (counts[";"] > counts[","] && counts[";"] >= counts["\t"]) return ";";
  if (counts["\t"] > counts[","] && counts["\t"] > counts[";"]) return "\t";
  return ",";
}

// Dedupe duplicate header columns by suffixing (Email, Email_2, Email_3 ...).
// Without this, `row[h] = vals[idx]` silently overwrites the earlier column,
// losing data for users who export merged CSVs from multiple CRMs.
function dedupeHeaders(headers: string[]): { headers: string[]; renamed: string[] } {
  const seen = new Map<string, number>();
  const out: string[] = [];
  const renamed: string[] = [];
  for (const raw of headers) {
    const key = raw.trim();
    const count = seen.get(key) ?? 0;
    if (count === 0) {
      out.push(raw);
      seen.set(key, 1);
    } else {
      const next = `${raw}_${count + 1}`;
      out.push(next);
      seen.set(key, count + 1);
      renamed.push(`"${raw}" → "${next}"`);
    }
  }
  return { headers: out, renamed };
}

function parseCsv(text: string): {
  headers: string[];
  rows: CsvRow[];
  truncated: boolean;
  renamedHeaders: string[];
} {
  // Strip every UTF-8 BOM (Excel "combine sheets" exports embed one at every
  // sheet boundary — only stripping at index 0 leaves U+FEFF in subsequent
  // header cells, breaking auto-mapping).
  const clean = text.replace(/\uFEFF/g, "");
  const delimiter = sniffDelimiter(clean);

  // Parse properly handling quoted fields that contain embedded newlines.
  // We can't just split by \n because "John\nSmith" is a single field.
  function parseAllRows(input: string): string[][] {
    const rows: string[][] = [];
    let current = "";
    let inQuotes = false;
    let fieldHadQuotes = false;
    const fields: string[] = [];

    const finalizeField = () => {
      // Only trim unquoted fields \u2014 preserves intentional whitespace in
      // note/history columns from CRM exports like FUB.
      fields.push(fieldHadQuotes ? current : current.trim());
      current = "";
      fieldHadQuotes = false;
    };

    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (ch === '"') {
        fieldHadQuotes = true;
        if (inQuotes && input[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        finalizeField();
      } else if ((ch === "\r" || ch === "\n") && !inQuotes) {
        // End of row (skip \n after \r)
        if (ch === "\r" && input[i + 1] === "\n") i++;
        finalizeField();
        if (fields.some((f) => f.length > 0)) {
          rows.push([...fields]);
        }
        fields.length = 0;
      } else {
        current += ch;
      }
    }
    // Last row (no trailing newline)
    finalizeField();
    if (fields.some((f) => f.length > 0)) {
      rows.push([...fields]);
    }
    return rows;
  }

  const allRows = parseAllRows(clean);
  if (allRows.length < 2) return { headers: [], rows: [], truncated: false, renamedHeaders: [] };

  const { headers, renamed } = dedupeHeaders(allRows[0]);
  const dataRows = allRows.slice(1);
  const truncated = dataRows.length > CSV_ROW_CAP;
  const rows: CsvRow[] = [];
  for (let i = 0; i < Math.min(dataRows.length, CSV_ROW_CAP); i++) {
    const vals = dataRows[i];
    const row: CsvRow = {};
    headers.forEach((h, idx) => {
      row[h] = vals[idx] ?? "";
    });
    rows.push(row);
  }
  return { headers, rows, truncated, renamedHeaders: renamed };
}

// ─────────────────────────────────────────────────────────────────────────────
// MORTGAGE ESTIMATE SECTION
// Canadian semi-annual compounding, CMHC insurance tiers, 3-scenario comparison
// ─────────────────────────────────────────────────────────────────────────────

function computeMonthlyPayment(
  principal: number,
  annualPct: number,
  amortYears: number,
): number {
  if (amortYears <= 0) return 0;
  const semiAnnualRate = annualPct / 100 / 2;
  const effectiveMonthly = Math.pow(1 + semiAnnualRate, 1 / 6) - 1;
  const n = amortYears * 12;
  if (effectiveMonthly === 0) return principal / n;
  return (
    (principal * (effectiveMonthly * Math.pow(1 + effectiveMonthly, n))) /
    (Math.pow(1 + effectiveMonthly, n) - 1)
  );
}

function cmhcInsurancePremium(purchasePrice: number, downPct: number): number {
  if (downPct >= 0.2) return 0;
  if (purchasePrice > 1_500_000) return 0; // CMHC doesn't insure over $1.5M
  const loan = purchasePrice * (1 - downPct);
  const rate = downPct >= 0.15 ? 0.028 : downPct >= 0.10 ? 0.031 : 0.04;
  return loan * rate;
}

function MortgageEstimateSection({ price }: { price: number }) {
  const [annualRate, setAnnualRate] = useState(4.99);
  const [amort, setAmort] = useState(25);

  const scenarios = [
    { label: "5% down", downPct: 0.05 },
    { label: "10% down", downPct: 0.10 },
    { label: "20% down", downPct: 0.20 },
  ].map(({ label, downPct }) => {
    const downAmount = price * downPct;
    const insurance = cmhcInsurancePremium(price, downPct);
    const principal = price - downAmount + insurance;
    const monthly = computeMonthlyPayment(principal, annualRate, amort);
    return { label, downPct, downAmount, insurance, principal, monthly };
  });

  return (
    <div className="space-y-3">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
        <DollarSign className="h-3.5 w-3.5" />
        Mortgage Estimate
      </h3>

      {/* Rate + Amortization inputs */}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex items-center gap-1.5">
          <span className="text-[10px] text-muted-foreground">Rate</span>
          <Input
            type="number"
            step="0.01"
            min={0}
            max={20}
            value={annualRate}
            onChange={(e) => setAnnualRate(Number(e.target.value) || 0)}
            className="h-7 text-xs w-20 px-2"
          />
          <span className="text-[10px] text-muted-foreground">%</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[10px] text-muted-foreground">Amort</span>
          <Select value={String(amort)} onValueChange={(v) => setAmort(Number(v))}>
            <SelectTrigger className="h-7 text-xs w-20">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="20">20yr</SelectItem>
              <SelectItem value="25">25yr</SelectItem>
              <SelectItem value="30">30yr</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <span className="text-[10px] text-muted-foreground/60 ml-auto">semi-annual cpd</span>
      </div>

      {/* Scenario cards */}
      <div className="grid grid-cols-3 gap-2">
        {scenarios.map((s) => (
          <div
            key={s.label}
            className={cn(
              "rounded-xl border p-2.5 text-center",
              s.downPct >= 0.2
                ? "border-emerald-200 bg-emerald-50/60"
                : "border-border bg-muted/30",
            )}
          >
            <p className="text-[10px] font-semibold text-muted-foreground">{s.label}</p>
            <p className="text-sm font-bold tabular-nums text-foreground mt-0.5">
              {fmtCurrency(Math.round(s.monthly))}
              <span className="text-[9px] font-normal text-muted-foreground">/mo</span>
            </p>
            <p className="text-[10px] text-muted-foreground mt-0.5">
              {fmtCurrency(Math.round(s.downAmount))} down
            </p>
            {s.insurance > 0 && (
              <p className="text-[9px] text-amber-600 mt-0.5">
                +{fmtCurrency(Math.round(s.insurance))} CMHC
              </p>
            )}
          </div>
        ))}
      </div>

      <p className="text-[10px] text-muted-foreground/60">
        Estimate only · {annualRate}% rate · {amort}-yr amortization · Canadian semi-annual compounding
      </p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN COMPONENT
// ─────────────────────────────────────────────────────────────────────────────

export function ClientsContent({
  clients: initialClients,
  records,
  activities: initialActivities,
  tasks: initialTasks,
  settings,
  netForTax,
  monthlyRecurring,
  relationships: initialRelationships,
  coParties: initialCoParties,
  flightPlans: initialFlightPlans,
  flightPlanSteps: initialFlightPlanSteps,
  showings: initialShowings,
  listingAppointments: initialListingAppointments,
  userId,
  openClientId = null,
}: Props) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);

  // ── Local state ─────────────────────────────────────────────────────────────
  const [localRecords, setLocalRecords] = useState<ClientRecord[]>(records);
  const [localActivities, setLocalActivities] =
    useState<ContactActivity[]>(initialActivities);
  const [localTasks, setLocalTasks] = useState<ContactTask[]>(initialTasks);
  // Checklist item being ticked off (opens CompleteItemDialog).
  const [tickingTask, setTickingTask] = useState<ContactTask | null>(null);
  // Which tab of the client profile is showing.
  const [panelTab, setPanelTab] = useState<ProfileTab>("overview");
  const [clientNotes, setClientNotes] = useState<ClientNote[]>([]);
  const [newNoteText, setNewNoteText] = useState("");
  const [localClients, setLocalClients] = useState<Client[]>(initialClients);
  const [clientsLoading, setClientsLoading] = useState(initialClients.length === 0 && !!userId);

  // Client-side fetch: when server passes empty clients (to avoid large RSC payload),
  // fetch directly via Supabase client SDK
  useEffect(() => {
    if (initialClients.length > 0 || !userId) return;
    let cancelled = false;
    (async () => {
      // In pages: one request returns at most 1,000 rows (config.toml max_rows).
      const { data, error } = await fetchAllClients<Client>(supabase, userId);
      if (!cancelled) {
        if (data) setLocalClients(data);
        if (error) console.error("[CRM] Client-side fetch failed:", error);
        setClientsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [initialClients.length, userId]);
  const [localRelationships, setLocalRelationships] =
    useState<ClientRelationship[]>(initialRelationships);
  const [localCoParties] = useState<ClientRecordCoParty[]>(initialCoParties);
  const [localFlightPlans, setLocalFlightPlans] =
    useState<FlightPlan[]>(initialFlightPlans);
  const [localFlightPlanSteps, setLocalFlightPlanSteps] =
    useState<FlightPlanStep[]>(initialFlightPlanSteps);
  const [localShowings, setLocalShowings] =
    useState<PropertyShowing[]>(initialShowings);
  const [localListingAppointments, setLocalListingAppointments] =
    useState<ListingAppointment[]>(initialListingAppointments);

  // Listing appointment add form
  const [showAddApptForm, setShowAddApptForm] = useState(false);
  const [newApptForm, setNewApptForm] = useState({
    appointment_date:     "",
    property_address:     "",
    estimated_list_price: "",
    notes:                "",
  });

  const [search, setSearch] = useState("");
  const [filterSide, setFilterSide] = useState<"all" | "buyer" | "seller" | "both">("all");
  const [filterSource, setFilterSource] = useState<string>("all");
  const [filterStatus, setFilterStatus] = useState<"all" | ClientStatus>("all");
  const [activityFilter, setActivityFilter] = useState<"all" | "1y" | "3y" | "5y">("all");
  const [rewardGenerosity, setRewardGenerosity] = useState<RewardGenerosity>(() => {
    if (typeof window === "undefined") return "thoughtful";
    return (localStorage.getItem("crm_reward_generosity") as RewardGenerosity | null) ?? "thoughtful";
  });
  const [showArchived, setShowArchived] = useState(false);
  const [filterTag, setFilterTag] = useState<string>("all");
  const [sortCol, setSortCol] = useState<SortCol>(CLIENTS_TABLE_DEFAULT_SORT.col);
  const [sortDir, setSortDir] = useState<SortDir>(CLIENTS_TABLE_DEFAULT_SORT.dir);
  const [tab, setTab] = useState<TabId>("clients");
  const [clientsPage, setClientsPage] = useState(0);
  const CLIENTS_PAGE_SIZE = 200;

  // Detail panel state
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [detailPanelOpen, setDetailPanelOpen] = useState(false);

  // Add Client dialog
  const [addClientOpen, setAddClientOpen] = useState(false);
  const [newClientName, setNewClientName] = useState("");
  const [newClientFirstName, setNewClientFirstName] = useState("");
  const [newClientLastName, setNewClientLastName] = useState("");
  const [newClientEmail, setNewClientEmail] = useState("");
  const [newClientPhone, setNewClientPhone] = useState("");
  const [newClientSecondaryEmail, setNewClientSecondaryEmail] = useState("");
  const [newClientSecondaryPhone, setNewClientSecondaryPhone] = useState("");
  const [newClientStatus, setNewClientStatus] = useState<ClientStatus>("boarding");
  const [newClientSource, setNewClientSource] = useState("");
  const [newClientTags, setNewClientTags] = useState<string[]>([]);
  const [_newClientSide, setNewClientSide] = useState<"buyer" | "seller" | "both" | "">("");
  const [newClientBirthdate, setNewClientBirthdate] = useState("");
  const [newClientNotes, setNewClientNotes] = useState("");
  const [newClientBudget, setNewClientBudget] = useState("");
  const [newClientPreferredContact, setNewClientPreferredContact] = useState("");
  const [newClientTimeframe, setNewClientTimeframe] = useState("");
  // Address fields in Add Client dialog
  const [newClientStreet,   setNewClientStreet]   = useState("");
  const [newClientUnit,     setNewClientUnit]      = useState("");
  const [newClientCity,     setNewClientCity]      = useState("");
  const [newClientProvince, setNewClientProvince]  = useState("");
  const [newClientPostal,   setNewClientPostal]    = useState("");
  const [newClientCountry,  setNewClientCountry]   = useState("Canada");
  const [addClientSaving, setAddClientSaving] = useState(false);
  const addClientRef = useRef(false);
  const [nameError, setNameError] = useState(false);

  // Archive / Delete dialogs
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const [archiveReason, setArchiveReason] = useState<ArchiveReason>("deceased");
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  // What "Delete Forever…" will do (a dry run): delete, or archive instead
  // because the client has a deal, an unsubscribe or consent records.
  const [deletePreview, setDeletePreview] = useState<DeleteClientsResult | null>(null);

  // Bulk selection on the client list (bulk Delete)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkPreview, setBulkPreview] = useState<DeleteClientsResult | null>(null);
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkConfirmText, setBulkConfirmText] = useState("");

  // Voice-to-client state
  const [voiceDraft,  setVoiceDraft]  = useState<VoiceDraft | null>(null);
  const [voiceBanner, setVoiceBanner] = useState(false);
  const { consume } = useVoiceDraft();

  // Derive which form fields were pre-filled by AI from voice input
  const voiceFilledFields = useMemo(() => {
    if (!voiceBanner || !voiceDraft || voiceDraft.intent !== "new_client") return new Set<string>();
    const s = new Set<string>();
    const c = voiceDraft.client;
    if (c.fullName)     s.add("name");
    if (c.email)        s.add("email");
    if (c.phone)        s.add("phone");
    if (c.source)       s.add("source");
    if (c.tags?.length) s.add("tags");
    if (c.street1)      s.add("street");
    if (c.street2)      s.add("unit");
    if (c.city)         s.add("city");
    if (c.province)     s.add("province");
    if (c.postalCode)   s.add("postal");
    if (c.country)      s.add("country");
    return s;
  }, [voiceBanner, voiceDraft]);

  /** Returns amber tint classes if this field was AI-filled from voice */
  const voiceTint = (field: string) =>
    voiceFilledFields.has(field) ? "bg-amber-50/60 border-amber-200/80" : "";

  // Inline editing
  const [_editingField, setEditingField] = useState<string | null>(null);
  const [_editingValue, _setEditingValue] = useState("");

  // Relationship linking
  const [linkRelOpen, setLinkRelOpen] = useState(false);
  const [linkRelSearch, setLinkRelSearch] = useState("");
  const [linkRelType, setLinkRelType] = useState<RelationshipType>("spouse");

  // Add Spouse/Partner — creates a new client copying shared details
  const [addSpouseOpen, setAddSpouseOpen] = useState(false);
  const [spouseName, setSpouseName] = useState("");
  const [spouseSaving, setSpouseSaving] = useState(false);

  // Log activity form (in detail panel)
  const [showLogActivity, setShowLogActivity] = useState(false);
  const [logActivityClientId, setLogActivityClientId] = useState<string | null>(null);
  const [logType, setLogType] = useState<ActivityType>("call");
  const [logDescription, setLogDescription] = useState("");
  const [logDate, setLogDate] = useState(nowIso());
  const [logSaving, setLogSaving] = useState(false);

  // Add task form (in detail panel)
  const [showAddTask, setShowAddTask] = useState(false);
  const [addTaskClientId, setAddTaskClientId] = useState<string | null>(null);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDueDate, setTaskDueDate] = useState(todayIso());
  const [taskPriority, setTaskPriority] = useState<TaskPriority>("normal");
  const [taskNotes, setTaskNotes] = useState("");
  const [taskSaving, setTaskSaving] = useState(false);

  // CSV Import modal
  const [importOpen, setImportOpen] = useState(false);
  const [importStep, setImportStep] = useState<ImportStep>("upload");
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [csvRows, setCsvRows] = useState<CsvRow[]>([]);
  const [mapName, setMapName] = useState("");
  const [mapEmail, setMapEmail] = useState("__none__");
  const [mapPhone, setMapPhone] = useState("__none__");
  const [mapSource, setMapSource] = useState("__none__");
  const [mapCity, setMapCity] = useState("__none__");
  const [mapProvince, setMapProvince] = useState("__none__");
  const [mapStreet, setMapStreet] = useState("__none__");
  const [mapPostal, setMapPostal] = useState("__none__");
  const [mapCountry, setMapCountry] = useState("__none__");
  const [mapPhoneType, setMapPhoneType] = useState("__none__");
  const [mapSecondaryEmail, setMapSecondaryEmail] = useState("__none__");
  const [mapSecondaryPhone, setMapSecondaryPhone] = useState("__none__");
  const [mapSecondaryPhoneType, setMapSecondaryPhoneType] = useState("__none__");
  const [mapTags, setMapTags] = useState("__none__");
  const [mapBackground, setMapBackground] = useState("__none__");
  const [mapCreatedDate, setMapCreatedDate] = useState("__none__");
  const [mapLastActivity, setMapLastActivity] = useState("__none__");
  const [mapPrice, setMapPrice] = useState("__none__");
  const [importExtraFieldsWarning, setImportExtraFieldsWarning] = useState<string | null>(null);
  // Sticky banner for the row-cap truncation warning. Toast warning fades
  // in 5s; agents importing a 6K-row export can walk away from the toast
  // and never realise 1K contacts were dropped. The banner stays visible
  // through the entire mapping flow.
  const [importTruncationWarning, setImportTruncationWarning] = useState<string | null>(null);
  const [detectedCommHistory, setDetectedCommHistory] = useState<{
    noteHeaders: string[];   // e.g. ["Note 1", "Note 2", ...]
    callHeaders: string[];   // e.g. ["Call 1", "Call 2", ...]
    textHeaders: string[];   // e.g. ["Text 1", "Text 2", ...]
  } | null>(null);
  const [importCommHistory, setImportCommHistory] = useState(true); // default on
  const [importResult, setImportResult] = useState<{
    imported: number;
    skipped: number;
    enriched: number;
    notesImported: number;
    activitiesImported: number;
    errors: string[];
    matchedClosedDeal: number;   // imported and matched to a closed transaction → stayed Cruising
    matchedActiveDeal: number;   // imported and matched to an active pipeline deal → promoted to Boarding
    defaultCruising: number;     // imported with no match → Cruising
    // Data quality stats
    withEmail: number;
    withPhone: number;
    withBoth: number;
    withNeither: number;
  } | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [importProgress, setImportProgress] = useState<{ current: number; total: number; phase: string } | null>(null);
  const [importAsNewLeads, setImportAsNewLeads] = useState(false);

  // ── Phase 2: Smart status column ──────────────────────────────────────────
  // If the CSV has a column like "status", "tag", "category", etc., we
  // surface a value-translation UI so the user can map external values
  // (e.g. "Closed", "Active", "Past Client") to our four flight statuses.
  type SmartStatusValue = "skip" | "boarding" | "scheduled" | "in_flight" | "cruising";
  const [smartStatusColumn, setSmartStatusColumn] = useState<string>("__none__");
  const [smartStatusValues, setSmartStatusValues] = useState<string[]>([]);
  const [smartStatusMap, setSmartStatusMap] = useState<Record<string, SmartStatusValue>>({});
  const [smartColumnExpanded, setSmartColumnExpanded] = useState(false);

  // ── Phase 2: AI notes scan ────────────────────────────────────────────────
  const [notesColumn, setNotesColumn] = useState<string>("__none__");
  const [notesScanLoading, setNotesScanLoading] = useState(false);
  const [notesScanResult, setNotesScanResult] = useState<{
    activeRowIndices: number[];
    sampledNames: string[];
  } | null>(null);
  const [notesScanApply, setNotesScanApply] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const [profileDraft, setProfileDraft] = useState<{ first_name: string; last_name: string } | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);

  function handleSort(col: SortCol) {
    if (col === sortCol) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(col);
      setSortDir("asc");
    }
  }

  // ── Core data ───────────────────────────────────────────────────────────────
  const grouped = useMemo(
    () => buildAllGroups(localClients, localRecords, localCoParties),
    [localClients, localRecords, localCoParties],
  );
  const totalGCI = useMemo(
    () => grouped.reduce((s, g) => s + g.totalGCI, 0),
    [grouped],
  );
  // Repeat rate, Lifetime GCI and Total Deals all count the same deals:
  // everything except collapsed ones (see lib/crm/client-groups.ts).
  const { repeatCount, repeatRate } = repeatClientStats(grouped);
  const totalDeals = grouped.reduce((s, g) => s + g.dealCount, 0);

  const sourceStats = useMemo(() => computeSourceStats(localRecords), [localRecords]);
  const topSource = sourceStats[0] ?? null;

  // ── Client Valuation Engine ───────────────────────────────────────────────
  const valuationResult: ClientValuationResult | null = useMemo(() => {
    if (!settings || grouped.length === 0 || totalGCI <= 0) return null;

    // The dashboard's monthly burn: brokerage fee + the monthly expenses
    // (Recurring Expenses list included, net of ITCs for a registrant).
    const survival = survivalResult(
      settings.monthly_brokerage_fee,
      monthlyRecurring,
      0, // cash reserve not needed for burn rate
    );

    // Build metadata map for contact-based insights
    const metaMap = new Map<string, { lastContactAt: string | null }>();
    for (const c of localClients) {
      metaMap.set(c.id, { lastContactAt: c.last_contact_at });
    }

    return computeClientValuations(
      {
        clients: grouped.map((g) => ({
          clientId: g.clientId,
          name: g.name,
          totalGCI: g.totalGCI,
          dealCount: g.dealCount,
          avgDeal: g.avgDeal,
          lastDeal: g.lastDeal,
          years: g.years,
        })),
        totalGCI,
        monthlyBurn: survival.monthlyBurn,
        province: settings.province,
        // The marginal rate is looked up at the dashboard's net income for
        // tax, never at GCI. (It was user_settings.ytd_gci, which nothing
        // writes: 0 or a stale figure.)
        netIncome: netForTax,
        agentExperienceYears: null,
      },
      metaMap,
    );
  }, [grouped, totalGCI, settings, monthlyRecurring, netForTax, localClients]);

  // Quick lookup: clientId/name → valuation
  const _valuationMap = useMemo(() => {
    const map = new Map<string, ClientValuation>();
    if (valuationResult) {
      for (const v of valuationResult.valuations) {
        map.set(v.clientId ?? v.name, v);
      }
    }
    return map;
  }, [valuationResult]);

  const sources = useMemo(
    () =>
      [
        ...new Set(
          localRecords.map((r) => r.source).filter(Boolean) as string[],
        ),
      ].sort(),
    [localRecords],
  );

  // Every tag on a client, for the tag filter (e.g. an "iPhone import").
  const allTags = useMemo(
    () => [...new Set(localClients.flatMap((c) => c.tags ?? []))].sort((a, b) => a.localeCompare(b)),
    [localClients],
  );

  // Sets of archived client IDs for fast lookup
  const archivedClientIds = useMemo(
    () => new Set(localClients.filter(isArchivedClient).map((c) => c.id)),
    [localClients],
  );
  const archivedCount = archivedClientIds.size;

  // Duplicate-client clusters — active (non-archived) clients only; an
  // already-archived client (incl. one already merged away) shouldn't be
  // suggested as a merge candidate. See lib/crm/duplicate-detection.ts.
  // Near-matches (an email-only card and the same person's phone card,
  // nicknames) come from findPossibleDuplicatePairs; pairs the agent marked
  // "Not the same person" are remembered (00190) and left out of both.
  const [dismissedPairs, setDismissedPairs] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void loadDismissedPairs(supabase, userId).then((pairs) => {
      if (!cancelled) setDismissedPairs(pairs);
    });
    return () => { cancelled = true; };
  }, [supabase, userId]);
  const activeForDuplicates = useMemo(
    () =>
      localClients
        .filter((c) => !c.archived_at)
        .map((c) => ({
          id: c.id, name: c.name, email: c.email, phone: c.phone, created_at: c.created_at,
          first_name: c.first_name, last_name: c.last_name,
        })),
    [localClients],
  );
  const allDuplicateClusters = useMemo(() => clusterDuplicateClients(activeForDuplicates), [activeForDuplicates]);
  const duplicateClusters = useMemo(
    () => allDuplicateClusters.filter((c) => !groupDismissed(c.clientIds, dismissedPairs)),
    [allDuplicateClusters, dismissedPairs],
  );
  const possibleDuplicatePairs = useMemo(
    () => findPossibleDuplicatePairs(activeForDuplicates, allDuplicateClusters, dismissedPairs),
    [activeForDuplicates, allDuplicateClusters, dismissedPairs],
  );
  const duplicateReviewCount = duplicateClusters.length + possibleDuplicatePairs.length;
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);

  async function handleDismissDuplicates(clientIds: string[]): Promise<boolean> {
    if (!userId) return false;
    const saved = await dismissGroup(supabase, userId, clientIds);
    if (!saved) {
      toast.error("Couldn't save that. Try again.");
      return false;
    }
    setDismissedPairs((prev) => {
      const next = new Set(prev);
      for (const [a, b] of pairsOf(clientIds)) next.add(pairKey(a, b));
      return next;
    });
    return true;
  }

  async function handleMergeClients(primaryId: string, duplicateIds: string[]): Promise<string | null> {
    const { data, error } = await supabase.rpc("fn_merge_clients", {
      p_primary_id: primaryId,
      p_duplicate_ids: duplicateIds,
    });
    if (error) {
      console.error("[CRM merge] fn_merge_clients failed:", error.message, error.code);
      toast.error("Failed to merge clients — please try again.");
      return error.message;
    }
    // Refresh from the DB rather than patch local state by hand — a merge
    // touches enrichment fields on the primary and archives the duplicates,
    // and this keeps every downstream view (grouped list, KPIs) consistent
    // without re-deriving the merge's exact field-fill logic client-side.
    const { data: refreshed, error: refreshError } = await fetchAllClients<Client>(supabase, userId!);
    if (!refreshError && refreshed) {
      setLocalClients(refreshed);
    }
    const movedCount = (data as { records_moved?: number } | null)?.records_moved ?? 0;
    toast.success(
      duplicateIds.length === 1
        ? `Merged 1 client (${movedCount} linked record${movedCount === 1 ? "" : "s"} moved).`
        : `Merged ${duplicateIds.length} clients (${movedCount} linked record${movedCount === 1 ? "" : "s"} moved).`,
    );
    return null;
  }

  // Client lookup map — O(1) access by ID, used by filters and detail views
  const clientById = useMemo(
    () => new Map(localClients.map((c) => [c.id, c])),
    [localClients],
  );

  const filtered = useMemo(() => {
    const f = grouped.filter((g) => {
      // Archive visibility: hide archived clients unless in Hangar view (and vice versa)
      const isArchived = g.clientId ? archivedClientIds.has(g.clientId) : false;
      if (showArchived ? !isArchived : isArchived) return false;

      if (search.trim()) {
        const q = toNameSearch(search);
        if (
          !toNameSearch(g.name).includes(q) &&
          !g.deals.some((d) => d.address && toNameSearch(d.address).includes(q))
        )
          return false;
      }
      if (
        filterSide !== "all" &&
        !g.deals.some((d) => d.side === filterSide)
      )
        return false;
      if (
        filterSource !== "all" &&
        !g.deals.some((d) => d.source === filterSource)
      )
        return false;
      if (filterTag !== "all") {
        const client = g.clientId ? clientById.get(g.clientId) : null;
        if (!client?.tags?.includes(filterTag)) return false;
      }
      // Flight Status filter — match client status via O(1) map lookup
      if (filterStatus !== "all" && g.clientId) {
        const client = clientById.get(g.clientId);
        if (client && client.status !== filterStatus) return false;
      }
      // Activity window filter
      if (activityFilter !== "all") {
        if (!g.lastDeal) return false;
        const cutoffMs = {
          "1y": 365,
          "3y": 365 * 3,
          "5y": 365 * 5,
        }[activityFilter] * 24 * 60 * 60 * 1000;
        const lastMs = new Date(g.lastDeal + "T12:00:00").getTime();
        if (Date.now() - lastMs > cutoffMs) return false;
      }
      return true;
    });
    return sortTableGroups(f, sortCol, sortDir);
  }, [grouped, search, filterSide, filterSource, filterStatus, filterTag, activityFilter, sortCol, sortDir, clientById, showArchived, archivedClientIds]);

  // Reset to first page when filters change
  useEffect(() => { setClientsPage(0); }, [search, filterSide, filterSource, filterStatus, filterTag, activityFilter, sortCol, sortDir, showArchived]);

  // A selection belongs to the view it was made in: changing what's shown clears it.
  useEffect(() => { setSelectedIds(new Set()); }, [search, filterSide, filterSource, filterStatus, filterTag, activityFilter, showArchived]);

  // After clients are deleted or archived (single or bulk): drop deleted ones
  // and their checklist items and activities from the page, mark archived ones.
  const applyDeleteResult = useCallback((r: DeleteClientsResult) => {
    const gone = new Set(r.deleted);
    const archivedAt = new Date().toISOString();
    const kept = new Set(r.archived);
    setLocalClients((prev) =>
      prev
        .filter((c) => !gone.has(c.id))
        .map((c) => (kept.has(c.id) && !c.archived_at
          ? { ...c, archived_at: archivedAt, archive_reason: c.archive_reason ?? (c.email_opt_out_at || c.sms_opt_out_at ? "do_not_contact" : "other") }
          : c)),
    );
    setLocalTasks((prev) => prev.filter((t) => !t.client_id || !gone.has(t.client_id)));
    setLocalActivities((prev) => prev.filter((a) => !gone.has(a.client_id)));
  }, []);

  // Rows that can be selected: real clients in the current view (all pages).
  // Name-only rows (deals with no client) can't be deleted.
  const selectableIds = useMemo(
    () => filtered.flatMap((g) => (g.clientId ? [g.clientId] : [])),
    [filtered],
  );
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));
  const someSelected = selectedIds.size > 0 && !allSelected;
  const toggleSelected = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Bulk delete: dry run when the dialog opens, then the real thing on confirm.
  const BULK_TYPE_TO_CONFIRM = 10;
  const openBulkDelete = useCallback(async () => {
    setBulkPreview(null);
    setBulkConfirmText("");
    setBulkDeleteOpen(true);
    const { data, error } = await deleteClients(supabase, [...selectedIds], { dryRun: true });
    if (error) toast.error("Couldn't check the selected clients. Please try again.");
    setBulkPreview(data);
  }, [selectedIds]);
  const runBulkDelete = useCallback(async () => {
    setBulkLoading(true);
    const { data, error } = await deleteClients(supabase, [...selectedIds]);
    setBulkLoading(false);
    if (data) applyDeleteResult(data);
    if (error) {
      toast.error(data ? "Some clients couldn't be deleted. Please try again." : "Failed to delete clients.");
      return;
    }
    if (data) {
      const parts = [
        data.deleted.length ? `Deleted ${data.deleted.length} client${data.deleted.length === 1 ? "" : "s"}` : null,
        data.archived.length ? `moved ${data.archived.length} to the Hangar` : null,
      ].filter(Boolean);
      toast.success(parts.join(", ") + ".");
    }
    setSelectedIds(new Set());
    setBulkDeleteOpen(false);
  }, [selectedIds, applyDeleteResult]);

  // Paginate the filtered list
  const totalPages = Math.ceil(filtered.length / CLIENTS_PAGE_SIZE);
  const paginatedFiltered = filtered.slice(clientsPage * CLIENTS_PAGE_SIZE, (clientsPage + 1) * CLIENTS_PAGE_SIZE);

  // Max GCI across all clients (for proportional bar)
  const maxGCI = useMemo(
    () => grouped.reduce((m, g) => Math.max(m, g.totalGCI), 1),
    [grouped],
  );

  // Top-5% GCI threshold across ALL clients (for First Class badge)
  const firstClassThreshold = useMemo(() => computeFirstClassThreshold(grouped), [grouped]);

  const hasAnyData = localRecords.length > 0;

  // Open tasks sorted by due_date ASC
  const openTasks = useMemo(
    () => [...localTasks].sort((a, b) => a.due_date.localeCompare(b.due_date)),
    [localTasks],
  );

  // Count overdue tasks per client for list-view indicator
  const overdueByClient = useMemo(() => {
    const today = todayIso();
    const map = new Map<string, number>();
    for (const t of localTasks) {
      if (t.client_id && t.due_date < today) {
        map.set(t.client_id, (map.get(t.client_id) ?? 0) + 1);
      }
    }
    return map;
  }, [localTasks]);

  // Selected client detail
  const selectedClient = selectedClientId
    ? clientById.get(selectedClientId) ?? null
    : null;

  useEffect(() => {
    if (!selectedClient) { setProfileDraft(null); return; }
    setProfileDraft({
      first_name: selectedClient.first_name ?? "",
      last_name:  selectedClient.last_name  ?? "",
    });
  }, [selectedClient?.id]);

  // Fetch client notes log when a client is selected
  useEffect(() => {
    if (!selectedClientId) { setClientNotes([]); setNewNoteText(""); return; }
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("client_notes")
        .select("*")
        .eq("client_id", selectedClientId)
        .eq("user_id", userId!)
        .order("created_at", { ascending: false });
      if (!cancelled && data) setClientNotes(data as ClientNote[]);
    })();
    return () => { cancelled = true; };
  }, [selectedClientId]);

  const clientActivities = useMemo(
    () =>
      selectedClientId
        ? [...localActivities]
            .filter((a) => a.client_id === selectedClientId)
            .sort((a, b) => b.activity_date.localeCompare(a.activity_date))
        : [],
    [localActivities, selectedClientId],
  );

  const clientTasks = useMemo(
    () =>
      selectedClientId
        ? openTasks.filter((t) => t.client_id === selectedClientId)
        : [],
    [openTasks, selectedClientId],
  );

  // Relationships for the selected client
  const clientRelationships = useMemo(() => {
    if (!selectedClientId) return [];
    return localRelationships.filter(
      (r) => r.client_id_a === selectedClientId || r.client_id_b === selectedClientId,
    );
  }, [localRelationships, selectedClientId]);

  // Deal history for the selected client
  const clientDeals = useMemo(() => {
    if (!selectedClientId) return [];
    return localRecords.filter((r) => r.client_id === selectedClientId);
  }, [localRecords, selectedClientId]);

  // Household deals: deals the selected client was named on as a co-party
  // (not the deal-holder). Read-only context — never folded into totalGCI.
  const householdDeals = useMemo(() => {
    if (!selectedClientId) return [];
    const recordIds = new Set(
      localCoParties.filter((cp) => cp.co_client_id === selectedClientId).map((cp) => cp.client_record_id),
    );
    return localRecords.filter((r) => recordIds.has(r.id));
  }, [localCoParties, localRecords, selectedClientId]);

  // Totals, badges + reward budget for the selected client's detail panel.
  // Same buildClientGroup as the table row, so collapsed deals are left out of
  // the panel's Lifetime GCI / Deals / badges exactly as they are in the row.
  const selectedClientGroup = useMemo(
    () => (selectedClientId ? buildClientGroup(selectedClientId, "", clientDeals, false) : null),
    [selectedClientId, clientDeals],
  );

  const selectedClientBadges = useMemo(() => {
    if (!selectedClientGroup || !clientDeals.length) return [];
    return computeAchievements(selectedClientGroup, firstClassThreshold);
  }, [selectedClientGroup, clientDeals, firstClassThreshold]);

  const selectedClientRewardBudget = useMemo(() => {
    const gci = rewardBudgetBasisGci(clientDeals);
    return gci !== null && gci > 0 ? calcRewardBudget(gci, rewardGenerosity) : undefined;
  }, [clientDeals, rewardGenerosity]);


  // Showings for the selected client
  const selectedClientShowings = useMemo(
    () => selectedClientId ? localShowings.filter((s) => s.client_id === selectedClientId) : [],
    [localShowings, selectedClientId],
  );

  // Listing appointments for the selected client
  const selectedClientListingAppointments = useMemo(
    () => selectedClientId ? localListingAppointments.filter((a) => a.client_id === selectedClientId) : [],
    [localListingAppointments, selectedClientId],
  );

  // Pipeline deals linked to the selected client (fetched on demand)
  const [linkedPipelineDeals, setLinkedPipelineDeals] = useState<
    { id: string; address: string; side: string; stage: string; estimated_price: number; estimated_commission_pct: number }[]
  >([]);
  useEffect(() => {
    if (!selectedClientId || !userId) { setLinkedPipelineDeals([]); return; }
    supabase
      .from("pipeline_deals")
      .select("id, address, side, stage, estimated_price, estimated_commission_pct")
      .eq("user_id", userId)
      .eq("client_id", selectedClientId)
      .not("stage", "in", "(closed,lost)")
      .order("created_at", { ascending: false })
      .limit(20)
      .then(({ data }) => setLinkedPipelineDeals(data ?? []));
  }, [selectedClientId, userId]);

  // Clients for relationship linking search
  const linkCandidates = useMemo(() => {
    if (!selectedClientId || !linkRelSearch) return [];
    const q = linkRelSearch.toLowerCase();
    return localClients
      .filter((c) => c.id !== selectedClientId && c.name.toLowerCase().includes(q))
      .slice(0, 6);
  }, [localClients, selectedClientId, linkRelSearch]);

  // ── Mutations ───────────────────────────────────────────────────────────────

  const logActivity = useCallback(
    async (
      clientId: string,
      type: ActivityType,
      description: string,
      activityDate: string,
    ) => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;

      // The form's value is the agent's wall clock with no offset. Sent as
      // is, the database reads it as UTC and files the activity 3-4 hours
      // early (lib/crm/local-datetime.ts).
      const activityInstant = localDateTimeToInstant(activityDate);

      const { data, error } = await supabase
        .from("contact_activities")
        .insert({
          user_id: user.id,
          client_id: clientId,
          type,
          description,
          activity_date: activityInstant,
        })
        .select()
        .single();

      if (!error && data) {
        setLocalActivities((prev) => [data as ContactActivity, ...prev]);
        // Keep last_contact_at in sync so the CRM card reflects the new activity
        // immediately. A note is not contact (00171): the DB leaves the date
        // alone, so the local copy must too.
        if (type !== "note") {
          setLocalClients((prev) =>
            prev.map((c) =>
              c.id === clientId
                ? { ...c, last_contact_at: activityInstant }
                : c
            )
          );
        }
        markMemoryStaleClient(clientId);
        // Logging contact never changes the client's stage (00189).
      } else if (error) {
        // Log the cause: from 2026-04-12 to 2026-10-06 every insert failed on a
        // trigger bug (00112 → fixed in 00166) and this toast was the only trace.
        console.error("[crm] contact_activities insert failed:", error.code ?? "", error.message);
        toast.error("Failed to log activity");
      }
    },
    [],
  );

  const addTask = useCallback(
    async (
      clientId: string | null,
      title: string,
      dueDate: string,
      priority: TaskPriority,
      notes: string,
    ) => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;

      const { data, error } = await supabase
        .from("contact_tasks")
        .insert({
          user_id: user.id,
          client_id: clientId || null,
          title,
          due_date: dueDate,
          priority,
          notes: notes || null,
        })
        .select()
        .single();

      if (!error && data) {
        setLocalTasks((prev) => [data as ContactTask, ...prev]);
        if (clientId) markMemoryStaleClient(clientId);
      } else if (error) {
        toast.error("Failed to add task");
      }
    },
    [],
  );

  const completeTask = useCallback(async (taskId: string) => {
    let removedTask: ContactTask | undefined;
    setLocalTasks((prev) => {
      removedTask = prev.find((t) => t.id === taskId);
      return prev.filter((t) => t.id !== taskId);
    });
    const { error } = await supabase
      .from("contact_tasks")
      .update({ completed_at: new Date().toISOString(), completed_via: "done" })
      .eq("id", taskId)
      .eq("user_id", userId!);
    if (error) {
      if (removedTask) {
        setLocalTasks((prev) =>
          [...prev, removedTask!].sort((a, b) => a.due_date.localeCompare(b.due_date)),
        );
      }
      toast.error("Failed to complete task");
    } else if (removedTask?.client_id) {
      markMemoryStaleClient(removedTask.client_id);
    }
  }, []);

  // Ticking a client's item asks how it went (CompleteItemDialog); a general
  // item is just marked done.
  const tickTask = useCallback(async (taskId: string) => {
    const task = localTasks.find((t) => t.id === taskId);
    if (task?.client_id) setTickingTask(task);
    else await completeTask(taskId);
  }, [localTasks, completeTask]);

  // A checklist outcome logged an activity: show it, and keep last contact
  // in step with the DB trigger (a note is not contact, 00171).
  const applyChecklistOutcome = useCallback((
    taskId: string,
    change: Partial<ContactTask>,
    extra?: { activity?: ContactActivity },
  ) => {
    if (change.completed_at) setLocalTasks((prev) => prev.filter((t) => t.id !== taskId));
    else setLocalTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, ...change } : t)));
    const a = extra?.activity;
    if (!a) return;
    setLocalActivities((prev) => [a, ...prev]);
    setLocalClients((prev) => prev.map((c) => {
      if (c.id !== a.client_id) return c;
      return {
        ...c,
        ...(a.type !== "note" ? { last_contact_at: a.activity_date } : {}),
      };
    }));
  }, []);

  // Deep link (/crm?client=<id>): open that client's profile once it's loaded.
  const openedFromLink = useRef(false);
  useEffect(() => {
    if (!openClientId || openedFromLink.current) return;
    if (!localClients.some((c) => c.id === openClientId)) return;
    openedFromLink.current = true;
    openDetailPanel(openClientId, "activity");
  }, [openClientId, localClients]);

  // Tracks which (clientId, planId) pairs have already fired this session to
  // prevent duplicate tasks/emails when a status is toggled back and forth.
  const firedFlightPlans = useRef(new Set<string>());

  // Allowlisted fields for dynamic client updates (prevents mass assignment of user_id, created_at, etc.)
  const ALLOWED_CLIENT_FIELDS = new Set([
    // Identity
    "name", "name_search", "first_name", "last_name",
    // Contact
    "email", "secondary_email", "phone", "phone_type",
    "secondary_phone", "secondary_phone_type",
    "preferred_contact", "communication_tone",
    // Status & meta
    "status", "tags", "lead_source", "notes",
    "birthdate", "archived_at", "archive_reason",
    // Address
    "street_address", "unit_number", "city", "province_region",
    "postal_code", "country",
    // Property & deal
    "property_interest_type", "property_interest", "timeframe",
    // Buyer profile
    "buyer_pre_approved", "buyer_financing_type", "buyer_pre_approval_amount",
    "buyer_target_close_date", "buyer_target_area",
    // Scheduling
    "scheduled_for", "scheduled_phrase",
  ]);

  // Update a single field on a client record
  const updateClientField = useCallback(
    async (clientId: string, field: string, value: unknown) => {
      if (!ALLOWED_CLIENT_FIELDS.has(field)) {
        toast.error("Invalid field update");
        return;
      }
      const prevClient = localClients.find((c) => c.id === clientId);
      const prevValue = prevClient ? (prevClient as unknown as Record<string, unknown>)[field] : undefined;
      // Cap known text fields to their DB column limits. The add + import write
      // paths slice on write (#170); this inline-edit path was the missing
      // sibling — an over-length inline edit otherwise errors at the DB.
      const FIELD_CAPS: Record<string, number> = {
        name: FIELD_LIMITS.clientName,
        notes: FIELD_LIMITS.notes,
        email: FIELD_LIMITS.email,
        phone: FIELD_LIMITS.phone,
        street_address: FIELD_LIMITS.address,
      };
      const writeValue =
        typeof value === "string" && FIELD_CAPS[field] != null
          ? value.slice(0, FIELD_CAPS[field])
          : value;
      // Renaming a client must recompute name_search, else dedup (add + import
      // upsert key on name_search) silently misses the corrected name and
      // creates a duplicate. Keep the derived column in sync with name.
      const renameSearch =
        field === "name" && typeof writeValue === "string" ? toNameSearch(writeValue) : null;
      setLocalClients((prev) =>
        prev.map((c) =>
          c.id === clientId
            ? { ...c, [field]: writeValue, ...(renameSearch !== null ? { name_search: renameSearch } : {}) }
            : c,
        ),
      );
      const updatePayload: Record<string, unknown> = { [field]: writeValue, updated_at: new Date().toISOString() };
      if (renameSearch !== null) updatePayload.name_search = renameSearch;
      const { error } = await supabase.from("clients").update(updatePayload).eq("id", clientId).eq("user_id", userId!);
      if (error) {
        console.error("[CRM] updateClientField failed:", field, writeValue, error.message, error.code);
        setLocalClients((prev) =>
          prev.map((c) => (c.id === clientId ? { ...c, [field]: prevValue } : c)),
        );
        toast.error("Failed to save changes");
        return;
      }
      markMemoryStaleClient(clientId);

      // Flight Plan execution: fire matching plans on status change
      if (field === "status" && typeof value === "string") {
        const client = localClients.find((c) => c.id === clientId);
        const clientTags: string[] = client?.tags ?? [];
        const matchingPlans = localFlightPlans.filter((fp) => {
          if (!fp.is_active || fp.trigger_status !== value) return false;
          if (fp.trigger_tag && !clientTags.map((t) => t.toLowerCase()).includes(fp.trigger_tag.toLowerCase())) return false;
          return true;
        });
        // CASL (consentStatus): an email or text step becomes a message only
        // when the client's consent covers that channel on the step's day;
        // otherwise a Checklist call (lib/crm/flight-plan-consent.ts).
        // Loaded once, and only when a plan has a message step.
        let stepConsent: ConsentInputs | null | undefined;
        const consentForSteps = async (): Promise<ConsentInputs | null> => {
          if (stepConsent !== undefined) return stepConsent;
          try {
            stepConsent = userId ? (await loadClientConsent(supabase, userId, clientId))?.inputs ?? null : null;
          } catch {
            stepConsent = null;
          }
          return stepConsent;
        };
        for (const plan of matchingPlans) {
          // Skip if this plan already fired for this client in the current session.
          // Prevents duplicate tasks/emails when an agent toggles status back and forth.
          const fireKey = `${clientId}:${plan.id}`;
          if (firedFlightPlans.current.has(fireKey)) continue;
          firedFlightPlans.current.add(fireKey);

          const planSteps = localFlightPlanSteps.filter(
            (s) => s.flight_plan_id === plan.id,
          );
          for (const step of planSteps) {
            if (!step.template) continue;
            const clientName = client?.name ?? "Client";
            const resolvedTemplate = step.template
              .replace(/\{name\}/gi, clientName)
              .replace(/\[name\]/gi, clientName)
              .replace(/\[Name\]/g, clientName);
            const dueDate = new Date();
            dueDate.setDate(dueDate.getDate() + step.delay_days);
            const dueDateStr = `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, "0")}-${String(dueDate.getDate()).padStart(2, "0")}`;

            if (step.action_type === "task") {
              await addTask(
                clientId,
                resolvedTemplate,
                dueDateStr,
                "normal",
                `Auto-created by Flight Plan: ${plan.name}`,
              );
            } else if (step.action_type === "email" || step.action_type === "text") {
              const gate = flightPlanMessageStep({
                action: step.action_type,
                inputs: await consentForSteps(),
                clientName,
                planName: plan.name,
                dueDate: dueDateStr,
              });
              if (gate.kind === "call_task") {
                await addTask(clientId, gate.title, dueDateStr, "normal", gate.notes);
                continue;
              }
            }

            if (step.action_type === "email") {
              // Queue email into outreach_queue as a draft for Flight Control review
              const { data: { user: u } } = await supabase.auth.getUser();
              if (u) {
                await supabase.from("outreach_queue").insert({
                  user_id: u.id,
                  client_id: clientId,
                  opportunity_type: "flight_plan",
                  trigger_date: dueDateStr,
                  status: "draft",
                  ai_subject: `Flight Plan: ${plan.name}`,
                  ai_body: resolvedTemplate,
                  context: { flight_plan: plan.name, step_order: step.step_order },
                });
              }
            } else if (step.action_type === "text") {
              // SMS not integrated — create a task reminder to send the text manually
              await addTask(
                clientId,
                `📱 Send text to ${clientName}: "${resolvedTemplate.slice(0, 80)}${resolvedTemplate.length > 80 ? "…" : ""}"`,
                dueDateStr,
                "normal",
                `Auto-created by Flight Plan: ${plan.name} (text step)`,
              );
            }
          }
        }
      }
    },
    [localFlightPlans, localFlightPlanSteps, localClients, addTask, userId],
  );

  // ── Listing Appointment CRUD ─────────────────────────────────────────────────

  const addListingAppointment = useCallback(async () => {
    if (!selectedClient || !newApptForm.appointment_date) return;
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    const { data, error } = await supabase
      .from("listing_appointments")
      .insert({
        user_id:              user.id,
        client_id:            selectedClient.id,
        appointment_date:     newApptForm.appointment_date,
        property_address:     newApptForm.property_address || null,
        // parsePrice (not raw Number()) so "$500,000" / garbage → null, never NaN.
        // A NaN list price poisons the canonical pipeline-forecast aggregate.
        estimated_list_price: newApptForm.estimated_list_price ? parsePrice(newApptForm.estimated_list_price) : null,
        notes:                newApptForm.notes || null,
        status:               "scheduled",
      })
      .select()
      .single();
    if (error) { toast.error("Failed to add appointment"); return; }
    setLocalListingAppointments((prev) => [...prev, data as ListingAppointment]);
    setShowAddApptForm(false);
    setNewApptForm({ appointment_date: "", property_address: "", estimated_list_price: "", notes: "" });
  }, [selectedClient, newApptForm]);

  const ALLOWED_APPT_FIELDS = new Set([
    "property_address", "appointment_date", "estimated_list_price", "actual_list_price",
    "estimated_commission_pct", "status", "notes", "outcome_notes", "go_live_date",
  ]);

  const updateApptField = useCallback(async (id: string, field: string, value: unknown) => {
    if (!ALLOWED_APPT_FIELDS.has(field)) { toast.error("Invalid field"); return; }
    // Sanitize price fields: a NaN/Infinity list price poisons the canonical
    // pipeline-forecast aggregate. Parse via parsePrice (handles "$"/commas),
    // reject non-finite/≤0, allow blank to clear.
    let safeValue = value;
    if (field === "estimated_list_price" || field === "actual_list_price") {
      if (value === "" || value == null) {
        safeValue = null;
      } else {
        const parsed = parsePrice(String(value));
        if (parsed == null) { toast.error("Enter a valid price"); return; }
        safeValue = parsed;
      }
    }
    const prev = localListingAppointments.find((a) => a.id === id);
    // Marked active: the day it went live is saved with it.
    const patch: Record<string, unknown> = field === "status" && safeValue === "active"
      ? { status: safeValue, go_live_date: goLiveDateFor("active", prev?.go_live_date, localISODate()) }
      : { [field]: safeValue };
    setLocalListingAppointments((p) =>
      p.map((a) => (a.id === id ? { ...a, ...patch } : a)),
    );
    const { error } = await supabase.from("listing_appointments").update(patch).eq("id", id).eq("user_id", userId);
    if (error) {
      toast.error("Failed to update appointment");
      if (prev) setLocalListingAppointments((p) => p.map((a) => (a.id === id ? prev : a)));
    }
  }, [userId, localListingAppointments]);

  const deleteListingAppointment = useCallback(async (id: string) => {
    const removed = localListingAppointments.find((a) => a.id === id);
    setLocalListingAppointments((prev) => prev.filter((a) => a.id !== id));
    const { error } = await supabase.from("listing_appointments").delete().eq("id", id).eq("user_id", userId);
    if (error) {
      toast.error("Failed to delete appointment");
      if (removed) setLocalListingAppointments((prev) => [...prev, removed]);
    }
  }, [userId, localListingAppointments]);

  // Allowlisted fields for client_record updates
  const ALLOWED_RECORD_FIELDS = new Set([
    "address", "sale_price", "commission_pct", "gci", "side", "status",
    "date", "source", "year", "notes", "property_type", "property_use",
    "team_split_pct", "gci_override",
    "condition_status", "condition_date", "listing_url",
    "bedrooms", "bathrooms", "square_feet", "lot_acres", "garage", "waterfront",
  ]);

  // Update a single field on a client_record (deal row) — optimistic local + DB write
  const updateClientRecordField = useCallback(
    async (recordId: string, field: string, value: unknown) => {
      if (!ALLOWED_RECORD_FIELDS.has(field)) {
        toast.error("Invalid field update");
        return;
      }
      // Optimistic update
      const prevRecord = localRecords.find((r) => r.id === recordId);
      const prevValue = prevRecord ? (prevRecord as unknown as Record<string, unknown>)[field] : undefined;
      setLocalRecords((prev) =>
        prev.map((r) => (r.id === recordId ? { ...r, [field]: value } : r)),
      );
      // Stamp edited_at so a future re-import won't overwrite this manual edit.
      const { error } = await supabase
        .from("client_records")
        .update({ [field]: value, edited_at: new Date().toISOString() })
        .eq("id", recordId)
        .eq("user_id", userId);
      if (error) {
        // Rollback
        setLocalRecords((prev) =>
          prev.map((r) => (r.id === recordId ? { ...r, [field]: prevValue } : r)),
        );
        toast.error("Failed to save changes");
      } else if (prevRecord?.client_id && dealFieldFeedsMemory(field)) {
        // The memory profile reads this field: a deal marked Collapsed is no
        // longer one of the client's closed deals. Outdate the stored profile.
        markMemoryStaleClient(prevRecord.client_id);
      }
    },
    [localRecords, userId],
  );

  // Archive a client (move to Hangar) — atomic single update
  const handleArchiveClient = useCallback(async (clientId: string, reason: ArchiveReason) => {
    const archivedAt = new Date().toISOString();
    const { error } = await supabase
      .from("clients")
      .update({ archived_at: archivedAt, archive_reason: reason })
      .eq("id", clientId)
      .eq("user_id", userId!);
    if (error) {
      toast.error("Failed to archive client");
      return;
    }
    setLocalClients((prev) =>
      prev.map((c) => c.id === clientId ? { ...c, archived_at: archivedAt, archive_reason: reason } : c),
    );
    setArchiveDialogOpen(false);
    setDetailPanelOpen(false);
  }, []);

  // Restore a client from the Hangar — atomic single update
  const handleRestoreClient = useCallback(async (clientId: string) => {
    const { error } = await supabase
      .from("clients")
      .update({ archived_at: null, archive_reason: null })
      .eq("id", clientId)
      .eq("user_id", userId!);
    if (error) {
      toast.error("Failed to restore client");
      return;
    }
    setLocalClients((prev) =>
      prev.map((c) => c.id === clientId ? { ...c, archived_at: null, archive_reason: null } : c),
    );
    setDetailPanelOpen(false);
  }, []);

  // Permanently delete a client (or archive, when deleting would erase a
  // deal link or an unsubscribe): fn_delete_clients, as bulk Delete does.
  const handleDeleteClient = useCallback(async (clientId: string) => {
    setDeleteLoading(true);
    const { data, error } = await deleteClients(supabase, [clientId]);
    setDeleteLoading(false);
    if (error || !data) {
      toast.error("Failed to delete client");
      return;
    }
    applyDeleteResult(data);
    if (data.archived.length) toast.success("Moved to the Hangar instead: this client has a deal or unsubscribed.");
    setDeleteDialogOpen(false);
    setDetailPanelOpen(false);
  }, [applyDeleteResult]);

  // Dry run when the single-delete dialog opens, so it says what will happen.
  useEffect(() => {
    if (!deleteDialogOpen || !selectedClientId) { setDeletePreview(null); return; }
    let cancelled = false;
    void deleteClients(supabase, [selectedClientId], { dryRun: true }).then(({ data }) => {
      if (!cancelled) setDeletePreview(data);
    });
    return () => { cancelled = true; };
  }, [deleteDialogOpen, selectedClientId]);

  // Add a new client manually
  const handleAddClient = useCallback(async () => {
    if (addClientRef.current) return;
    // Build full name from first + last (or use newClientName fallback for voice pre-fill)
    const fullName = (newClientFirstName.trim() && newClientLastName.trim())
      ? `${newClientFirstName.trim()} ${newClientLastName.trim()}`
      : newClientFirstName.trim() || newClientName.trim();
    if (!fullName) { setNameError(true); return; }
    addClientRef.current = true;
    setAddClientSaving(true);
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { addClientRef.current = false; setAddClientSaving(false); return; }

    // Check for existing client with same name (normalized for dedup)
    const nameSearch = toNameSearch(fullName);
    const { data: existing } = await supabase
      .from("clients")
      .select("id, name")
      .eq("user_id", user.id)
      .eq("name_search", nameSearch)
      .limit(1)
      .maybeSingle();

    if (existing) {
      toast.error(`A client named "${existing.name}" already exists`);
      addClientRef.current = false;
      setAddClientSaving(false);
      return;
    }

    // ── Validate client fields before writing ────────────────────────────────
    const clientValidation = validateClient({
      name: fullName,
      email: newClientEmail.trim() || null,
      phone: newClientPhone.trim() || null,
    });
    if (!clientValidation.valid) {
      clientValidation.errors.forEach((msg) => toast.error(msg));
      addClientRef.current = false;
      setAddClientSaving(false);
      return;
    }

    const trimmedName = fullName.slice(0, FIELD_LIMITS.clientName);
    const firstName = newClientFirstName.trim() || (trimmedName.indexOf(" ") === -1 ? trimmedName : trimmedName.slice(0, trimmedName.indexOf(" ")));
    const lastName = newClientLastName.trim() || (trimmedName.indexOf(" ") === -1 ? null : trimmedName.slice(trimmedName.indexOf(" ") + 1).trim() || null);

    // Build the insert payload with `undefined` for empty optional fields so
    // that column DEFAULTs (where they exist) can fire. `|| null` would
    // explicitly pass JS null and defeat the DEFAULT.
    const emailValue = newClientEmail.trim().slice(0, FIELD_LIMITS.email);
    const phoneValue = newClientPhone.trim().slice(0, FIELD_LIMITS.phone);
    const secondaryEmailValue = newClientSecondaryEmail.trim();
    const secondaryPhoneValue = newClientSecondaryPhone.trim();
    const notesValue = newClientNotes.trim();
    const streetValue = newClientStreet.trim().slice(0, FIELD_LIMITS.address);
    const unitValue = newClientUnit.trim();
    const cityValue = newClientCity.trim();
    const provinceValue = newClientProvince.trim();
    const postalValue = newClientPostal.trim();
    const countryValue = newClientCountry.trim();

    const { data, error } = await supabase
      .from("clients")
      .insert({
        user_id: user.id,
        name: trimmedName,
        first_name: firstName || null,
        last_name: lastName,
        name_search: nameSearch,
        email: emailValue || null,
        phone: phoneValue || null,
        secondary_email: secondaryEmailValue || null,
        secondary_phone: secondaryPhoneValue || null,
        status: newClientStatus,
        lead_source: newClientSource || null,
        tags: newClientTags,
        birthdate: newClientBirthdate || null,
        notes: notesValue || null,
        property_interest: newClientBudget ? parsePrice(newClientBudget) : null,
        preferred_contact: newClientPreferredContact || "phone",
        timeframe: newClientTimeframe || null,
        street_address: streetValue || null,
        unit_number: unitValue || null,
        city: cityValue || null,
        province_region: provinceValue || null,
        postal_code: postalValue || null,
        country: countryValue || "Canada",
      })
      .select()
      .single();

    if (error || !data) {
      console.error("[crm] add-client failed:", error);
      toast.error(
        describeSupabaseError(error, {
          action: "add this client",
          fieldLabels: {
            email: "email address",
            phone: "phone number",
            name_search: "name",
          },
        }),
      );
      addClientRef.current = false;
      setAddClientSaving(false);
      return;
    }
    setLocalClients((prev) => [...prev, data as Client]);
    setAddClientOpen(false);
    setNewClientName("");
    setNewClientFirstName("");
    setNewClientLastName("");
    setNewClientEmail("");
    setNewClientPhone("");
    setNewClientSecondaryEmail("");
    setNewClientSecondaryPhone("");
    setNewClientStatus("boarding");
    setNewClientSource("");
    setNewClientTags([]);
    setNewClientSide("");
    setNewClientBirthdate("");
    setNewClientNotes("");
    setNewClientBudget("");
    setNewClientPreferredContact("");
    setNewClientTimeframe("");
    setNewClientStreet("");
    setNewClientUnit("");
    setNewClientCity("");
    setNewClientProvince("");
    setNewClientPostal("");
    setNewClientCountry("Canada");
    setVoiceDraft(null);
    setVoiceBanner(false);
    addClientRef.current = false;
    setAddClientSaving(false);
  }, [newClientFirstName, newClientLastName, newClientName, newClientEmail, newClientPhone,
      newClientSecondaryEmail, newClientSecondaryPhone, newClientStatus, newClientSource, newClientTags,
      newClientBirthdate, newClientNotes, newClientBudget, newClientPreferredContact, newClientTimeframe,
      newClientStreet, newClientUnit, newClientCity, newClientProvince, newClientPostal, newClientCountry]);

  // Consume voice draft from global context on mount (routed from FAB)
  // Persist reward generosity preference
  useEffect(() => {
    localStorage.setItem("crm_reward_generosity", rewardGenerosity);
  }, [rewardGenerosity]);

  useEffect(() => {
    const draft = consume();
    if (!draft) return;

    if (draft.intent === "new_client") {
      // Pre-fill Add Client dialog
      if (draft.client.fullName)     setNewClientName(draft.client.fullName);
      if (draft.client.email)        setNewClientEmail(draft.client.email);
      if (draft.client.phone)        setNewClientPhone(draft.client.phone);
      if (draft.client.source)       setNewClientSource(draft.client.source);
      if (draft.client.tags?.length) setNewClientTags(draft.client.tags);
      if (draft.client.street1)      setNewClientStreet(draft.client.street1);
      if (draft.client.street2)      setNewClientUnit(draft.client.street2);
      if (draft.client.city)         setNewClientCity(draft.client.city);
      if (draft.client.province)     setNewClientProvince(draft.client.province);
      if (draft.client.postalCode)   setNewClientPostal(draft.client.postalCode);
      if (draft.client.country)      setNewClientCountry(draft.client.country);
      setVoiceDraft(draft);
      setVoiceBanner(true);
      setAddClientOpen(true);
    }
    // Activities and notes from a voice note are confirmed on the voice
    // card (components/voice-capture-dialog.tsx), which asks which client
    // when a name fits several. This page used to open Log Activity on the
    // first fuzzy match.
  }, []);

  // Add a relationship between two clients
  // For referrals: clientIdA = the referrer, clientIdB = the referred person (directional)
  // For other types: IDs are alphabetically sorted (non-directional)
  const addRelationship = useCallback(
    async (clientIdA: string, clientIdB: string, type: RelationshipType) => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      // CHECK constraint requires client_id_a < client_id_b — always sort.
      // For directional types like "referrer", we store the direction in
      // relationship_type metadata. The UI already knows A referred B from
      // the order passed to this function.
      const [a, b] = clientIdA < clientIdB ? [clientIdA, clientIdB] : [clientIdB, clientIdA];

      const { data, error } = await supabase
        .from("client_relationships")
        .insert({
          user_id: user.id,
          client_id_a: a,
          client_id_b: b,
          relationship_type: type,
        })
        .select()
        .single();

      if (!error && data) {
        setLocalRelationships((prev) => [...prev, data as ClientRelationship]);
      } else if (error) {
        toast.error("Failed to add relationship");
      }
    },
    [],
  );

  // Add spouse/partner: create a new client copying shared details, then link
  const handleAddSpouse = useCallback(
    async (name: string) => {
      if (!selectedClientId) return;
      const source = localClients.find((c) => c.id === selectedClientId);
      if (!source) return;
      setSpouseSaving(true);
      try {
        const nameParts = name.trim().split(/\s+/);
        const firstName = nameParts[0] ?? "";
        const lastName = nameParts.length > 1 ? nameParts.slice(1).join(" ") : "";
        if (!firstName || !lastName) {
          toast.error("Please enter a first and last name");
          return;
        }
        const fullName = `${firstName} ${lastName}`;

        // ── Validate before writing — same guard every other client-write path applies ──
        const clientValidation = validateClient({ name: fullName });
        if (!clientValidation.valid) {
          clientValidation.errors.forEach((msg) => toast.error(msg));
          return;
        }

        const trimmedName = fullName.slice(0, FIELD_LIMITS.clientName);

        // Copy shared details from the source client
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const record: Record<string, any> = {
          user_id: userId,
          name: trimmedName,
          name_search: toNameSearch(trimmedName),
          first_name: firstName.slice(0, FIELD_LIMITS.clientName),
          last_name: lastName.slice(0, FIELD_LIMITS.clientName),
          status: source.status,
          // Copy address
          street_address: source.street_address,
          unit_number: source.unit_number,
          city: source.city,
          province_region: source.province_region,
          postal_code: source.postal_code,
          country: source.country,
          // Copy relevant details
          lead_source: source.lead_source,
          timeframe: source.timeframe,
          property_interest: source.property_interest,
          property_interest_type: source.property_interest_type,
          buyer_target_area: source.buyer_target_area,
        };

        const { data, error } = await supabase
          .from("clients")
          .insert(record)
          .select("*")
          .single();

        if (error || !data) {
          toast.error("Failed to create spouse/partner");
          return;
        }

        // Add to local state
        setLocalClients((prev) => [...prev, data as Client]);

        // Link them as spouse
        await addRelationship(source.id, data.id, "spouse");

        toast.success(`${fullName} created and linked as spouse/partner`);
        setAddSpouseOpen(false);
        setSpouseName("");
      } finally {
        setSpouseSaving(false);
      }
    },
    [selectedClientId, localClients, userId, addRelationship],
  );

  // Remove a relationship
  const removeRelationship = useCallback(
    async (relId: string) => {
      if (!userId) return;
      const { error } = await supabase
        .from("client_relationships")
        .delete()
        .eq("id", relId)
        .eq("user_id", userId);

      if (!error) {
        setLocalRelationships((prev) => prev.filter((r) => r.id !== relId));
      } else {
        toast.error("Failed to remove relationship");
      }
    },
    [userId],
  );

  // Sets which side of a spouse/partner link receives future deal
  // attribution. Never rewrites past client_records — only new imports
  // consult this going forward (see design doc's non-goals).
  const handleSetPrimary = useCallback(
    async (relationshipId: string, newPrimaryClientId: string) => {
      if (!userId) return;
      const { error } = await supabase
        .from("client_relationships")
        .update({ primary_client_id: newPrimaryClientId })
        .eq("id", relationshipId)
        .eq("user_id", userId);

      if (error) {
        toast.error("Failed to update primary contact");
        return;
      }
      setLocalRelationships((prev) =>
        prev.map((r) => (r.id === relationshipId ? { ...r, primary_client_id: newPrimaryClientId } : r)),
      );
      toast.success("Primary contact updated");
    },
    [userId],
  );

  // ── Flight Plan CRUD ─────────────────────────────────────────────────────────

  const handleLoadDefaults = useCallback(async () => {
    const res = await fetch("/api/flight-plans/seed-defaults", { method: "POST" });
    const json = await res.json();
    if (!res.ok) {
      toast.error("Failed to load default campaigns");
      return;
    }
    if (json.seeded === 0) {
      toast.info("All default campaigns are already loaded");
      return;
    }
    toast.success(`${json.seeded} campaign${json.seeded !== 1 ? "s" : ""} loaded`);
    router.refresh();
  }, [router]);

  const handleSaveProfile = useCallback(async () => {
    if (!selectedClient || !profileDraft) return;
    setProfileSaving(true);
    const first = profileDraft.first_name.trim().slice(0, FIELD_LIMITS.clientName);
    const last  = profileDraft.last_name.trim().slice(0, FIELD_LIMITS.clientName);
    const fullName = [first, last].filter(Boolean).join(" ") || selectedClient.name;
    // Single atomic update to prevent race condition between name fields
    const { error } = await supabase
      .from("clients")
      .update({
        first_name:  first || null,
        last_name:   last || null,
        name:        fullName,
        name_search: toNameSearch(fullName),
      })
      .eq("id", selectedClient.id)
      .eq("user_id", userId!);
    if (error) {
      toast.error("Failed to save profile");
    } else {
      setLocalClients((prev) =>
        prev.map((c) =>
          c.id === selectedClient.id
            ? { ...c, first_name: first || null, last_name: last || null, name: fullName, name_search: toNameSearch(fullName) }
            : c,
        ),
      );
      markMemoryStaleClient(selectedClient.id);
      toast.success("Profile saved");
    }
    setProfileSaving(false);
  }, [selectedClient, profileDraft, userId]);

  const handleSaveFlightPlan = useCallback(
    async (
      plan: { id?: string; name: string; description: string; trigger_status: ClientStatus | null; trigger_tag: string | null; is_active: boolean },
      steps: { step_order: number; delay_days: number; action_type: "task" | "email" | "text"; template: string }[],
    ) => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      let planId = plan.id;

      if (planId) {
        // Update existing plan
        const { error: updateError } = await supabase
          .from("flight_plans")
          .update({
            name: plan.name,
            description: plan.description || null,
            trigger_status: plan.trigger_status,
            trigger_tag: plan.trigger_tag,
            is_active: plan.is_active,
          })
          .eq("id", planId)
          .eq("user_id", user.id);

        if (updateError) {
          toast.error("Failed to save flight plan");
          return;
        }

        // Delete existing steps and re-insert
        const { error: stepDelErr } = await supabase.from("flight_plan_steps").delete().eq("flight_plan_id", planId);
        if (stepDelErr) { toast.error("Failed to update flight plan steps"); return; }
      } else {
        // Insert new plan
        const { data, error } = await supabase
          .from("flight_plans")
          .insert({
            user_id: user.id,
            name: plan.name,
            description: plan.description || null,
            trigger_status: plan.trigger_status,
            trigger_tag: plan.trigger_tag,
            is_active: plan.is_active,
          })
          .select()
          .single();

        if (error || !data) { toast.error("Failed to create flight plan"); return; }
        planId = data.id;
      }

      // Insert steps
      if (steps.length > 0 && planId) {
        const { data: stepsData } = await supabase
          .from("flight_plan_steps")
          .insert(
            steps.map((s) => ({
              flight_plan_id: planId!,
              step_order: s.step_order,
              delay_days: s.delay_days,
              action_type: s.action_type,
              template: s.template || null,
            })),
          )
          .select();

        if (stepsData) {
          setLocalFlightPlanSteps((prev) => [
            ...prev.filter((s) => s.flight_plan_id !== planId),
            ...(stepsData as FlightPlanStep[]),
          ]);
        }
      }

      // Refresh plan in local state
      const { data: refreshed } = await supabase
        .from("flight_plans")
        .select("*")
        .eq("id", planId)
        .eq("user_id", user.id)
        .maybeSingle();

      if (refreshed) {
        setLocalFlightPlans((prev) => {
          const idx = prev.findIndex((p) => p.id === planId);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = refreshed as FlightPlan;
            return next;
          }
          return [refreshed as FlightPlan, ...prev];
        });
      }
    },
    [],
  );

  const handleDeleteFlightPlan = useCallback(async (planId: string) => {
    const { error } = await supabase.from("flight_plans").delete().eq("id", planId).eq("user_id", userId!);
    if (error) {
      toast.error("Failed to delete flight plan");
      return;
    }
    setLocalFlightPlans((prev) => prev.filter((p) => p.id !== planId));
    setLocalFlightPlanSteps((prev) => prev.filter((s) => s.flight_plan_id !== planId));
  }, []);

  const handleToggleFlightPlan = useCallback(async (planId: string, isActive: boolean) => {
    const { error } = await supabase.from("flight_plans").update({ is_active: isActive }).eq("id", planId).eq("user_id", userId!);
    if (error) {
      toast.error("Failed to update flight plan");
      return;
    }
    setLocalFlightPlans((prev) =>
      prev.map((p) => (p.id === planId ? { ...p, is_active: isActive } : p)),
    );
  }, []);

  // ── Form handlers ────────────────────────────────────────────────────────────

  function openDetailPanel(clientId: string, tab: ProfileTab = "overview") {
    setSelectedClientId(clientId);
    setDetailPanelOpen(true);
    setPanelTab(tab);
    setShowLogActivity(false);
    setShowAddTask(false);
    setLogType("call");
    setLogDescription("");
    setLogDate(nowIso());
    setTaskTitle("");
    setTaskDueDate(todayIso());
    setTaskPriority("normal");
    setTaskNotes("");
    // Reset the Relationships link panel — its Search input has autoFocus,
    // so if its state persists across detail opens it auto-scrolls the
    // newly opened client's detail sheet down to that input.
    setLinkRelOpen(false);
    setLinkRelSearch("");
  }

  async function handleLogActivity() {
    if (!logActivityClientId) return;
    setLogSaving(true);
    const desc = logDescription.trim() || ACTIVITY_TYPE_LABELS[logType];
    await logActivity(logActivityClientId, logType, desc, logDate);
    setLogSaving(false);
    setShowLogActivity(false);
    setLogDescription("");
    setLogDate(nowIso());
  }

  async function handleAddTask() {
    if (!taskTitle.trim() || !addTaskClientId) return;
    setTaskSaving(true);
    await addTask(addTaskClientId, taskTitle.trim(), taskDueDate, taskPriority, taskNotes.trim());
    setTaskSaving(false);
    setShowAddTask(false);
    setTaskTitle("");
    setTaskDueDate(todayIso());
    setTaskPriority("normal");
    setTaskNotes("");
  }

  // ── CSV Import ────────────────────────────────────────────────────────────

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    // File size guard — 10MB is generous for a CSV/spreadsheet
    const MAX_FILE_MB = 10;
    if (file.size > MAX_FILE_MB * 1024 * 1024) {
      toast.error(`File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Maximum size is ${MAX_FILE_MB} MB.`);
      return;
    }

    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    const isExcel = ext === "xlsx" || ext === "xls";
    // Accept .csv, .tsv, .txt, and extension-less exports as text. parseCsv
    // sniffs the delimiter (comma / semicolon / tab) so all three route
    // through the same path.
    const isText = ext === "csv" || ext === "tsv" || ext === "txt" || ext === "";
    if (!isExcel && !isText) {
      toast.error(
        `Unsupported file type ".${ext}". Supported: .csv, .tsv, .txt, .xlsx, .xls.`,
      );
      return;
    }

    if (isExcel) {
      // Parse Excel with SheetJS
      const reader = new FileReader();
      reader.onerror = () => toast.error("Failed to read file. Please try again or use a different file.");
      reader.onload = async (ev) => {
        try {
          const data = new Uint8Array(ev.target?.result as ArrayBuffer);
          const XLSX = await import("xlsx");
          const workbook = XLSX.read(data, { type: "array" });
          const sheetName = workbook.SheetNames[0];
          if (!sheetName) { toast.error("Spreadsheet has no sheets."); return; }
          const csvText = XLSX.utils.sheet_to_csv(workbook.Sheets[sheetName]);
          processImportText(csvText);
        } catch (err) {
          console.warn("[csv import] Excel parse failed:", err);
          toast.error("Could not parse spreadsheet. Make sure it's a valid .xlsx or .xls file.");
        }
      };
      reader.readAsArrayBuffer(file);
      return;
    }

    // CSV / TSV / TXT path
    const reader = new FileReader();
    reader.onerror = () => {
      toast.error("Failed to read file. Please try again or use a different file.");
    };
    reader.onload = (ev) => {
      const text = ev.target?.result as string;

      // If UTF-8 produced replacement characters, retry as Windows-1252 (common for older CRM exports)
      if (text.includes("\uFFFD")) {
        const fallbackReader = new FileReader();
        fallbackReader.onerror = () => {
          toast.error("Failed to read file. Please try again or use a different file.");
        };
        fallbackReader.onload = (ev2) => {
          const retryText = ev2.target?.result as string;
          processImportText(retryText);
        };
        fallbackReader.readAsText(file, "windows-1252");
        return;
      }

      processImportText(text);
    };

    function processImportText(text: string) {
      // Run the document-level date heuristic BEFORE per-row parsing so
      // slash dates (DD/MM/YYYY vs MM/DD/YYYY) are disambiguated using
      // the full set of values rather than a single cell. Without this,
      // "03/04/2024" cells silently parse as March 4 in V8 even when
      // the rest of the column proves the file is DD/MM.
      const normalizedText = normalizeDateFormats(text);
      const { headers, rows, truncated, renamedHeaders } = parseCsv(normalizedText);
      if (headers.length === 0 || rows.length === 0) {
        toast.error("No data found. Make sure the first row contains column headers and there's at least one data row.");
        return;
      }
      if (renamedHeaders.length > 0) {
        toast.warning(
          `Renamed ${renamedHeaders.length} duplicate column header${renamedHeaders.length === 1 ? "" : "s"} to preserve all data: ${renamedHeaders.slice(0, 3).join(", ")}${renamedHeaders.length > 3 ? "…" : ""}`,
        );
      }
      if (truncated) {
        const msg = `File capped at ${CSV_ROW_CAP.toLocaleString()} rows — only the first ${CSV_ROW_CAP.toLocaleString()} contacts will be imported. Split the file and upload again to import the remainder.`;
        toast.warning(msg);
        setImportTruncationWarning(msg);
      } else {
        setImportTruncationWarning(null);
      }

      // Auto-detect first_name + last_name columns and concatenate them
      const lowerHeaders = headers.map((h) => h.toLowerCase().trim());
      const firstNameIdx = lowerHeaders.findIndex((h) => h === "first name" || h === "first_name" || h === "firstname");
      const lastNameIdx = lowerHeaders.findIndex((h) => h === "last name" || h === "last_name" || h === "lastname");
      if (firstNameIdx !== -1 && lastNameIdx !== -1 && !lowerHeaders.includes("name")) {
        // Concatenate first + last into a synthetic "Name" column
        const firstH = headers[firstNameIdx];
        const lastH = headers[lastNameIdx];
        const syntheticHeader = "__full_name__";
        headers.push(syntheticHeader);
        for (const row of rows) {
          const first = (row[firstH] ?? "").trim();
          const last = (row[lastH] ?? "").trim();
          row[syntheticHeader] = [first, last].filter(Boolean).join(" ");
        }
        toast.info('Auto-merged "First Name" + "Last Name" into a single Name column.');
      }

      setCsvHeaders(headers);
      setCsvRows(rows);

      // Reset all mappings to defaults
      setMapName(headers[0] ?? "");
      setMapEmail("__none__");
      setMapPhone("__none__");
      setMapSource("__none__");
      setMapCity("__none__");
      setMapProvince("__none__");
      setMapStreet("__none__");
      setMapPostal("__none__");
      setMapCountry("__none__");
      setMapPhoneType("__none__");

      // Auto-detect common CRM column names (case-insensitive)
      // Covers: Follow Up Boss, kvCORE, Sierra Interactive, generic CRMs
      const AUTOMAP: Record<string, (v: string) => void> = {
        // Name variants
        "name":                 setMapName,
        "full name":            setMapName,
        "full_name":            setMapName,
        "contact name":         setMapName,
        "contact_name":         setMapName,
        "__full_name__":        setMapName,   // synthetic from first+last merge
        // Email variants
        "email":                setMapEmail,
        "email 1":              setMapEmail,
        "email address":        setMapEmail,
        "email_address":        setMapEmail,
        "e-mail":               setMapEmail,
        "primary email":        setMapEmail,
        // Phone variants
        "phone":                setMapPhone,
        "phone 1":              setMapPhone,
        "phone number":         setMapPhone,
        "mobile":               setMapPhone,
        "mobile phone":         setMapPhone,
        "cell":                 setMapPhone,
        "cell phone":           setMapPhone,
        "primary phone":        setMapPhone,
        // Phone type
        "phone 1 - type":       setMapPhoneType,
        "phone type":           setMapPhoneType,
        // Secondary email
        "email 2":              setMapSecondaryEmail,
        "secondary email":      setMapSecondaryEmail,
        "other email":          setMapSecondaryEmail,
        "alternate email":      setMapSecondaryEmail,
        // Secondary phone
        "phone 2":              setMapSecondaryPhone,
        "secondary phone":      setMapSecondaryPhone,
        "other phone":          setMapSecondaryPhone,
        "home phone":           setMapSecondaryPhone,
        "work phone":           setMapSecondaryPhone,
        // Secondary phone type
        "phone 2 - type":       setMapSecondaryPhoneType,
        // Tags
        "tags":                 setMapTags,
        "tag":                  setMapTags,
        "labels":               setMapTags,
        // Background / bio (imported as a client note)
        "background":           setMapBackground,
        "bio":                  setMapBackground,
        // Created date
        "created":              setMapCreatedDate,
        "date added":           setMapCreatedDate,
        "created_at":           setMapCreatedDate,
        "date created":         setMapCreatedDate,
        // Last activity
        "last activity":        setMapLastActivity,
        "last_activity":        setMapLastActivity,
        "last contact":         setMapLastActivity,
        "last contacted":       setMapLastActivity,
        // Price / budget
        "price":                setMapPrice,
        "budget":               setMapPrice,
        "property value":       setMapPrice,
        // Source variants
        "source":               setMapSource,
        "lead source":          setMapSource,
        "lead_source":          setMapSource,
        "referral source":      setMapSource,
        // Address variants
        "address 1 - street":   setMapStreet,
        "street":               setMapStreet,
        "street address":       setMapStreet,
        "address":              setMapStreet,
        "address 1 - city":     setMapCity,
        "city":                 setMapCity,
        "address 1 - state":    setMapProvince,
        "state":                setMapProvince,
        "province":             setMapProvince,
        "state/province":       setMapProvince,
        "address 1 - zip":      setMapPostal,
        "zip":                  setMapPostal,
        "postal code":          setMapPostal,
        "postal_code":          setMapPostal,
        "zip code":             setMapPostal,
        "address 1 - country":  setMapCountry,
        "country":              setMapCountry,
      };

      // Apply auto-mapping (first match wins per setter to avoid overwrite)
      const appliedSetters = new Set<(v: string) => void>();
      headers.forEach((h) => {
        const fn = AUTOMAP[h.toLowerCase().trim()];
        if (fn && !appliedSetters.has(fn)) {
          fn(h);
          appliedSetters.add(fn);
        }
      });

      // ── Data-loss warning for extra email/phone columns ──────────────────
      // CRM exports like Follow Up Boss include up to 6 emails and 6 phones.
      // We only support primary + secondary (2 each). Warn if 3+ are present.
      const extraCols: string[] = [];
      for (let ei = 3; ei <= 6; ei++) {
        if (lowerHeaders.some((lh) => lh === `email ${ei}`)) extraCols.push(`Email ${ei}`);
        if (lowerHeaders.some((lh) => lh === `phone ${ei}`)) extraCols.push(`Phone ${ei}`);
      }
      setImportExtraFieldsWarning(
        extraCols.length > 0
          ? `Your file has ${extraCols.join(", ")} columns — only primary and secondary contacts will be imported.`
          : null,
      );

      // ── Communication history column detection ─────────────────────────────
      // CRM exports (Follow Up Boss "Export All Columns") include columns like
      // "Note 1", "Note 2", ..., "Call 1", "Text 1", etc.
      // Detect these pattern-matched columns for activity import.
      const commNotes: string[] = [];
      const commCalls: string[] = [];
      const commTexts: string[] = [];
      const commPattern = /^(note|call|text|message)\s*(\d+)\s*$/i;
      for (const h of headers) {
        const m = commPattern.exec(h.trim());
        if (!m) continue;
        const type = m[1].toLowerCase();
        if (type === "note") commNotes.push(h);
        else if (type === "call") commCalls.push(h);
        else if (type === "text" || type === "message") commTexts.push(h);
      }
      // Also detect sub-field patterns: "Note 1 Body", "Note 1 Created", "Call 1 Date"
      // These are grouped with the base column by number
      const commSubPattern = /^(note|call|text|message)\s*(\d+)\s+/i;
      for (const h of headers) {
        const m = commSubPattern.exec(h.trim());
        if (!m) continue;
        const type = m[1].toLowerCase();
        const baseHeader = `${m[1]} ${m[2]}`;
        // Only add the base if we haven't seen it yet
        if (type === "note" && !commNotes.includes(baseHeader) && !commNotes.includes(h)) commNotes.push(baseHeader);
        else if (type === "call" && !commCalls.includes(baseHeader) && !commCalls.includes(h)) commCalls.push(baseHeader);
        else if ((type === "text" || type === "message") && !commTexts.includes(baseHeader) && !commTexts.includes(h)) commTexts.push(baseHeader);
      }
      if (commNotes.length > 0 || commCalls.length > 0 || commTexts.length > 0) {
        setDetectedCommHistory({ noteHeaders: commNotes, callHeaders: commCalls, textHeaders: commTexts });
        setImportCommHistory(true);
      } else {
        setDetectedCommHistory(null);
      }

      // ── Phase 2 (Item 5): Smart status column detection ──────────────────
      // Look for a column whose header suggests it carries client classification
      // (status / stage / tag / type / category / segment / group / phase).
      // Pick the first match and preload the unique values for the mapping UI.
      const SMART_COL_KEYWORDS = [
        "status", "stage", "phase", "state",
        "tag", "tags", "label", "labels",
        "category", "categories", "type", "classification",
        "group", "segment", "bucket",
      ];
      const detectedSmartCol = headers.find((h) => {
        const lh = h.toLowerCase().trim();
        return SMART_COL_KEYWORDS.includes(lh) || SMART_COL_KEYWORDS.some((k) => lh === `client ${k}` || lh === `${k}s`);
      });
      setSmartColumnExpanded(false);
      if (detectedSmartCol) {
        const seen = new Set<string>();
        for (const r of rows) {
          const v = (r[detectedSmartCol] ?? "").trim();
          if (v) seen.add(v);
        }
        // Cap at 30 unique values — anything beyond that isn't a status column
        const uniqueValues = Array.from(seen).slice(0, 30).sort((a, b) => a.localeCompare(b));
        if (uniqueValues.length > 0 && uniqueValues.length <= 30) {
          setSmartStatusColumn(detectedSmartCol);
          setSmartStatusValues(uniqueValues);
          // Pre-populate guesses based on value text
          const initialMap: Record<string, SmartStatusValue> = {};
          for (const v of uniqueValues) {
            initialMap[v] = guessStatusFromValue(v);
          }
          setSmartStatusMap(initialMap);
        } else {
          setSmartStatusColumn("__none__");
          setSmartStatusValues([]);
          setSmartStatusMap({});
        }
      } else {
        setSmartStatusColumn("__none__");
        setSmartStatusValues([]);
        setSmartStatusMap({});
      }

      // ── Phase 2 (Item 6): Notes column detection ─────────────────────────
      // Used by the AI active-deal scan that runs from the mapping step.
      const detectedNotesCol = headers.find((h) => {
        const lh = h.toLowerCase().trim();
        return lh === "notes" || lh === "note" || lh === "comments" || lh === "comment" || lh === "description";
      });
      setNotesColumn(detectedNotesCol ?? "__none__");
      setNotesScanResult(null);
      setNotesScanApply(false);

      setImportStep("map");
    }
    reader.readAsText(file, "UTF-8");
  }

  async function handleImport() {
    if (!mapName) return;
    setImportLoading(true);
    setImportProgress({ current: 0, total: csvRows.length, phase: "Preparing..." });

    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      toast.error("Session expired. Please refresh the page and try again.");
      setImportLoading(false);
      setImportProgress(null);
      return;
    }

    // Build existing name_search set for dedup
    const existingSearchNames = new Set(localClients.map((c) => c.name_search));
    let imported = 0;
    let skipped = 0;
    let enriched = 0;
    let matchedClosedDeal = 0;
    let matchedActiveDeal = 0;
    let defaultCruising = 0;
    const errorMessages: string[] = [];
    const newClients: Client[] = [];

    // ── Pre-fetch transactions and active pipeline deals for auto-promotion ─
    // Rule: imported client matched to an OPEN pipeline deal → Boarding.
    //       Otherwise (including matched-to-closed-transaction) → Cruising.
    // Closed-deal matches are tracked for the celebration screen but stay
    // Cruising because the deal is already done.
    setImportProgress({ current: 0, total: csvRows.length, phase: "Looking up matches..." });

    const closedDealNameSet = new Set<string>();
    const activeDealNameSet = new Set<string>();

    try {
      const [txRes, plRes] = await Promise.all([
        supabase
          .from("transactions")
          .select("client_name")
          .eq("user_id", user.id),
        supabase
          .from("pipeline_deals")
          .select("client_name, stage")
          .eq("user_id", user.id)
          .not("stage", "in", "(closed,lost)"),
      ]);
      for (const t of (txRes.data ?? []) as { client_name: string | null }[]) {
        if (t.client_name) closedDealNameSet.add(t.client_name.trim().toLowerCase());
      }
      for (const p of (plRes.data ?? []) as { client_name: string | null }[]) {
        if (p.client_name) activeDealNameSet.add(p.client_name.trim().toLowerCase());
      }
    } catch (lookupErr) {
      console.error("[CSV Import] match lookup failed:", lookupErr);
      // Non-fatal — fall through with empty match sets, everyone defaults to Cruising.
      // Surface a warning so the user knows deal-matching was skipped.
      errorMessages.push("Warning: could not look up existing transactions — clients imported as Cruising (deal matching skipped).");
    }

    // Pass 1: separate rows into enrichments (existing clients) and inserts (new)
    type EnrichItem = { existingId: string; updates: Record<string, unknown> };
    type InsertRow = Record<string, unknown>;
    const toEnrich: EnrichItem[] = [];
    const toInsert: InsertRow[] = [];

    for (let rowIdx = 0; rowIdx < csvRows.length; rowIdx++) {
      const row = csvRows[rowIdx];
      const rowNum = rowIdx + 2; // +2 for 1-indexed header row
      const rawName = cleanImportValue((row[mapName] ?? "").trim()).slice(0, FIELD_LIMITS.clientName);
      if (!rawName) { skipped++; errorMessages.push(`Row ${rowNum}: skipped — no name`); continue; }
      const nameSearch = toNameSearch(rawName);

      // Cap imported text fields to their DB column limits so a single
      // over-length value can't fail an entire 200-row upsert batch (which
      // would silently drop ~200 contacts). Mirrors handleAddClient.
      let email    = mapEmail    !== "__none__" ? cleanImportValue((row[mapEmail]    ?? "").trim()).slice(0, FIELD_LIMITS.email) || null : null;
      const phone    = mapPhone    !== "__none__" ? cleanImportValue((row[mapPhone]    ?? "").trim()).slice(0, FIELD_LIMITS.phone) || null : null;

      // Basic email format check — warn but don't reject
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errorMessages.push(`Row ${rowNum} (${rawName}): invalid email "${email}" — skipped field`);
        email = null;
      }
      const city     = mapCity     !== "__none__" ? cleanImportValue((row[mapCity]     ?? "").trim()) || null : null;
      const street   = mapStreet   !== "__none__" ? cleanImportValue((row[mapStreet]   ?? "").trim()).slice(0, FIELD_LIMITS.address) || null : null;
      const postal   = mapPostal   !== "__none__" ? cleanImportValue((row[mapPostal]   ?? "").trim()) || null : null;
      const leadSource = mapSource !== "__none__" ? cleanImportValue((row[mapSource]   ?? "").trim()) || null : null;
      // Province: strip trailing commas (FUB exports "ON," sometimes)
      const province = mapProvince !== "__none__"
        ? cleanImportValue((row[mapProvince] ?? "").trim().replace(/,+$/, "")) || null
        : null;

      if (existingSearchNames.has(nameSearch)) {
        const existing = localClients.find((c) => c.name_search === nameSearch);
        if (existing) {
          const updates: Record<string, unknown> = {};
          if (!existing.email           && email)    updates.email           = email;
          if (!existing.phone           && phone)    updates.phone           = normalizePhone(phone);
          if (!existing.city            && city)     updates.city            = city;
          if (!existing.province_region && province) updates.province_region = province;
          if (!existing.street_address  && street)   updates.street_address  = street;
          if (!existing.postal_code     && postal)   updates.postal_code     = postal;
          // New fields from CRM exports
          const secEmail = mapSecondaryEmail !== "__none__" ? cleanImportValue((row[mapSecondaryEmail] ?? "").trim()) || null : null;
          const secPhone = mapSecondaryPhone !== "__none__" ? cleanImportValue((row[mapSecondaryPhone] ?? "").trim()) || null : null;
          const impTags = mapTags !== "__none__" ? parseTags(row[mapTags] ?? "") : [];
          const impPrice = mapPrice !== "__none__" ? parsePrice(row[mapPrice] ?? "") : null;
          if (!existing.secondary_email && secEmail) updates.secondary_email = secEmail;
          if (!existing.secondary_phone && secPhone) updates.secondary_phone = normalizePhone(secPhone);
          if (existing.tags.length === 0 && impTags.length > 0) updates.tags = impTags;
          if (!existing.property_interest && impPrice) updates.property_interest = impPrice;
          if (Object.keys(updates).length > 0) {
            toEnrich.push({ existingId: existing.id, updates });
          } else {
            skipped++;
          }
        } else {
          skipped++;
        }
      } else {
        // Track within-CSV duplicates so they don't get inserted twice
        existingSearchNames.add(nameSearch);

        // ── Status assignment priority ─────────────────────────────────────
        // 1. Smart-column user mapping (highest priority — explicit user intent)
        // 2. AI notes-scan flag → Boarding (Phase 2 item 6)
        // 3. importAsNewLeads checkbox → Boarding (legacy override)
        // 4. Auto-promotion: pipeline-deal match → Boarding
        // 5. Closed-transaction match → Cruising (counted separately)
        // 6. Default → Cruising
        let assignedStatus: "boarding" | "scheduled" | "in_flight" | "cruising";

        // 1. Smart status column override
        let smartOverride: "boarding" | "scheduled" | "in_flight" | "cruising" | null = null;
        if (smartStatusColumn !== "__none__") {
          const rawVal = (row[smartStatusColumn] ?? "").trim();
          if (rawVal) {
            const mapped = smartStatusMap[rawVal];
            if (mapped && mapped !== "skip") {
              smartOverride = mapped;
            }
          }
        }

        // 2. AI notes-scan flag (only if user opted in)
        const flaggedByNotesScan =
          notesScanApply &&
          notesScanResult !== null &&
          notesScanResult.activeRowIndices.includes(rowIdx);

        if (smartOverride) {
          assignedStatus = smartOverride;
          // Still track the matching buckets for transparency on the celebration screen
          if (activeDealNameSet.has(nameSearch)) matchedActiveDeal++;
          else if (closedDealNameSet.has(nameSearch)) matchedClosedDeal++;
          else defaultCruising++;
        } else if (flaggedByNotesScan) {
          assignedStatus = "boarding";
          matchedActiveDeal++;  // count as an active match for the celebration screen
        } else if (importAsNewLeads) {
          assignedStatus = "boarding";
        } else if (activeDealNameSet.has(nameSearch)) {
          assignedStatus = "boarding";
          matchedActiveDeal++;
        } else if (closedDealNameSet.has(nameSearch)) {
          assignedStatus = "cruising";
          matchedClosedDeal++;
        } else {
          assignedStatus = "cruising";
          defaultCruising++;
        }

        // Split rawName into first_name + last_name so the detail view
        // (which binds to these columns) shows them populated on freshly
        // imported clients. Mirrors the split in handleAddClient.
        const rawNameFirstSpaceIdx = rawName.indexOf(" ");
        const importFirstName = rawNameFirstSpaceIdx === -1
          ? rawName
          : rawName.slice(0, rawNameFirstSpaceIdx);
        const importLastName = rawNameFirstSpaceIdx === -1
          ? null
          : rawName.slice(rawNameFirstSpaceIdx + 1).trim() || null;

        const secondaryEmail = mapSecondaryEmail !== "__none__" ? cleanImportValue((row[mapSecondaryEmail] ?? "").trim()) || null : null;
        const secondaryPhone = mapSecondaryPhone !== "__none__" ? cleanImportValue((row[mapSecondaryPhone] ?? "").trim()) || null : null;
        const tags = mapTags !== "__none__" ? parseTags(row[mapTags] ?? "") : [];
        const price = mapPrice !== "__none__" ? parsePrice(row[mapPrice] ?? "") : null;
        const createdDate = mapCreatedDate !== "__none__" ? parseImportDate(row[mapCreatedDate] ?? "") : null;
        const lastActivity = mapLastActivity !== "__none__" ? parseImportDate(row[mapLastActivity] ?? "") : null;

        toInsert.push({
          user_id: user.id,
          name: rawName,
          first_name: importFirstName || null,
          last_name: importLastName,
          name_search: nameSearch,
          email,
          phone:          phone ? normalizePhone(phone) : null,
          lead_source: leadSource,
          tags,
          city,
          province_region: province,
          street_address: street,
          postal_code:    postal,
          country:        mapCountry   !== "__none__" ? (row[mapCountry]   ?? "").trim() || "Canada" : "Canada",
          phone_type:     mapPhoneType !== "__none__" ? normalizePhoneType(row[mapPhoneType] ?? "") : "mobile",
          secondary_email: secondaryEmail,
          secondary_phone: secondaryPhone ? normalizePhone(secondaryPhone) : null,
          secondary_phone_type: mapSecondaryPhoneType !== "__none__" ? normalizePhoneType(row[mapSecondaryPhoneType] ?? "") : "home",
          property_interest: price,
          imported_at:    new Date().toISOString(),
          status:         assignedStatus,
          ...(createdDate  ? { created_at: createdDate } : {}),
          ...(lastActivity ? { last_contact_at: lastActivity } : {}),
        });
      }
    }

    // Pass 2: batch upsert new clients in groups of 200
    // Using upsert with ignoreDuplicates prevents one bad row from killing an entire batch
    const BATCH_SIZE = 200;
    const totalOps = toInsert.length + toEnrich.length;
    let completedOps = 0;

    setImportProgress({ current: 0, total: totalOps, phase: "Importing contacts..." });

    for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
      const batch = toInsert.slice(i, i + BATCH_SIZE);
      const { data: batchData, error: batchError } = await supabase
        .from("clients")
        .upsert(batch, { onConflict: "user_id,name_search", ignoreDuplicates: true })
        .select();
      if (!batchError && batchData) {
        newClients.push(...(batchData as Client[]));
        imported += batchData.length;
      } else {
        const msg = batchError?.message ?? "unknown error";
        console.error(`[CSV Import] Batch ${Math.floor(i / BATCH_SIZE) + 1} failed (${batch.length} rows):`, msg);
        errorMessages.push(`Batch ${Math.floor(i / BATCH_SIZE) + 1}: ${msg}`);
        skipped += batch.length;
      }
      completedOps += batch.length;
      setImportProgress({ current: completedOps, total: totalOps, phase: "Importing contacts..." });
    }

    // Pass 3: apply enrichments in parallel batches of 10
    setImportProgress({ current: completedOps, total: totalOps, phase: "Enriching existing contacts..." });
    const ENRICH_CONCURRENCY = 10;
    for (let i = 0; i < toEnrich.length; i += ENRICH_CONCURRENCY) {
      const chunk = toEnrich.slice(i, i + ENRICH_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map(({ existingId, updates }) =>
          supabase.from("clients").update(updates).eq("id", existingId).eq("user_id", user.id),
        ),
      );
      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === "fulfilled" && !r.value.error) {
          const { existingId, updates } = chunk[j];
          setLocalClients((prev) =>
            prev.map((c) => (c.id === existingId ? { ...c, ...updates } : c)),
          );
          enriched++;
        } else {
          skipped++;
        }
      }
      completedOps += chunk.length;
      setImportProgress({ current: completedOps, total: totalOps, phase: "Enriching existing contacts..." });
    }

    // Pass 4: import Background column as client_notes for newly created clients
    let notesImported = 0;
    if (mapBackground !== "__none__" && newClients.length > 0) {
      setImportProgress({ current: 0, total: newClients.length, phase: "Importing background notes..." });
      // Build a lookup from name_search → background text
      const bgByNameSearch = new Map<string, string>();
      for (const row of csvRows) {
        const rawName = cleanImportValue((row[mapName] ?? "").trim());
        if (!rawName) continue;
        const bg = cleanImportValue((row[mapBackground] ?? "").trim());
        if (!bg) continue;
        bgByNameSearch.set(toNameSearch(rawName), bg);
      }
      const noteInserts: { user_id: string; client_id: string; content: string }[] = [];
      for (const client of newClients) {
        const bg = bgByNameSearch.get(client.name_search);
        if (bg) {
          noteInserts.push({ user_id: user.id, client_id: client.id, content: `[Imported from CRM]\n${bg}` });
        }
      }
      // Batch insert notes in groups of 200
      for (let i = 0; i < noteInserts.length; i += 200) {
        const batch = noteInserts.slice(i, i + 200);
        const { error } = await supabase.from("client_notes").insert(batch);
        if (!error) notesImported += batch.length;
        else errorMessages.push(`Background notes batch failed: ${error.message}`);
        setImportProgress({ current: Math.min(i + 200, noteInserts.length), total: noteInserts.length, phase: "Importing background notes..." });
      }
    }

    // Pass 5: import communication history columns (Note N, Call N, Text N)
    let activitiesImported = 0;
    if (importCommHistory && detectedCommHistory && newClients.length > 0) {
      setImportProgress({ current: 0, total: newClients.length, phase: "Importing communication history..." });

      // Build name_search → row lookup for CSV data
      const rowByNameSearch = new Map<string, CsvRow>();
      for (const row of csvRows) {
        const rawName = cleanImportValue((row[mapName] ?? "").trim());
        if (rawName) rowByNameSearch.set(toNameSearch(rawName), row);
      }

      // Collect all sub-field headers for each base column number
      // e.g. "Note 1 Body", "Note 1 Created" → grouped under "Note 1"
      const getSubField = (row: CsvRow, base: string, ...suffixes: string[]) => {
        for (const s of suffixes) {
          // Try "Note 1 Body", "Note 1 - Body", "Note 1 body"
          const variants = [`${base} ${s}`, `${base} - ${s}`];
          for (const v of variants) {
            const match = csvHeaders.find((h) => h.toLowerCase().trim() === v.toLowerCase());
            if (match && row[match]) return row[match].trim();
          }
        }
        return "";
      };

      const activityInserts: { user_id: string; client_id: string; type: string; description: string; activity_date: string }[] = [];
      const noteInserts2: { user_id: string; client_id: string; content: string; created_at?: string }[] = [];

      for (const client of newClients) {
        const row = rowByNameSearch.get(client.name_search);
        if (!row) continue;

        // Import notes as client_notes
        for (const noteBase of detectedCommHistory.noteHeaders) {
          const body = row[noteBase]?.trim() || getSubField(row, noteBase, "Body", "Content", "Text");
          const subject = getSubField(row, noteBase, "Subject", "Title");
          const dateStr = getSubField(row, noteBase, "Created", "Date");
          if (!body && !subject) continue;
          const content = [subject, body].filter(Boolean).join("\n");
          const created = parseImportDate(dateStr) || undefined;
          noteInserts2.push({ user_id: user.id, client_id: client.id, content, ...(created ? { created_at: created } : {}) });
        }

        // Import calls as contact_activities
        for (const callBase of detectedCommHistory.callHeaders) {
          const dateStr = row[callBase]?.trim() || getSubField(row, callBase, "Date", "Created");
          const outcome = getSubField(row, callBase, "Outcome", "Result", "Status");
          const duration = getSubField(row, callBase, "Duration");
          if (!dateStr && !outcome && !duration) continue;
          const desc = [outcome, duration ? `Duration: ${duration}` : ""].filter(Boolean).join(" — ") || "Imported call";
          const actDate = parseImportDate(dateStr) || new Date().toISOString();
          activityInserts.push({ user_id: user.id, client_id: client.id, type: "call", description: desc, activity_date: actDate });
        }

        // Import texts as contact_activities
        for (const textBase of detectedCommHistory.textHeaders) {
          const message = row[textBase]?.trim() || getSubField(row, textBase, "Message", "Body", "Content");
          const dateStr = getSubField(row, textBase, "Date", "Created");
          if (!message) continue;
          const actDate = parseImportDate(dateStr) || new Date().toISOString();
          activityInserts.push({ user_id: user.id, client_id: client.id, type: "text", description: message.slice(0, 2000), activity_date: actDate });
        }
      }

      // Batch insert notes
      for (let i = 0; i < noteInserts2.length; i += 500) {
        const batch = noteInserts2.slice(i, i + 500);
        const { error } = await supabase.from("client_notes").insert(batch);
        if (!error) notesImported += batch.length;
        else errorMessages.push(`Communication notes batch failed: ${error.message}`);
      }

      // Batch insert activities (oldest first so trigger sets correct last_contact_at)
      activityInserts.sort((a, b) => a.activity_date.localeCompare(b.activity_date));
      for (let i = 0; i < activityInserts.length; i += 500) {
        const batch = activityInserts.slice(i, i + 500);
        const { error } = await supabase.from("contact_activities").insert(batch);
        if (!error) activitiesImported += batch.length;
        else errorMessages.push(`Activity history batch failed: ${error.message}`);
        setImportProgress({
          current: Math.min(i + 500, activityInserts.length),
          total: activityInserts.length,
          phase: "Importing communication history...",
        });
      }
    }

    // Compute data quality stats from newly imported clients
    let withEmail = 0, withPhone = 0, withBoth = 0, withNeither = 0;
    for (const c of newClients) {
      const hasE = !!c.email;
      const hasP = !!c.phone;
      if (hasE) withEmail++;
      if (hasP) withPhone++;
      if (hasE && hasP) withBoth++;
      if (!hasE && !hasP) withNeither++;
    }

    setLocalClients((prev) => [...prev, ...newClients]);
    setImportResult({
      imported,
      skipped,
      enriched,
      notesImported,
      activitiesImported,
      errors: errorMessages,
      matchedClosedDeal,
      matchedActiveDeal,
      defaultCruising,
      withEmail,
      withPhone,
      withBoth,
      withNeither,
    });
    setImportStep("done");
    setImportLoading(false);
    setImportProgress(null);
  }

  function resetImport() {
    setImportStep("upload");
    setCsvHeaders([]);
    setCsvRows([]);
    setImportAsNewLeads(false);
    setMapName("");
    setMapEmail("__none__");
    setMapPhone("__none__");
    setMapSource("__none__");
    setMapCity("__none__");
    setMapProvince("__none__");
    setMapStreet("__none__");
    setMapPostal("__none__");
    setMapCountry("__none__");
    setMapPhoneType("__none__");
    setMapSecondaryEmail("__none__");
    setMapSecondaryPhone("__none__");
    setMapSecondaryPhoneType("__none__");
    setMapTags("__none__");
    setMapBackground("__none__");
    setMapCreatedDate("__none__");
    setMapLastActivity("__none__");
    setMapPrice("__none__");
    setImportExtraFieldsWarning(null);
    setImportTruncationWarning(null);
    setDetectedCommHistory(null);
    setImportCommHistory(true);
    setImportResult(null);
    setSmartStatusColumn("__none__");
    setSmartStatusValues([]);
    setSmartStatusMap({});
    setSmartColumnExpanded(false);
    setNotesColumn("__none__");
    setNotesScanLoading(false);
    setNotesScanResult(null);
    setNotesScanApply(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  // ── Filtered clients for global task form ───────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────────────
  // RENDER
  // ─────────────────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-6">
      {/* ── Page header ──────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Clients</h1>
        <div className="flex items-center gap-2 shrink-0">
          <Button
            size="sm"
            onClick={() => setAddClientOpen(true)}
            className="gap-1.5"
          >
            <UserPlus className="h-3.5 w-3.5" />
            Add Client
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              resetImport();
              setImportOpen(true);
            }}
            className="gap-1.5 bg-white border-slate-300 text-slate-600 hover:text-slate-900 hover:border-slate-400"
          >
            <Upload className="h-3.5 w-3.5" />
            Import CSV
          </Button>
          <Button variant="outline" size="sm" asChild className="gap-1.5 bg-white border-slate-300 text-slate-600 hover:text-slate-900 hover:border-slate-400">
            <Link href="/crm/sort">
              <Users className="h-3.5 w-3.5" />
              Sort people
            </Link>
          </Button>
          {duplicateReviewCount > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDuplicatesOpen(true)}
              className="gap-1.5 bg-white border-amber-300 text-amber-700 hover:text-amber-900 hover:border-amber-400"
            >
              <Layers className="h-3.5 w-3.5" />
              {duplicateReviewCount} Possible Duplicate{duplicateReviewCount === 1 ? "" : "s"}
            </Button>
          )}
        </div>
      </div>

      {/* KPI cockpit strip — clean headline readouts. (Sparklines removed: the
          four series are cumulative totals that only ever climb, so a trend line
          repeated nothing the number already says and read as noise.) */}
      <CockpitStrip className="px-5 py-4" progress={Math.min(100, Math.round((repeatRate / 35) * 100))}>
        <div className="grid grid-cols-2 gap-5 lg:grid-cols-4">
          <CockpitStat
            label="Total Clients"
            value={clientsLoading ? "…" : grouped.length}
            color="#F8FAFC"
            icon={<Users className="h-3.5 w-3.5" />}
          />
          <CockpitStat
            label="Repeat Rate"
            value={`${repeatRate}%`}
            color={SEMANTIC.watch}
            icon={<RotateCcw className="h-3.5 w-3.5" />}
            sub={`${repeatCount} repeat client${repeatCount === 1 ? "" : "s"}`}
          />
          <CockpitStat
            label="Lifetime GCI"
            value={fmtCurrency(totalGCI)}
            color={SEMANTIC.strong}
            icon={<DollarSign className="h-3.5 w-3.5" />}
            sub={totalDeals > 0 ? `${fmtCurrency(Math.round(totalGCI / totalDeals))} avg / deal` : undefined}
          />
          <CockpitStat
            label="Total Deals"
            value={totalDeals}
            color={SEMANTIC.onTrack}
            icon={<Layers className="h-3.5 w-3.5" />}
          />
        </div>
      </CockpitStrip>

      {/* ── Tabs ─────────────────────────────────────────────────────────── */}
      <div className="flex gap-1 overflow-x-auto scrollbar-none border-b border-border/60 sm:overflow-visible">
        {(["clients", "crm", "insights", "portfolio", "flight_plans", "pipeline"] as TabId[]).map((t) => {
          const label = t === "clients" ? "Clients" : t === "crm" ? "CRM" : t === "insights" ? "Insights" : t === "portfolio" ? "Portfolio" : t === "flight_plans" ? "Flight Plans" : "Pipeline";
          return (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={cn(
                "shrink-0 whitespace-nowrap px-3 py-2 text-sm font-medium border-b-2 transition-colors sm:-mb-px sm:px-4",
                tab === t
                  ? "border-primary text-foreground"
                  : "border-transparent text-slate-500 hover:text-slate-800 hover:border-slate-300",
              )}
            >
              {label}
            </button>
          );
        })}
      </div>

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* CLIENTS TAB                                                        */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      {tab === "clients" && (
        <>
          {/* Control strip — search + every filter in one cohesive instrument */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm px-4 py-3 flex flex-col gap-2 lg:flex-row lg:items-center dark:bg-slate-900/40 dark:border-slate-800">
            {/* Search */}
            <div className="relative lg:flex-1 lg:min-w-[200px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
              <Input
                placeholder="Search by name or address…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9"
              />
            </div>

            {/* Filters — uniform controls, one strip */}
            <div className="flex items-center gap-1.5 flex-wrap">
              <select
                value={filterSide}
                onChange={(e) => setFilterSide(e.target.value as "all" | "buyer" | "seller" | "both")}
                className={FILTER_CONTROL_CLS}
              >
                <option value="all">All Sides</option>
                <option value="buyer">Buyer</option>
                <option value="seller">Seller</option>
                <option value="both">Both</option>
              </select>

              {sources.length > 0 && (
                <select
                  value={filterSource}
                  onChange={(e) => setFilterSource(e.target.value)}
                  className={FILTER_CONTROL_CLS}
                >
                  <option value="all">All Sources</option>
                  {sources.map((src) => (
                    <option key={src} value={src}>
                      {src}
                    </option>
                  ))}
                </select>
              )}

              <select
                value={filterStatus}
                onChange={(e) => setFilterStatus(e.target.value as "all" | ClientStatus)}
                className={FILTER_CONTROL_CLS}
              >
                <option value="all">All Statuses</option>
                {(Object.keys(CLIENT_STATUS_LABELS) as ClientStatus[]).map((s) => (
                  <option key={s} value={s}>
                    {CLIENT_STATUS_LABELS[s]}
                  </option>
                ))}
              </select>

              {allTags.length > 0 && (
                <select
                  value={filterTag}
                  onChange={(e) => setFilterTag(e.target.value)}
                  className={FILTER_CONTROL_CLS}
                  aria-label="Filter by tag"
                >
                  <option value="all">All Tags</option>
                  {allTags.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              )}

              <select
                value={activityFilter}
                onChange={(e) => setActivityFilter(e.target.value as "all" | "1y" | "3y" | "5y")}
                className={FILTER_CONTROL_CLS}
              >
                <option value="all">All Time</option>
                <option value="1y">Last 365 days</option>
                <option value="3y">Last 3 years</option>
                <option value="5y">Last 5 years</option>
              </select>

              <select
                value={rewardGenerosity}
                onChange={(e) => setRewardGenerosity(e.target.value as RewardGenerosity)}
                className={FILTER_CONTROL_CLS}
                title={GENEROSITY_LABELS[rewardGenerosity].sub}
              >
                {(Object.keys(GENEROSITY_LABELS) as RewardGenerosity[]).map((g) => (
                  <option key={g} value={g}>
                    {GENEROSITY_LABELS[g].label}
                  </option>
                ))}
              </select>

              {archivedCount > 0 && (
                <button
                  onClick={() => setShowArchived((v) => !v)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold border transition-colors",
                    showArchived
                      ? "bg-zinc-800 text-zinc-100 border-zinc-700"
                      : "bg-white text-slate-600 border-slate-200 hover:border-primary/40",
                  )}
                >
                  <Archive className="h-3 w-3" />
                  {showArchived ? "← Active" : `Hangar (${archivedCount})`}
                </button>
              )}
            </div>
          </div>{/* end control strip */}

          {/* Client table. Gate on whether CLIENTS exist (grouped), NOT on
              transaction records — a contacts-only import (e.g. Follow Up Boss
              export) populates the clients table with zero deal history, and
              those contacts must still show. clientsLoading guards the
              large-account (>500) client-side fetch so we don't flash the
              empty state while it's still loading. */}
          {!clientsLoading && grouped.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-card py-16 px-4 text-center">
              <Users className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm font-medium text-muted-foreground max-w-md">
                No clients yet. Use the <strong>Import CSV</strong> button above to import contacts from your current CRM, or add clients manually with <strong>+ New Client</strong>.
              </p>
            </div>
          ) : (
              <>
              {selectedIds.size > 0 && (
                <div
                  role="region"
                  aria-label="Selected clients"
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-4 py-2 text-sm"
                >
                  <span className="font-semibold">{selectedIds.size} selected</span>
                  {!allSelected && selectableIds.length > selectedIds.size && (
                    <button
                      type="button"
                      className="text-primary hover:underline"
                      onClick={() => setSelectedIds(new Set(selectableIds))}
                    >
                      Select all {selectableIds.length} in this view
                    </button>
                  )}
                  <div className="ml-auto flex items-center gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setSelectedIds(new Set())}>
                      Clear
                    </Button>
                    <Button size="sm" variant="destructive" onClick={() => void openBulkDelete()}>
                      <Trash2 className="h-3.5 w-3.5 mr-1" />
                      Delete…
                    </Button>
                  </div>
                </div>
              )}
              <Card className="rounded-2xl shadow-sm overflow-hidden">
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="border-b border-border/60 hover:bg-transparent">
                        <TableHead className="w-8 pl-3 pr-0">
                          <input
                            type="checkbox"
                            aria-label={allSelected ? "Clear selection" : `Select all ${selectableIds.length} clients in this view`}
                            className="h-4 w-4 accent-primary cursor-pointer align-middle"
                            checked={allSelected}
                            ref={(el) => { if (el) el.indeterminate = someSelected; }}
                            disabled={selectableIds.length === 0}
                            onChange={() => setSelectedIds(allSelected ? new Set() : new Set(selectableIds))}
                          />
                        </TableHead>
                        <TableHead className="p-0 w-1" />
                        <SortableHead col="name" label="Client" active={sortCol} dir={sortDir} onSort={handleSort} className="pl-3" />
                        <SortableHead col="gci" label="Lifetime GCI" active={sortCol} dir={sortDir} onSort={handleSort} className="text-right" />
                        <SortableHead col="deals" label="Deals" active={sortCol} dir={sortDir} onSort={handleSort} className="text-right" />
                        <SortableHead col="avg" label="Avg / Deal" active={sortCol} dir={sortDir} onSort={handleSort} className="text-right" />
                        <SortableHead col="last" label="Last Deal" active={sortCol} dir={sortDir} onSort={handleSort} className="text-right" />
                        <TableHead className="text-xs font-medium text-muted-foreground uppercase tracking-wide whitespace-nowrap">
                          Status
                        </TableHead>
                        <SortableHead col="side" label="Side" active={sortCol} dir={sortDir} onSort={handleSort} className="pr-4" />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {clientsLoading ? (
                        Array.from({ length: 8 }).map((_, i) => (
                          <TableRow key={i} className="border-b border-border/20">
                            <TableCell className="w-8 pl-3 pr-0" />
                            <TableCell className="p-0"><div className="w-1 min-h-[46px] bg-border/30" /></TableCell>
                            <TableCell className="pl-3 pr-2 py-2.5">
                              <div className="flex items-center gap-1.5">
                                <div className="h-7 w-7 rounded-full bg-muted animate-pulse" />
                                <div className="h-4 w-28 bg-muted rounded animate-pulse" />
                              </div>
                            </TableCell>
                            <TableCell><div className="h-4 w-16 bg-muted rounded animate-pulse ml-auto" /></TableCell>
                            <TableCell><div className="h-4 w-8 bg-muted rounded animate-pulse ml-auto" /></TableCell>
                            <TableCell><div className="h-4 w-16 bg-muted rounded animate-pulse ml-auto" /></TableCell>
                            <TableCell><div className="h-4 w-16 bg-muted rounded animate-pulse ml-auto" /></TableCell>
                            <TableCell><div className="h-4 w-16 bg-muted rounded animate-pulse" /></TableCell>
                            <TableCell><div className="h-4 w-12 bg-muted rounded animate-pulse" /></TableCell>
                          </TableRow>
                        ))
                      ) : filtered.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={9} className="py-12 text-center text-muted-foreground">
                            No clients match your search.
                          </TableCell>
                        </TableRow>
                      ) : (
                        paginatedFiltered.map((group) => {
                          const badges      = computeAchievements(group, firstClassThreshold);
                          const side        = dominantSide(group.deals);
                          const sideStyle   = side ? SIDE_STYLES[side] : undefined;
                          const hasClientId = group.clientId !== null;
                          const client      = hasClientId ? clientById.get(group.clientId!) : null;
                          const sc          = client ? CLIENT_STATUS_COLORS[client.status] : null;
                          const isFirstClass = badges.some((b) => b.id === "first_class");
                          // sqrt-scaled magnitude so mid clients stay legible next to a whale;
                          // colour is §9.1 by value tier (gold value/avatar carry the First-Class
                          // top-revenue celebration separately).
                          const barPct      = magnitudePct(group.totalGCI, maxGCI);
                          const barColor    = isFirstClass ? SEMANTIC.strong : group.totalGCI > 0 ? SEMANTIC.onTrack : SEMANTIC.none;
                          // Cumulative-GCI trajectory for the name-cell hover card.
                          // Same close-month bucketing as the KPI strip, scoped to
                          // this client; needs ≥2 active months to draw a line.
                          const gciSpark        = buildClientGciSpark(group.deals);
                          const hasGciTrajectory = gciSpark.length >= 2;
                          // Same budget basis as the client panel (rewardBudgetBasisGci).
                          const budgetGCI    = rewardBudgetBasisGci(group.deals);
                          const rewardBudget = budgetGCI !== null && budgetGCI > 0 ? calcRewardBudget(budgetGCI, rewardGenerosity) : undefined;
                          return (
                            <TableRow
                              key={group.clientId ?? group.name}
                              className={cn(
                                "transition-colors border-b border-border/20 last:border-0",
                                hasClientId ? "hover:bg-muted/40 cursor-pointer" : "hover:bg-muted/20",
                              )}
                              onClick={() => { if (hasClientId) openDetailPanel(group.clientId!); }}
                            >
                              {/* Bulk selection */}
                              <TableCell className="w-8 pl-3 pr-0" onClick={(e) => e.stopPropagation()}>
                                {hasClientId && (
                                  <input
                                    type="checkbox"
                                    aria-label={`Select ${group.name}`}
                                    className="h-4 w-4 accent-primary cursor-pointer align-middle"
                                    checked={selectedIds.has(group.clientId!)}
                                    onChange={() => toggleSelected(group.clientId!)}
                                  />
                                )}
                              </TableCell>
                              {/* Recency accent strip */}
                              <TableCell className="p-0">
                                <div className={cn("w-1 min-h-[46px]", recencyAccent(group.lastDeal))} />
                              </TableCell>

                              {/* Name + contact info + achievement badges */}
                              <TableCell className="pl-3 pr-2 py-2.5">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <div
                                    className={cn(
                                      "h-7 w-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0",
                                      !isFirstClass && "bg-primary/10 text-primary",
                                    )}
                                    style={isFirstClass ? { background: "rgba(240,168,0,0.12)", color: GOLD, boxShadow: "inset 0 0 0 1.5px rgba(240,168,0,0.45)" } : undefined}
                                  >
                                    {group.name.charAt(0).toUpperCase()}
                                  </div>
                                  {group.dealCount === 0 && group.hasHouseholdActivity && (
                                    <span
                                      className="h-4 w-4 rounded-full bg-violet-500/15 text-violet-500 flex items-center justify-center shrink-0"
                                      title="Linked to an active client's deal(s)"
                                    >
                                      <Users className="h-2.5 w-2.5" />
                                    </span>
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                      <HoverCard openDelay={150} closeDelay={80}>
                                        <HoverCardTrigger asChild>
                                          <span className="font-medium text-foreground text-sm truncate max-w-[160px] underline-offset-2 decoration-dotted decoration-muted-foreground/40 hover:underline">
                                            {group.name}
                                          </span>
                                        </HoverCardTrigger>
                                        <HoverCardContent
                                          align="start"
                                          className="w-72"
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          <div className="space-y-2.5">
                                            <div className="flex items-baseline justify-between gap-3">
                                              <span className="truncate text-sm font-semibold text-foreground">
                                                {group.name}
                                              </span>
                                              <span className="shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground">
                                                GCI trajectory
                                              </span>
                                            </div>

                                            {hasGciTrajectory ? (
                                              <Sparkline
                                                data={gciSpark}
                                                color={SEMANTIC.strong}
                                                animate={false}
                                                ariaLabel={`Cumulative GCI trajectory for ${group.name}`}
                                              />
                                            ) : (
                                              <p className="py-1.5 text-xs text-muted-foreground">
                                                Not enough history to chart yet. Needs closed deals in two or more months.
                                              </p>
                                            )}

                                            <div className="flex items-center justify-between border-t border-border/60 pt-2">
                                              <div className="flex flex-col">
                                                <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                                                  Lifetime GCI
                                                </span>
                                                <span className="tabular-nums text-sm font-semibold" style={{ color: SEMANTIC.strong }}>
                                                  {fmtCurrency(group.totalGCI)}
                                                </span>
                                              </div>
                                              <div className="flex flex-col items-end">
                                                <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                                                  {group.dealCount === 1 ? "Deal" : "Deals"}
                                                </span>
                                                <span className="tabular-nums text-sm font-semibold text-foreground">
                                                  {group.dealCount}
                                                </span>
                                              </div>
                                            </div>
                                          </div>
                                        </HoverCardContent>
                                      </HoverCard>
                                      {/* Achievement badge icons — circular discs with hover tooltip */}
                                      {badges.length > 0 && (
                                        <span className="flex items-center gap-1.5 shrink-0">
                                          {badges.map((b) => (
                                            <AchievementBadgeIcon
                                              key={b.id}
                                              badge={b}
                                              size={17}
                                              rewardBudget={rewardBudget}
                                              generosity={rewardGenerosity}
                                            />
                                          ))}
                                        </span>
                                      )}
                                      {client?.tags?.[0] && (
                                        <Badge variant="outline" className="text-[9px] bg-slate-50 text-slate-600 border-slate-200 shrink-0 py-0 dark:bg-slate-800/60 dark:text-slate-300 dark:border-slate-700">
                                          {client.tags[0]}
                                        </Badge>
                                      )}
                                      {/* Engagement tier — only the top two tiers get a chip
                                          (cooling/dormant surface via decay alerts instead;
                                          keeps the row quiet per the sparkline lesson) */}
                                      {client && (() => {
                                        const tier = tierFromScore(Number(client.engagement_score ?? 0));
                                        if (tier !== "hot" && tier !== "ascending") return null;
                                        return (
                                          <span
                                            title="Engagement — auto-scored nightly from your logged activities"
                                            className={cn(
                                              "text-[9px] font-semibold rounded-full px-1.5 py-0 shrink-0 border",
                                              tier === "hot"
                                                ? "text-orange-700 bg-orange-50 border-orange-200"
                                                : "text-emerald-700 bg-emerald-50 border-emerald-200",
                                            )}
                                          >
                                            {tier === "hot" ? "Hot" : "Rising"}
                                          </span>
                                        );
                                      })()}
                                      {hasClientId && (overdueByClient.get(group.clientId!) ?? 0) > 0 && (
                                        <span className="text-[9px] font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-full px-1.5 py-0 shrink-0">
                                          {overdueByClient.get(group.clientId!)} overdue
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              </TableCell>

                              {/* Lifetime GCI + mini bar */}
                              <TableCell className="text-right py-2.5 pr-3">
                                <div className="flex flex-col items-end gap-0.5">
                                  <span
                                    className={cn("tabular-nums text-sm font-semibold", !isFirstClass && "text-foreground")}
                                    style={isFirstClass ? { color: GOLD } : undefined}
                                  >
                                    {fmtCurrency(group.totalGCI)}
                                  </span>
                                  <div className="h-1 w-14 bg-border/30 rounded-full overflow-hidden">
                                    <div
                                      className="h-full rounded-full transition-all"
                                      style={{ width: `${barPct}%`, background: barColor }}
                                    />
                                  </div>
                                </div>
                              </TableCell>

                              <TableCell className="text-right tabular-nums text-sm text-muted-foreground py-2.5">
                                {group.dealCount}
                              </TableCell>
                              <TableCell className="text-right tabular-nums text-sm text-muted-foreground py-2.5">
                                {fmtCurrency(group.avgDeal)}
                              </TableCell>

                              {/* Last Deal — coloured by recency */}
                              <TableCell className="text-right py-2.5">
                                {group.lastDeal ? (
                                  <span className={cn("text-sm whitespace-nowrap", recencyTextClass(group.lastDeal))}>
                                    {fmtMonthYear(group.lastDeal)}
                                  </span>
                                ) : (
                                  <span className="text-sm text-muted-foreground/40">—</span>
                                )}
                              </TableCell>

                              <TableCell className="py-2.5" onClick={(e) => e.stopPropagation()}>
                                {sc && client && (
                                  <div className="flex items-center gap-1.5">
                                    <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", sc.dot)} aria-hidden="true" />
                                    <select
                                      value={client.status}
                                      aria-label="Flight status"
                                      onChange={(e) => {
                                        e.stopPropagation();
                                        updateClientField(client.id, "status", e.target.value);
                                      }}
                                      className={cn(
                                        "text-[10px] font-semibold border rounded-full px-2 py-0.5 whitespace-nowrap appearance-none cursor-pointer bg-transparent focus:outline-none focus:ring-1 focus:ring-ring pr-5",
                                        sc.bg, sc.text, sc.border,
                                      )}
                                      style={{ backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`, backgroundRepeat: "no-repeat", backgroundPosition: "right 4px center" }}
                                    >
                                      {(Object.keys(CLIENT_STATUS_LABELS) as ClientStatus[]).map((s) => (
                                        <option key={s} value={s}>{CLIENT_STATUS_LABELS[s]}</option>
                                      ))}
                                    </select>
                                  </div>
                                )}
                              </TableCell>

                              <TableCell className="pr-4 py-2.5">
                                {sideStyle && (
                                  <span className={cn("text-[10px] font-semibold border rounded-full px-2.5 py-0.5 whitespace-nowrap", sideStyle.cls)}>
                                    {sideStyle.label}
                                  </span>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </div>
                {/* ── Pagination ── */}
                {totalPages > 1 && (
                  <div className="flex items-center justify-between px-4 py-3 border-t border-slate-200">
                    <span className="text-sm text-muted-foreground">
                      Showing {clientsPage * CLIENTS_PAGE_SIZE + 1}–{Math.min((clientsPage + 1) * CLIENTS_PAGE_SIZE, filtered.length)} of {filtered.length} clients
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => setClientsPage((p) => Math.max(0, p - 1))}
                        disabled={clientsPage === 0}
                        className="px-3 py-1.5 text-sm rounded-md border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        ← Previous
                      </button>
                      <span className="text-sm text-muted-foreground">
                        Page {clientsPage + 1} of {totalPages}
                      </span>
                      <button
                        onClick={() => setClientsPage((p) => Math.min(totalPages - 1, p + 1))}
                        disabled={clientsPage >= totalPages - 1}
                        className="px-3 py-1.5 text-sm rounded-md border border-slate-200 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        Next →
                      </button>
                    </div>
                  </div>
                )}
              </Card>
              </>
          )}
        </>
      )}

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* CRM TAB                                                            */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      {tab === "crm" && (
        <CrmDashboardTab
          clients={localClients}
          activities={localActivities}
          tasks={localTasks}
          records={localRecords}
          clientById={clientById}
          onLogActivity={logActivity}
          onAddTask={addTask}
          onCompleteTask={tickTask}
          onOpenDetailPanel={openDetailPanel}
        />
      )}

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* INSIGHTS TAB                                                       */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      {tab === "insights" && hasAnyData && (
        <InsightsTab
          clients={localClients}
          records={localRecords}
          activities={localActivities}
          grouped={grouped}
          totalGCI={totalGCI}
          sourceStats={sourceStats}
          topSource={topSource}
          listingAppointments={localListingAppointments}
          userId={userId}
        />
      )}

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* PORTFOLIO TAB                                                        */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      {tab === "portfolio" && (
        <>
          {!valuationResult || valuationResult.valuations.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-card py-16 px-4 text-center">
              <Briefcase className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm font-medium text-muted-foreground max-w-md">
                {!settings
                  ? "Complete onboarding to unlock portfolio valuations."
                  : "Import client records to see portfolio analysis."}
              </p>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Portfolio cockpit strip */}
              <CockpitStrip className="px-5 py-4">
                <div className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Portfolio
                </div>
                <div className="grid grid-cols-3 gap-5">
                  <CockpitStat
                    label="Total Portfolio LGV"
                    value={fmtCurrency(valuationResult.totalLGV)}
                    color={SEMANTIC.strong}
                    icon={<Gem className="h-3.5 w-3.5" />}
                    sub="forward-looking lifetime value"
                  />
                  <CockpitStat
                    label="Top 12% → GCI"
                    value={`${valuationResult.top12PctGCI}%`}
                    color={SEMANTIC.onTrack}
                    icon={<PieChart className="h-3.5 w-3.5" />}
                    sub="from top clients"
                  />
                  <CockpitStat
                    label="Portfolio Health"
                    value={<span className="text-xl">{valuationResult.portfolioHealth}</span>}
                    color={
                      valuationResult.portfolioHealth === "Concentrated"
                        ? SEMANTIC.watch
                        : valuationResult.portfolioHealth === "Balanced"
                        ? SEMANTIC.onTrack
                        : SEMANTIC.strong
                    }
                    icon={<Shield className="h-3.5 w-3.5" />}
                    sub={
                      valuationResult.portfolioHealth === "Concentrated"
                        ? "high dependency on few clients"
                        : valuationResult.portfolioHealth === "Balanced"
                        ? "moderate client spread"
                        : "well-distributed revenue"
                    }
                  />
                </div>
              </CockpitStrip>

              {/* Client valuation cards */}
              <div className="space-y-3">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Client valuations — sorted by composite score
                </p>
                {valuationResult.valuations.map((v, i) => (
                  <ValuationCard key={v.clientId ?? v.name} valuation={v} rank={i + 1} />
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* FLIGHT PLANS TAB                                                    */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      {tab === "flight_plans" && (
        <FlightPlansTab
          flightPlans={localFlightPlans}
          flightPlanSteps={localFlightPlanSteps}
          onSaveFlightPlan={handleSaveFlightPlan}
          onDeleteFlightPlan={handleDeleteFlightPlan}
          onToggleFlightPlan={handleToggleFlightPlan}
          onLoadDefaults={handleLoadDefaults}
        />
      )}

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* PIPELINE TAB                                                        */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      {tab === "pipeline" && (
        <PipelineTab
          clients={localClients}
          records={localRecords}
          activities={localActivities}
          listingAppointments={localListingAppointments}
        />
      )}

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* CLIENT DETAIL SHEET                                                */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      <Sheet open={detailPanelOpen} onOpenChange={(open: boolean) => {
        setDetailPanelOpen(open);
        if (!open) {
          setEditingField(null);
          setShowLogActivity(false);
          setShowAddTask(false);
          setLogDescription("");
          setLogDate(nowIso());
          setTaskTitle("");
          setTaskDueDate(todayIso());
          setTaskPriority("normal");
          setTaskNotes("");
        }
      }}>
        <SheetContent
          side="right"
          className="sm:max-w-[880px] w-full overflow-y-auto p-0 border-l-4"
          style={selectedClient ? { borderLeftColor: STATUS_EDGE_HEX[selectedClient.status] } : undefined}
        >
          {selectedClient && (
            <div className="flex flex-col">
              {/* ── Profile Header ───────────────────────────────────── */}
              <div className="bg-background">
                {/* Status gradient banner */}
                <div className={cn("h-20 w-full bg-gradient-to-r", STATUS_HEADER_GRADIENT[selectedClient.status])} />

                {/* Avatar + controls row */}
                <div className="px-5 -mt-9 flex items-end justify-between">
                  <div className={cn(
                    "h-16 w-16 rounded-2xl ring-4 ring-background shadow-lg flex items-center justify-center text-white text-2xl font-bold bg-gradient-to-br shrink-0",
                    STATUS_HEADER_GRADIENT[selectedClient.status],
                  )}>
                    {(profileDraft?.first_name || selectedClient.first_name || selectedClient.name).charAt(0).toUpperCase()}
                  </div>
                  <div className="flex items-center gap-2 pb-1">
                    <Select
                      value={selectedClient.status}
                      onValueChange={(v) => updateClientField(selectedClient.id, "status", v)}
                    >
                      <SelectTrigger className={cn("h-7 w-auto gap-1.5 rounded-full text-xs font-semibold border px-3", CLIENT_STATUS_COLORS[selectedClient.status].bg, CLIENT_STATUS_COLORS[selectedClient.status].text, CLIENT_STATUS_COLORS[selectedClient.status].border)}>
                        <span className={cn("h-2 w-2 rounded-full", CLIENT_STATUS_COLORS[selectedClient.status].dot)} />
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(CLIENT_STATUS_LABELS) as ClientStatus[]).map((s) => (
                          <SelectItem key={s} value={s}>
                            <span className="inline-flex items-center gap-1.5">
                              <span className={cn("h-2 w-2 rounded-full", CLIENT_STATUS_COLORS[s].dot)} />
                              {CLIENT_STATUS_LABELS[s]}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 text-muted-foreground">
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {selectedClient.archived_at ? (
                          <DropdownMenuItem className="gap-2" onSelect={() => handleRestoreClient(selectedClient.id)}>
                            <RotateCcw className="h-4 w-4" />
                            Restore Client
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem className="gap-2" onSelect={() => { setArchiveReason("deceased"); setArchiveDialogOpen(true); }}>
                            <Archive className="h-4 w-4" />
                            Move to Hangar…
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem className="gap-2 text-destructive focus:text-destructive" onSelect={() => setDeleteDialogOpen(true)}>
                          Delete Forever…
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>

                {/* Scheduled-stage future-intent inputs — surface a date picker
                    + free-text phrase only when the client is in the Scheduled
                    stage. Without these, scheduled_for / scheduled_phrase are
                    write-only data with no engine to surface them. */}
                {selectedClient.status === "scheduled" && (
                  <div className="rounded-lg border border-cyan-200 bg-cyan-50/40 p-3 mt-3 space-y-2">
                    <p className="text-[11px] font-medium text-cyan-900">
                      When are they planning to act?
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label className="text-[10px] text-muted-foreground" htmlFor="scheduled-for-input">
                          Target date
                        </label>
                        <input
                          id="scheduled-for-input"
                          type="date"
                          value={selectedClient.scheduled_for ?? ""}
                          onChange={(e) =>
                            updateClientField(
                              selectedClient.id,
                              "scheduled_for",
                              e.target.value || null,
                            )
                          }
                          className="h-7 w-full text-xs rounded-md border border-input bg-background px-2 focus:outline-none focus:ring-1 focus:ring-ring"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[10px] text-muted-foreground" htmlFor="scheduled-phrase-input">
                          Or timing phrase
                        </label>
                        <input
                          // key forces remount when switching between clients so
                          // defaultValue picks up the newly-selected client's value.
                          // Without it, switching from Client A→B (both Scheduled)
                          // leaves Client A's typed phrase in the input, and the
                          // next blur saves A's value onto B.
                          key={selectedClient.id}
                          id="scheduled-phrase-input"
                          type="text"
                          placeholder="e.g. spring 2026"
                          defaultValue={selectedClient.scheduled_phrase ?? ""}
                          onBlur={(e) => {
                            const v = e.target.value.trim();
                            if (v !== (selectedClient.scheduled_phrase ?? "")) {
                              updateClientField(
                                selectedClient.id,
                                "scheduled_phrase",
                                v || null,
                              );
                            }
                          }}
                          className="h-7 w-full text-xs rounded-md border border-input bg-background px-2 focus:outline-none focus:ring-1 focus:ring-ring"
                        />
                      </div>
                    </div>
                    <p className="text-[10px] text-muted-foreground">
                      Setting one of these surfaces them in Flight Control as the date approaches.
                    </p>
                  </div>
                )}

                {/* Name + save */}
                <div className="px-5 pt-3 pb-4 border-b border-border/60 space-y-3">
                  <SheetHeader className="p-0">
                    {/* Screen readers announce the profile by name (the visible name is in the inputs). */}
                    <SheetTitle className="sr-only">{selectedClient.name}</SheetTitle>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-0.5">
                        <label className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">First Name</label>
                        <Input
                          value={profileDraft?.first_name ?? ""}
                          onChange={(e) => setProfileDraft((d) => d ? { ...d, first_name: e.target.value } : d)}
                          placeholder="First name"
                          maxLength={FIELD_LIMITS.clientName}
                          className="h-9 text-base font-semibold"
                        />
                      </div>
                      <div className="space-y-0.5">
                        <label className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Last Name</label>
                        <Input
                          value={profileDraft?.last_name ?? ""}
                          onChange={(e) => setProfileDraft((d) => d ? { ...d, last_name: e.target.value } : d)}
                          placeholder="Last name"
                          maxLength={FIELD_LIMITS.clientName}
                          className="h-9 text-base font-semibold"
                        />
                      </div>
                    </div>

                    {/* Badges + meta */}
                    <div className="flex items-center justify-between">
                      <div className="flex flex-wrap items-center gap-2">
                        {selectedClientBadges.length > 0 && selectedClientBadges.map((b) => (
                          <AchievementBadgeIcon
                            key={b.id}
                            badge={b}
                            size={24}
                            showLabel
                            rewardBudget={selectedClientRewardBudget}
                            generosity={rewardGenerosity}
                          />
                        ))}
                        {selectedClient.last_contact_at && (
                          <span className="text-[11px] text-muted-foreground">
                            Last contact: {relativeDate(selectedClient.last_contact_at)}
                          </span>
                        )}
                      </div>
                      <Button
                        size="sm"
                        onClick={handleSaveProfile}
                        disabled={profileSaving || !profileDraft || (
                          profileDraft.first_name === (selectedClient.first_name ?? "") &&
                          profileDraft.last_name  === (selectedClient.last_name  ?? "")
                        )}
                        className="h-7 gap-1.5 text-xs shrink-0"
                      >
                        {profileSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                        Save
                      </Button>
                    </div>
                  </SheetHeader>

                  {/* Quick actions: reach them, log it, or put them on the Checklist */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedClient.phone && (
                      <>
                        <Button asChild variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
                          <a href={`tel:${selectedClient.phone}`}><Phone className="h-3.5 w-3.5" />Call</a>
                        </Button>
                        <Button asChild variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
                          <a href={`sms:${selectedClient.phone}`}><MessageSquare className="h-3.5 w-3.5" />Text</a>
                        </Button>
                      </>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1.5 text-xs"
                      onClick={() => {
                        setPanelTab("activity");
                        setShowLogActivity(true);
                        setLogActivityClientId(selectedClient.id);
                        setShowAddTask(false);
                      }}
                    >
                      <Activity className="h-3.5 w-3.5" />
                      Log activity
                    </Button>
                    <AddToChecklistButton
                      key={`${selectedClient.id}:${clientTasks.length > 0}`}
                      clientId={selectedClient.id}
                      clientName={selectedClient.name}
                      onList={clientTasks.length > 0}
                      onAdded={(task) => setLocalTasks((prev) => [...prev, task])}
                      className="h-7 text-xs"
                    />
                  </div>

                  {/* Flight Status Strip */}
                  <FlightStatusStrip current={selectedClient.status} />
                </div>
              </div>

              {/* ── Tabs: pinned while the panel scrolls ─────────────────── */}
              <div
                role="tablist"
                aria-label="Client profile"
                className="sticky top-0 z-10 flex border-b border-border/60 bg-background px-2"
              >
                {PROFILE_TABS.map((t) => {
                  const count = t.id === "activity" ? clientTasks.length
                              : t.id === "deals"    ? (selectedClientGroup?.dealCount ?? 0) // collapsed deals don't count (#293)
                              : 0;
                  const active = panelTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      id={`profile-tab-${t.id}`}
                      aria-selected={active}
                      aria-controls={`profile-panel-${t.id}`}
                      onClick={(e) => {
                        setPanelTab(t.id);
                        // Scrolled past the header? Start the new tab at its top,
                        // just under the pinned bar.
                        const bar = e.currentTarget.parentElement;
                        const header = bar?.previousElementSibling as HTMLElement | null;
                        const scroller = bar?.closest<HTMLElement>('[data-slot="sheet-content"]');
                        if (scroller && header && scroller.scrollTop > header.offsetHeight) {
                          scroller.scrollTop = header.offsetHeight;
                        }
                      }}
                      className={cn(
                        "flex-1 inline-flex items-center justify-center gap-1.5 border-b-2 px-1 py-2.5 text-xs sm:text-sm font-medium transition-colors",
                        active
                          ? "border-primary text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {t.label}
                      {count > 0 && (
                        <span className={cn(
                          "rounded-full px-1.5 text-[10px] font-semibold tabular-nums",
                          active ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground",
                        )}>
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>


              {/* ── Body: one tab at a time ──────────────────────────────
                  Panels stay mounted (hidden, not unmounted) so drafts,
                  open forms and fetched history survive a tab switch. */}
              <div className="px-4 py-4">
                <div role="tabpanel" id="profile-panel-overview" aria-labelledby="profile-tab-overview" hidden={panelTab !== "overview"} className="space-y-3">
                    {/* Client instrument strip — lifetime value at a glance, in the
                        same dark-cockpit shell as the dashboard + CRM-tab headers. */}
                    {(() => {
                      const lifetimeGci = selectedClientGroup?.totalGCI ?? 0;
                      const dealCount   = selectedClientGroup?.dealCount ?? 0;
                      return (
                        <CockpitStrip animate={false} className="px-4 py-3">
                          <div className="grid grid-cols-3 gap-3">
                            <CockpitStat
                              label="Lifetime GCI"
                              value={fmtCompact(lifetimeGci)}
                              color={lifetimeGci > 0 ? SEMANTIC.strong : "#F8FAFC"}
                              icon={<DollarSign className="h-3.5 w-3.5" />}
                            />
                            <CockpitStat
                              label="Deals"
                              value={dealCount}
                              color={dealCount > 0 ? SEMANTIC.onTrack : "#F8FAFC"}
                              icon={<Layers className="h-3.5 w-3.5" />}
                            />
                            <CockpitStat
                              label="Last Contact"
                              value={selectedClient.last_contact_at ? relativeDate(selectedClient.last_contact_at) : "—"}
                              color="#F8FAFC"
                              icon={<Clock className="h-3.5 w-3.5" />}
                            />
                          </div>
                        </CockpitStrip>
                      );
                    })()}

                    {/* Contact info section */}
                    <div className={CRM_SECTION_CARD}>
                      <h3 className={CRM_SECTION_HEADER}>
                        <div className={CRM_SECTION_ICON_CHIP}>
                          <Phone className="h-3 w-3" />
                        </div>
                        Contact Information
                      </h3>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <div className="flex items-center gap-1 mb-0.5">
                            <Select
                              value={selectedClient.phone_type ?? "mobile"}
                              onValueChange={(v) => updateClientField(selectedClient.id, "phone_type", v)}
                            >
                              <SelectTrigger className="h-4 text-[10px] text-muted-foreground border-0 bg-transparent p-0 w-auto gap-0.5 shadow-none hover:text-foreground">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {(Object.entries(PHONE_TYPE_LABELS) as [PhoneType, string][]).map(([k, label]) => (
                                  <SelectItem key={k} value={k} className="text-xs">{label}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <span className="text-[10px] text-muted-foreground">Phone</span>
                          </div>
                          <InlineEdit
                            value={selectedClient.phone ?? ""}
                            onSave={(v) => updateClientField(selectedClient.id, "phone", v || null)}
                            placeholder="Add phone…"
                          />
                        </div>
                        <InlineEdit
                          label="Email"
                          value={selectedClient.email ?? ""}
                          onSave={(v) => updateClientField(selectedClient.id, "email", v || null)}
                          placeholder="Add email…"
                        />
                        <div>
                          <div className="flex items-center gap-1 mb-0.5">
                            <Select
                              value={selectedClient.secondary_phone_type ?? "mobile"}
                              onValueChange={(v) => updateClientField(selectedClient.id, "secondary_phone_type", v)}
                            >
                              <SelectTrigger className="h-4 text-[10px] text-muted-foreground border-0 bg-transparent p-0 w-auto gap-0.5 shadow-none hover:text-foreground">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {(Object.entries(PHONE_TYPE_LABELS) as [PhoneType, string][]).map(([k, label]) => (
                                  <SelectItem key={k} value={k} className="text-xs">{label}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <span className="text-[10px] text-muted-foreground">Phone</span>
                          </div>
                          <InlineEdit
                            value={selectedClient.secondary_phone ?? ""}
                            onSave={(v) => updateClientField(selectedClient.id, "secondary_phone", v || null)}
                            placeholder="Add secondary phone…"
                          />
                        </div>
                        <InlineEdit
                          label="Secondary Email"
                          value={selectedClient.secondary_email ?? ""}
                          onSave={(v) => updateClientField(selectedClient.id, "secondary_email", v || null)}
                          placeholder="Add secondary email…"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <InlineEdit
                          label="Birthday"
                          value={selectedClient.birthdate ?? ""}
                          type="date"
                          format={formatBirthdate}
                          onSave={(v) => updateClientField(selectedClient.id, "birthdate", v || null)}
                          placeholder="Add birthday…"
                        />
                      </div>
                      <PersonGroupPicker
                        clientId={selectedClient.id}
                        circle={selectedClient.personal_circle}
                        isClient={selectedClient.is_client === true}
                        onSaved={(labels) => setLocalClients((prev) => prev.map((c) => (c.id === selectedClient.id ? { ...c, ...labels } : c)))}
                      />
                      <div className="flex items-center gap-3">
                        <div className="flex-1">
                          <span className="text-[10px] text-muted-foreground block mb-1">Preferred Contact</span>
                          <div className="flex gap-1">
                            {(["phone", "email", "text"] as PreferredContact[]).map((pc) => (
                              <button
                                key={pc}
                                onClick={() => updateClientField(selectedClient.id, "preferred_contact", pc)}
                                className={cn(
                                  "rounded-full px-2.5 py-0.5 text-[10px] font-semibold border transition-colors",
                                  selectedClient.preferred_contact === pc
                                    ? "bg-primary text-primary-foreground border-primary"
                                    : "bg-card text-muted-foreground border-border hover:border-primary/40",
                                )}
                              >
                                {PREFERRED_CONTACT_LABELS[pc]}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="flex-1">
                          <span className="text-[10px] text-muted-foreground block mb-1">AI Message Tone</span>
                          <div className="flex gap-1">
                            {(["casual", "friendly", "professional", "formal"] as CommunicationTone[]).map((tone) => (
                              <button
                                key={tone}
                                onClick={() => updateClientField(selectedClient.id, "communication_tone", tone)}
                                title={COMMUNICATION_TONE_DESCRIPTIONS[tone]}
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[10px] font-semibold border transition-colors",
                                  selectedClient.communication_tone === tone
                                    ? "bg-violet-600 text-white border-violet-600"
                                    : "bg-card text-muted-foreground border-border hover:border-violet-400/40",
                                )}
                              >
                                {COMMUNICATION_TONE_LABELS[tone]}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Consent (CASL consent ledger, 00183) */}
                    <ClientConsentSection key={selectedClient.id} clientId={selectedClient.id} clientName={selectedClient.name} />

                    {/* Address */}
                    {(() => {
                      const addrLabels = getCountryLabels(selectedClient.country ?? "Canada");
                      return (
                        <div className={CRM_SECTION_CARD}>
                          <h3 className={CRM_SECTION_HEADER}>
                            <div className={CRM_SECTION_ICON_CHIP}>
                              <MapPin className="h-3 w-3" />
                            </div>
                            Address
                          </h3>
                          <div className="grid grid-cols-1 gap-2">
                            <InlineEdit
                              label="Street Address"
                              value={selectedClient.street_address ?? ""}
                              onSave={(v) => updateClientField(selectedClient.id, "street_address", v || null)}
                              placeholder="Add street address…"
                            />
                            <InlineEdit
                              label="Unit / Suite"
                              value={selectedClient.unit_number ?? ""}
                              onSave={(v) => updateClientField(selectedClient.id, "unit_number", v || null)}
                              placeholder="Apt, Suite, Unit…"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-3">
                            <InlineEdit
                              label="City"
                              value={selectedClient.city ?? ""}
                              onSave={(v) => updateClientField(selectedClient.id, "city", v || null)}
                              placeholder="Add city…"
                            />
                            <InlineEdit
                              label={addrLabels.provinceLabel}
                              value={selectedClient.province_region ?? ""}
                              onSave={(v) => updateClientField(selectedClient.id, "province_region", v || null)}
                              placeholder={`Add ${addrLabels.provinceLabel.toLowerCase()}…`}
                            />
                            <InlineEdit
                              label={addrLabels.postalLabel}
                              value={selectedClient.postal_code ?? ""}
                              onSave={(v) => updateClientField(selectedClient.id, "postal_code", v || null)}
                              placeholder={addrLabels.postalPlaceholder || addrLabels.postalLabel}
                            />
                            <InlineEdit
                              label="Country"
                              value={selectedClient.country ?? "Canada"}
                              onSave={(v) => updateClientField(selectedClient.id, "country", v || "Canada")}
                              placeholder="Canada"
                            />
                          </div>
                        </div>
                      );
                    })()}

                    {/* Details */}
                    <div className={CRM_SECTION_CARD}>
                      <h3 className={CRM_SECTION_HEADER}>
                        <div className={CRM_SECTION_ICON_CHIP}>
                          <FileText className="h-3 w-3" />
                        </div>
                        Details
                      </h3>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <span className="text-[10px] text-muted-foreground block mb-1">Property Interest</span>
                          <div className="flex items-center gap-1.5">
                            <Select
                              value={selectedClient.property_interest_type ?? "budget"}
                              onValueChange={(v) => updateClientField(selectedClient.id, "property_interest_type", v)}
                            >
                              <SelectTrigger className="h-7 w-24 text-[10px]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="budget">Budget</SelectItem>
                                <SelectItem value="listing">Listing</SelectItem>
                              </SelectContent>
                            </Select>
                            <Input
                              type="number"
                              placeholder="$"
                              value={selectedClient.property_interest ?? ""}
                              onChange={(e) => updateClientField(selectedClient.id, "property_interest", e.target.value ? Number(e.target.value) : null)}
                              className="h-7 text-xs flex-1"
                            />
                          </div>
                        </div>
                        <div>
                          <span className="text-[10px] text-muted-foreground block mb-1">Timeframe</span>
                          <Select
                            value={selectedClient.timeframe ?? "unknown"}
                            onValueChange={(v) => updateClientField(selectedClient.id, "timeframe", v === "unknown" ? null : v)}
                          >
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(Object.entries(CLIENT_TIMEFRAME_LABELS) as [ClientTimeframe, string][]).map(([k, label]) => (
                                <SelectItem key={k} value={k}>{label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <span className="text-[10px] text-muted-foreground block mb-1">Lead Source</span>
                          <Select
                            value={selectedClient.lead_source ?? "__none__"}
                            onValueChange={(v) => updateClientField(selectedClient.id, "lead_source", v === "__none__" ? null : v)}
                          >
                            <SelectTrigger className="h-7 text-xs w-full">
                              <SelectValue placeholder="Select source…" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="__none__" className="text-muted-foreground text-xs italic">
                                — Not set —
                              </SelectItem>
                              {LEAD_SOURCE_GROUPS.map((group) => (
                                <SelectGroup key={group.label}>
                                  <SelectLabel className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70 px-2 py-1">
                                    {group.label}
                                  </SelectLabel>
                                  {group.options.map((src) => (
                                    <SelectItem key={src} value={src} className="text-xs pl-4">
                                      {src}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {/* Buyer Profile — pre-approval, financing, target close */}
                        <div>
                          <span className="text-[10px] text-muted-foreground block mb-1">Pre-Approved</span>
                          <Select
                            value={selectedClient.buyer_pre_approved ? "yes" : "no"}
                            onValueChange={(v) => updateClientField(selectedClient.id, "buyer_pre_approved", v === "yes")}
                          >
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="no">No</SelectItem>
                              <SelectItem value="yes">Yes</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <span className="text-[10px] text-muted-foreground block mb-1">Financing</span>
                          <Select
                            value={selectedClient.buyer_financing_type ?? "unknown"}
                            onValueChange={(v) => updateClientField(selectedClient.id, "buyer_financing_type", v === "unknown" ? null : v)}
                          >
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(Object.keys(BUYER_FINANCING_LABELS) as BuyerFinancingType[]).map((k) => (
                                <SelectItem key={k} value={k} className="text-xs">{BUYER_FINANCING_LABELS[k]}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {selectedClient.buyer_pre_approved && (
                          <div>
                            <span className="text-[10px] text-muted-foreground block mb-1">Pre-Approval Amount</span>
                            <Input
                              type="number"
                              placeholder="$"
                              value={selectedClient.buyer_pre_approval_amount ?? ""}
                              onChange={(e) => updateClientField(selectedClient.id, "buyer_pre_approval_amount", e.target.value ? Number(e.target.value) : null)}
                              className="h-7 text-xs"
                            />
                          </div>
                        )}
                        <InlineEdit
                          label="Search Area"
                          value={selectedClient.buyer_target_area ?? ""}
                          onSave={(v) => updateClientField(selectedClient.id, "buyer_target_area", v || null)}
                          placeholder="Where are they looking?"
                        />
                        <InlineEdit
                          label="Target Close Date"
                          value={selectedClient.buyer_target_close_date ?? ""}
                          type="date"
                          onSave={(v) => updateClientField(selectedClient.id, "buyer_target_close_date", v || null)}
                          placeholder="Expected close…"
                        />
                      </div>
                      {/* Tags */}
                      <div className="col-span-2">
                        <span className="text-[10px] text-muted-foreground block mb-1.5">Tags</span>
                        <TagPicker
                          value={selectedClient.tags ?? []}
                          onChange={(tags) => updateClientField(selectedClient.id, "tags", tags)}
                        />
                      </div>
                    </div>

                    {/* Mortgage Estimate — only for buyer clients with a budget set */}
                    {selectedClient.property_interest_type === "budget" &&
                      selectedClient.property_interest &&
                      selectedClient.property_interest > 0 && (
                        <MortgageEstimateSection price={selectedClient.property_interest} />
                      )}

                    {/* Relationships */}
                    <div className={CRM_SECTION_CARD}>
                      <div className="flex items-center justify-between">
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <Link2 className="h-3 w-3" />
                          </div>
                          Relationships
                        </h3>
                        <div className="flex gap-1">
                          {/* Quick referral button — "this client referred someone" */}
                          <Button
                            variant="outline"
                            size="sm"
                            className="gap-1 h-6 text-[10px] text-violet-400 border-violet-400/40 hover:border-violet-400/70 hover:text-violet-300"
                            onClick={() => {
                              setLinkRelType("referrer");
                              setLinkRelOpen(true);
                              setLinkRelSearch("");
                            }}
                          >
                            <GitBranch className="h-3 w-3" />
                            Referral
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="gap-1 h-6 text-[10px]"
                            onClick={() => {
                              setLinkRelType("spouse");
                              setLinkRelOpen((v) => !v);
                              setLinkRelSearch("");
                            }}
                          >
                            <Link2 className="h-3 w-3" />
                            Link
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="gap-1 h-6 text-[10px] text-emerald-500 border-emerald-400/40 hover:border-emerald-400/70 hover:text-emerald-400"
                            onClick={() => {
                              setAddSpouseOpen((v) => !v);
                              setSpouseName("");
                            }}
                          >
                            <UserPlus className="h-3 w-3" />
                            Add Spouse
                          </Button>
                        </div>
                      </div>

                      {linkRelOpen && (
                        <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-2">
                          {linkRelType === "referrer" && (
                            <p className="text-[10px] text-violet-500 font-medium leading-tight">
                              Who did {selectedClient.name.split(" ")[0]} refer to you? Select them below.
                            </p>
                          )}
                          <Input
                            autoFocus
                            placeholder={linkRelType === "referrer" ? `Search for client ${selectedClient.name.split(" ")[0]} referred…` : "Search clients…"}
                            value={linkRelSearch}
                            onChange={(e) => setLinkRelSearch(e.target.value)}
                            className="h-7 text-xs"
                          />
                          <Select value={linkRelType} onValueChange={(v) => setLinkRelType(v as RelationshipType)}>
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(Object.entries(RELATIONSHIP_TYPE_LABELS) as [RelationshipType, string][]).map(([k, label]) => (
                                <SelectItem key={k} value={k}>{label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {linkCandidates.length > 0 && (
                            <div className="border border-border rounded-lg bg-background overflow-hidden">
                              {linkCandidates.map((c) => (
                                <button
                                  key={c.id}
                                  className="w-full text-left px-3 py-1.5 text-xs hover:bg-muted transition-colors"
                                  onClick={async () => {
                                    await addRelationship(selectedClient.id, c.id, linkRelType);
                                    setLinkRelOpen(false);
                                    setLinkRelSearch("");
                                  }}
                                >
                                  {c.name}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {addSpouseOpen && (
                        <div className="rounded-xl border border-emerald-200/60 bg-emerald-50/30 p-3 space-y-2">
                          <p className="text-[10px] text-emerald-600 font-medium leading-tight">
                            Enter the spouse/partner&apos;s full name. Address and shared details will be copied from {selectedClient.name.split(" ")[0]}&apos;s profile.
                          </p>
                          <div className="flex gap-2">
                            <Input
                              autoFocus
                              placeholder="Full name (e.g. Sarah Smith)"
                              value={spouseName}
                              onChange={(e) => setSpouseName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && spouseName.trim()) handleAddSpouse(spouseName.trim());
                                if (e.key === "Escape") { setAddSpouseOpen(false); setSpouseName(""); }
                              }}
                              className="h-7 text-xs flex-1"
                            />
                            <Button
                              size="sm"
                              className="h-7 text-xs gap-1"
                              disabled={!spouseName.trim() || spouseSaving}
                              onClick={() => handleAddSpouse(spouseName.trim())}
                            >
                              {spouseSaving ? "Creating…" : "Create & Link"}
                            </Button>
                          </div>
                        </div>
                      )}

                      {clientRelationships.length === 0 ? (
                        <div className="py-2 text-center space-y-1">
                          <p className="text-xs text-muted-foreground">No linked clients.</p>
                          <p className="text-[10px] text-muted-foreground/60">
                            Use <span className="font-medium text-violet-400">Referral</span> to track who this client referred to you,
                            or <span className="font-medium">Link</span> for family connections.
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-1">
                          {clientRelationships.map((rel) => {
                            const otherId = rel.client_id_a === selectedClient.id ? rel.client_id_b : rel.client_id_a;
                            const other = clientById.get(otherId);
                            if (!other) return null;
                            const isReferral = rel.relationship_type === "referred" || rel.relationship_type === "referrer";

                            // Determine referral direction relative to the current client
                            // "referrer" type: client_id_a referred client_id_b
                            let referralLabel = "";
                            if (isReferral) {
                              const currentIsA = rel.client_id_a === selectedClient.id;
                              if (rel.relationship_type === "referrer") {
                                // A referred B
                                referralLabel = currentIsA
                                  ? `Referred ${other.name.split(" ")[0]} to you`
                                  : `Referred to you by ${other.name.split(" ")[0]}`;
                              } else {
                                // Legacy "referred" type — A was referred by B (old logic)
                                referralLabel = currentIsA
                                  ? `Referred by ${other.name.split(" ")[0]}`
                                  : `Referred ${other.name.split(" ")[0]}`;
                              }
                            }

                            // Household primary: rel.primary_client_id if set, else
                            // whichever side already holds deal history (same rule
                            // the 00164 backfill migration uses). The UI never
                            // re-derives the alphabetical tie-break itself.
                            const isHouseholdType = rel.relationship_type === "spouse" || rel.relationship_type === "partner";
                            let showMakePrimaryFor: string | null = null;
                            if (isHouseholdType) {
                              const aHoldsRecords = localRecords.some((r) => r.client_id === rel.client_id_a);
                              const bHoldsRecords = localRecords.some((r) => r.client_id === rel.client_id_b);
                              const currentPrimaryId =
                                rel.primary_client_id ??
                                (aHoldsRecords ? rel.client_id_a : bHoldsRecords ? rel.client_id_b : null);
                              if (currentPrimaryId !== null && currentPrimaryId !== other.id) {
                                showMakePrimaryFor = other.id;
                              }
                            }

                            return (
                              <div
                                key={rel.id}
                                className={cn(
                                  "group flex items-center gap-2 py-1.5 px-2 rounded-lg hover:bg-muted/30 transition-colors cursor-pointer",
                                  isReferral && "bg-violet-500/5 hover:bg-violet-500/10",
                                )}
                                onClick={() => openDetailPanel(otherId)}
                              >
                                <div className={cn(
                                  "h-7 w-7 rounded-full flex items-center justify-center text-xs font-semibold shrink-0",
                                  isReferral ? "bg-violet-500/15 text-violet-400" : "bg-primary/10 text-primary",
                                )}>
                                  {isReferral
                                    ? <GitBranch className="h-3.5 w-3.5" />
                                    : other.name.charAt(0).toUpperCase()}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <span className="text-sm font-medium text-foreground truncate block">{other.name}</span>
                                  {isReferral && (
                                    <span className="text-[10px] text-violet-400/80 leading-none">
                                      {referralLabel}
                                    </span>
                                  )}
                                  {!isReferral && (
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-[10px] text-muted-foreground/60 leading-none">
                                        {RELATIONSHIP_TYPE_LABELS[rel.relationship_type as RelationshipType] ?? rel.relationship_type}
                                      </span>
                                      {showMakePrimaryFor && (
                                        <button
                                          className="text-[9px] text-primary/70 hover:text-primary underline-offset-2 hover:underline leading-none"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleSetPrimary(rel.id, showMakePrimaryFor!);
                                          }}
                                        >
                                          Make primary
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                                <button
                                  className="opacity-0 group-hover:opacity-100 transition-opacity h-5 w-5 rounded-full flex items-center justify-center hover:bg-destructive/10 text-muted-foreground/40 hover:text-destructive shrink-0"
                                  title="Remove relationship"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    removeRelationship(rel.id);
                                  }}
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                </div>

                <div role="tabpanel" id="profile-panel-activity" aria-labelledby="profile-tab-activity" hidden={panelTab !== "activity"} className="space-y-3">
                    {/* Tasks section */}
                    <div className={CRM_SECTION_CARD}>
                      <div className="flex items-center justify-between">
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <ListTodo className="h-3 w-3" />
                          </div>
                          Checklist
                        </h3>
                        <Button
                          variant="outline"
                          size="sm"
                          className="gap-1 h-6 text-[10px]"
                          onClick={() => {
                            setShowAddTask((v) => !v);
                            setAddTaskClientId(selectedClient.id);
                            setShowLogActivity(false);
                          }}
                        >
                          <Plus className="h-3 w-3" />
                          Add item
                        </Button>
                      </div>

                      {showAddTask && (
                        <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-3">
                          <div className="space-y-1">
                            <Label className="text-xs">Title</Label>
                            <Input placeholder="e.g. Send market update" value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} className="h-8 text-sm" />
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <Label className="text-xs">Due date</Label>
                              <Input type="date" value={taskDueDate} onChange={(e) => setTaskDueDate(e.target.value)} className="h-8 text-sm" />
                            </div>
                            <div className="space-y-1">
                              <Label className="text-xs">Priority</Label>
                              <Select value={taskPriority} onValueChange={(v) => setTaskPriority(v as TaskPriority)}>
                                <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="low">Low</SelectItem>
                                  <SelectItem value="normal">Normal</SelectItem>
                                  <SelectItem value="high">High</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          </div>
                          <div className="space-y-1">
                            <Label className="text-xs">Notes (optional)</Label>
                            <Textarea placeholder="Any notes…" value={taskNotes} onChange={(e) => setTaskNotes(e.target.value)} rows={2} className="text-sm resize-none" />
                          </div>
                          <div className="flex gap-2">
                            <Button size="sm" disabled={!taskTitle.trim() || taskSaving} onClick={handleAddTask} className="h-7 text-xs">{taskSaving ? "Saving…" : "Save"}</Button>
                            <Button size="sm" variant="ghost" onClick={() => setShowAddTask(false)} className="h-7 text-xs">Cancel</Button>
                          </div>
                        </div>
                      )}

                      {clientTasks.length === 0 ? (
                        <p className="text-xs text-muted-foreground py-3 text-center">Nothing on your checklist for this client.</p>
                      ) : (
                        <div className="space-y-1">
                          {clientTasks.map((task) => {
                            const isOverdue = task.due_date < todayIso();
                            return (
                              <div key={task.id} className="flex items-start gap-2.5 py-2 px-1 rounded-lg hover:bg-muted/30 transition-colors">
                                <button onClick={() => setTickingTask(task)} className="mt-0.5 text-muted-foreground hover:text-emerald-600 transition-colors shrink-0" title="Tick off" aria-label={`Tick off "${task.title}"`}>
                                  <Square className="h-4 w-4" />
                                </button>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className={cn("text-[10px] font-semibold border rounded-full px-2.5 py-0.5 shrink-0", PRIORITY_STYLES[task.priority])}>{task.priority}</span>
                                    <span className="text-sm font-medium text-foreground truncate">{task.title}</span>
                                  </div>
                                  <span className={cn("text-xs mt-0.5", isOverdue ? "text-red-600 font-medium" : "text-muted-foreground")}>{isOverdue ? "Overdue · " : ""}{fmtDate(task.due_date)}</span>
                                  {task.notes && <p className="text-[11px] text-muted-foreground mt-0.5 truncate">{task.notes}</p>}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Activity section */}
                    <div className={CRM_SECTION_CARD}>
                      <div className="flex items-center justify-between">
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <Activity className="h-3 w-3" />
                          </div>
                          Activity
                        </h3>
                        <Button
                          variant="outline"
                          size="sm"
                          className="gap-1 h-6 text-[10px]"
                          onClick={() => {
                            setShowLogActivity((v) => !v);
                            setLogActivityClientId(selectedClient.id);
                            setShowAddTask(false);
                          }}
                        >
                          <Plus className="h-3 w-3" />
                          Log activity
                        </Button>
                      </div>

                      {showLogActivity && (
                        <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-3">
                          <div className="space-y-1">
                            <Label className="text-xs">Type</Label>
                            <Select value={logType} onValueChange={(v) => setLogType(v as ActivityType)}>
                              <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                {(Object.keys(ACTIVITY_TYPE_LABELS) as ActivityType[]).map((t) => (
                                  <SelectItem key={t} value={t}>{ACTIVITY_TYPE_ICONS[t]} {ACTIVITY_TYPE_LABELS[t]}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            {logType === "note" && (
                              <p className="text-[11px] text-muted-foreground">
                                Notes don&apos;t count as contact. Log a call, text, email or meeting if you spoke with them.
                              </p>
                            )}
                          </div>
                          <div className="space-y-1">
                            <Label className="text-xs">Description</Label>
                            <Textarea placeholder="Optional — leave blank to use activity type as description" value={logDescription} onChange={(e) => setLogDescription(e.target.value)} rows={2} className="text-sm resize-none" />
                          </div>
                          <div className="space-y-1">
                            <Label className="text-xs">Date & time</Label>
                            <Input type="datetime-local" value={logDate} onChange={(e) => setLogDate(e.target.value)} className="h-8 text-sm" />
                          </div>
                          <div className="flex gap-2">
                            <Button size="sm" disabled={logSaving} onClick={handleLogActivity} className="h-7 text-xs">{logSaving ? "Saving…" : "Save"}</Button>
                            <Button size="sm" variant="ghost" onClick={() => setShowLogActivity(false)} className="h-7 text-xs">Cancel</Button>
                          </div>
                        </div>
                      )}

                      {clientActivities.length === 0 ? (
                        <p className="text-xs text-muted-foreground py-3 text-center">No activity logged yet.</p>
                      ) : (
                        <FlightLog
                          items={clientActivities.map((act): FlightLogItem => ({
                            icon: activityLucideIcon(act.type),
                            direction: activityDirection(act.type),
                            title: ACTIVITY_TYPE_LABELS[act.type],
                            time: relativeDate(act.activity_date),
                            description: act.description,
                          }))}
                        />
                      )}
                    </div>

                    {/* Notes Log */}
                    <div className="rounded-2xl border border-slate-200/60 bg-slate-50/40 dark:bg-slate-900/20 p-4 space-y-3">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 flex items-center gap-2">
                        <div className="h-5 w-5 rounded-md bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                          <FileText className="h-3 w-3 text-slate-500 dark:text-slate-400" />
                        </div>
                        Notes
                      </h3>

                      {/* Add note input */}
                      <div className="flex gap-2">
                        <Textarea
                          placeholder="Add a note…"
                          value={newNoteText}
                          onChange={(e) => setNewNoteText(e.target.value)}
                          rows={2}
                          className="text-sm resize-none bg-white/60 dark:bg-slate-900/40 flex-1"
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && newNoteText.trim()) {
                              e.preventDefault();
                              (async () => {
                                if (!selectedClient) return;
                                const { data: { user } } = await supabase.auth.getUser();
                                if (!user) return;
                                const { data, error } = await supabase
                                  .from("client_notes")
                                  .insert({ user_id: user.id, client_id: selectedClient.id, content: newNoteText.trim() })
                                  .select()
                                  .single();
                                if (error) { toast.error("Failed to save note"); return; }
                                if (data) {
                                  setClientNotes((prev) => [data as ClientNote, ...prev]);
                                  setNewNoteText("");
                                  markMemoryStaleClient(selectedClient.id);
                                }
                              })();
                            }
                          }}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          className="self-end shrink-0"
                          disabled={!newNoteText.trim()}
                          onClick={async () => {
                            if (!selectedClient) return;
                            const { data: { user } } = await supabase.auth.getUser();
                            if (!user) return;
                            const { data, error } = await supabase
                              .from("client_notes")
                              .insert({ user_id: user.id, client_id: selectedClient.id, content: newNoteText.trim() })
                              .select()
                              .single();
                            if (error) { toast.error("Failed to save note"); return; }
                            if (data) {
                              setClientNotes((prev) => [data as ClientNote, ...prev]);
                              setNewNoteText("");
                              markMemoryStaleClient(selectedClient.id);
                            }
                          }}
                        >
                          <Plus className="h-3.5 w-3.5 mr-1" />
                          Save
                        </Button>
                      </div>

                      {/* Notes log */}
                      {clientNotes.length > 0 && (
                        <div className="space-y-2 max-h-48 overflow-y-auto">
                          {clientNotes.map((note) => (
                            <div
                              key={note.id}
                              className="group flex items-start gap-2 rounded-lg border border-slate-200/50 dark:border-slate-700/50 bg-white/60 dark:bg-slate-900/40 px-3 py-2"
                            >
                              <div className="flex-1 min-w-0">
                                <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap">{note.content}</p>
                                <p className="text-[10px] text-slate-400 dark:text-slate-500 mt-1">
                                  {new Date(note.created_at).toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" })}
                                  {" · "}
                                  {new Date(note.created_at).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" })}
                                </p>
                              </div>
                              <button
                                className="opacity-0 group-hover:opacity-100 transition-opacity p-1 rounded hover:bg-red-50 dark:hover:bg-red-950/30 text-slate-400 hover:text-red-500"
                                title="Delete note"
                                onClick={async () => {
                                  const { error } = await supabase
                                    .from("client_notes")
                                    .delete()
                                    .eq("id", note.id)
                                    .eq("user_id", userId!);
                                  if (!error) {
                                    setClientNotes((prev) => prev.filter((n) => n.id !== note.id));
                                    if (selectedClient) markMemoryStaleClient(selectedClient.id);
                                  }
                                }}
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Message History — Phase 2.4 (HML gap closure):
                        per-client communication timeline. Aggregates outbound
                        drafts (workflow_drafts + outreach_queue) with manually
                        logged inbound replies and notes. No email integration —
                        Gmail/Workspace is CASA-shelved. */}
                    <ClientConversationPanel
                      clientId={selectedClient.id}
                      clientName={selectedClient.name}
                    />
                </div>

                <div role="tabpanel" id="profile-panel-deals" aria-labelledby="profile-tab-deals" hidden={panelTab !== "deals"} className="space-y-3">
                    {/* Pipeline Deals (linked via client_id) */}
                    {linkedPipelineDeals.length > 0 && (
                      <div className={CRM_SECTION_CARD}>
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <Layers className="h-3 w-3" />
                          </div>
                          Active Pipeline Deals
                        </h3>
                        <div className="space-y-1.5">
                          {linkedPipelineDeals.map((deal) => {
                            const gci = deal.estimated_price * deal.estimated_commission_pct;
                            return (
                              <div key={deal.id} className="py-1.5 px-2 rounded-lg bg-white/50 dark:bg-slate-900/30 border border-slate-200/60 dark:border-slate-800/40">
                                <div className="flex items-center justify-between">
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-medium text-foreground truncate">
                                      {deal.address || "No address"}
                                    </p>
                                    <div className="flex items-center gap-2 mt-0.5">
                                      <span className="text-[9px] font-semibold border rounded-full px-2 py-0 capitalize text-blue-700 bg-blue-100 border-blue-200">
                                        {deal.side}
                                      </span>
                                      <span className="text-[9px] font-semibold border rounded-full px-2 py-0 capitalize text-purple-700 bg-purple-100 border-purple-200">
                                        {deal.stage}
                                      </span>
                                    </div>
                                  </div>
                                  <span className="text-sm font-bold tabular-nums text-foreground shrink-0 ml-3">
                                    {fmtCurrency(gci)}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Deal History */}
                    {clientDeals.length > 0 && (
                      <div className={CRM_SECTION_CARD}>
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <DollarSign className="h-3 w-3" />
                          </div>
                          Deal History
                        </h3>
                        <div className="space-y-1.5">
                          {clientDeals.map((deal) => (
                            <div key={deal.id} className="py-1.5 px-2 rounded-lg bg-white/50 dark:bg-slate-900/30 border border-slate-200/60 dark:border-slate-800/40 space-y-1.5">
                                <div className="flex items-center justify-between">
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-medium text-foreground truncate">
                                      {deal.address || "No address"}
                                    </p>
                                    <div className="flex items-center gap-2 mt-0.5">
                                      {deal.side && (
                                        <span className={cn("text-[9px] font-semibold border rounded-full px-2 py-0 shrink-0", SIDE_STYLES[deal.side]?.cls)}>
                                          {SIDE_STYLES[deal.side]?.label}
                                        </span>
                                      )}
                                      {deal.close_date && <span className="text-[10px] text-muted-foreground">{fmtMonthYear(deal.close_date)}</span>}
                                    </div>
                                  </div>
                                  <span className="text-sm font-bold tabular-nums text-foreground shrink-0 ml-3">
                                    {fmtCurrency(deal.gci ?? 0)}
                                  </span>
                                </div>
                                {/* Property use — only relevant for buyer-side deals */}
                                {deal.side !== "seller" && (
                                  <Select
                                    value={deal.property_use ?? "_none"}
                                    onValueChange={(v) => updateClientRecordField(deal.id, "property_use", v === "_none" ? null : v)}
                                  >
                                    <SelectTrigger className="h-6 text-[10px] border-dashed bg-transparent">
                                      <SelectValue placeholder="Property use…" />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value="_none">Unknown</SelectItem>
                                      {(Object.keys(PROPERTY_USE_LABELS) as PropertyUse[]).map((u) => (
                                        <SelectItem key={u} value={u} className="text-xs">
                                          {PROPERTY_USE_LABELS[u]}
                                        </SelectItem>
                                      ))}
                                    </SelectContent>
                                  </Select>
                                )}

                                {/* Listing URL + MLS auto-populate */}
                                <div className="pt-1 flex gap-1">
                                  <Input
                                    type="url"
                                    placeholder="MLS / listing URL…"
                                    className="h-6 text-[10px] px-2 border-dashed flex-1"
                                    defaultValue={deal.listing_url ?? ""}
                                    id={`listing-url-${deal.id}`}
                                    onBlur={(e) => {
                                      const v = e.target.value.trim() || null;
                                      if (v !== (deal.listing_url ?? null)) updateClientRecordField(deal.id, "listing_url", v);
                                    }}
                                  />
                                  <button
                                    className="h-6 px-2 rounded text-[9px] border border-dashed text-muted-foreground hover:border-blue-400 hover:text-blue-600 dark:hover:text-blue-400 transition-colors whitespace-nowrap"
                                    onClick={async () => {
                                      const urlInput = document.getElementById(`listing-url-${deal.id}`) as HTMLInputElement | null;
                                      const listingUrl = urlInput?.value?.trim();
                                      if (!listingUrl) {
                                        toast.error("Enter a Realtor.ca URL first");
                                        return;
                                      }
                                      toast.info("Looking up listing…");
                                      try {
                                        const res = await fetch("/api/mls-lookup", {
                                          method: "POST",
                                          headers: { "Content-Type": "application/json" },
                                          body: JSON.stringify({ url: listingUrl }),
                                        });
                                        if (!res.ok) {
                                          const err = await res.json().catch(() => ({}));
                                          toast.error(err.error || "Could not fetch listing data");
                                          return;
                                        }
                                        const specs = await res.json();
                                        // Auto-fill any returned specs that have values
                                        const updates: Record<string, unknown> = {};
                                        if (specs.bedrooms != null) updates.bedrooms = specs.bedrooms;
                                        if (specs.bathrooms != null) updates.bathrooms = specs.bathrooms;
                                        if (specs.square_feet != null) updates.square_feet = specs.square_feet;
                                        if (specs.lot_acres != null) updates.lot_acres = specs.lot_acres;
                                        if (specs.garage != null) updates.garage = specs.garage;
                                        if (specs.waterfront != null) updates.waterfront = specs.waterfront;

                                        if (Object.keys(updates).length > 0) {
                                          // Save listing URL too
                                          updates.listing_url = listingUrl;
                                          // Stamp edited_at so reimport won't stomp this
                                          updates.edited_at = new Date().toISOString();
                                          const { error } = await supabase
                                            .from("client_records")
                                            .update(updates)
                                            .eq("id", deal.id);
                                          if (!error) {
                                            toast.success(`Auto-filled ${Object.keys(updates).length - 1} property fields`);
                                            router.refresh();
                                          } else {
                                            toast.error("Saved lookup data partially");
                                          }
                                        } else {
                                          toast.info("No property data found — enter details manually");
                                        }
                                      } catch {
                                        toast.error("Failed to look up listing");
                                      }
                                    }}
                                  >
                                    Fetch
                                  </button>
                                </div>

                                {/* Property specs */}
                                <div className="grid grid-cols-3 gap-1.5 pt-1">
                                  <div>
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">Beds</span>
                                    <Input
                                      type="number" min={0}
                                      className="h-6 text-[10px] px-2"
                                      defaultValue={deal.bedrooms ?? ""}
                                      onBlur={(e) => {
                                        const v = e.target.value ? Number(e.target.value) : null;
                                        if (v !== (deal.bedrooms ?? null)) updateClientRecordField(deal.id, "bedrooms", v);
                                      }}
                                    />
                                  </div>
                                  <div>
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">Baths</span>
                                    <Input
                                      type="number" min={0} step={0.5}
                                      className="h-6 text-[10px] px-2"
                                      defaultValue={deal.bathrooms ?? ""}
                                      onBlur={(e) => {
                                        const v = e.target.value ? Number(e.target.value) : null;
                                        if (v !== (deal.bathrooms ?? null)) updateClientRecordField(deal.id, "bathrooms", v);
                                      }}
                                    />
                                  </div>
                                  <div>
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">Sq Ft</span>
                                    <Input
                                      type="number" min={0}
                                      className="h-6 text-[10px] px-2"
                                      defaultValue={deal.square_feet ?? ""}
                                      onBlur={(e) => {
                                        const v = e.target.value ? Number(e.target.value) : null;
                                        if (v !== (deal.square_feet ?? null)) updateClientRecordField(deal.id, "square_feet", v);
                                      }}
                                    />
                                  </div>
                                </div>
                                <div className="grid grid-cols-3 gap-1.5">
                                  <div>
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">Lot (acres)</span>
                                    <Input
                                      type="number" min={0} step={0.01}
                                      className="h-6 text-[10px] px-2"
                                      defaultValue={deal.lot_acres ?? ""}
                                      onBlur={(e) => {
                                        const v = e.target.value ? Number(e.target.value) : null;
                                        if (v !== (deal.lot_acres ?? null)) updateClientRecordField(deal.id, "lot_acres", v);
                                      }}
                                    />
                                  </div>
                                  <div className="flex items-end gap-1.5 pb-0.5">
                                    <button
                                      className={cn("h-6 px-2 rounded text-[10px] border transition-colors", deal.garage ? "bg-green-100 dark:bg-green-900/40 border-green-300 dark:border-green-700 text-green-700 dark:text-green-400" : "border-dashed text-muted-foreground hover:border-slate-400")}
                                      onClick={() => updateClientRecordField(deal.id, "garage", !deal.garage)}
                                    >
                                      Garage
                                    </button>
                                  </div>
                                  <div className="flex items-end gap-1.5 pb-0.5">
                                    <button
                                      className={cn("h-6 px-2 rounded text-[10px] border transition-colors", deal.waterfront ? "bg-blue-100 dark:bg-blue-900/40 border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-400" : "border-dashed text-muted-foreground hover:border-slate-400")}
                                      onClick={() => updateClientRecordField(deal.id, "waterfront", !deal.waterfront)}
                                    >
                                      Waterfront
                                    </button>
                                  </div>
                                </div>

                                {/* Condition tracking — only for deals without a close date yet, or recent deals */}
                                <div className="grid grid-cols-2 gap-1.5 pt-1">
                                  <div>
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">Condition date</span>
                                    <Input
                                      type="date"
                                      className="h-6 text-[10px] px-2"
                                      defaultValue={deal.condition_date ?? ""}
                                      onBlur={(e) => {
                                        const v = e.target.value || null;
                                        if (v !== (deal.condition_date ?? null)) updateClientRecordField(deal.id, "condition_date", v);
                                      }}
                                    />
                                  </div>
                                  <div>
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">Status</span>
                                    <Select
                                      value={deal.condition_status ?? "pending"}
                                      onValueChange={(v) => updateClientRecordField(deal.id, "condition_status", v)}
                                    >
                                      <SelectTrigger className="h-6 text-[10px] border-dashed bg-transparent">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="pending" className="text-xs">Pending</SelectItem>
                                        <SelectItem value="waived" className="text-xs">Waived</SelectItem>
                                        <SelectItem value="firmed" className="text-xs">Firmed</SelectItem>
                                        <SelectItem value="collapsed" className="text-xs">Collapsed</SelectItem>
                                      </SelectContent>
                                    </Select>
                                  </div>
                                </div>

                                {/* AI listing description generator */}
                                {(deal.bedrooms != null || deal.bathrooms != null || deal.square_feet != null) && (
                                  <div className="pt-1 flex gap-1">
                                    <button
                                      className="flex-1 h-7 rounded text-[10px] border border-dashed text-violet-600 hover:border-violet-400 hover:bg-violet-50 dark:hover:bg-violet-900/20 transition-colors flex items-center justify-center gap-1"
                                      onClick={async () => {
                                        toast.info("Generating listing description…");
                                        try {
                                          const res = await fetch("/api/ai/listing-description", {
                                            method: "POST",
                                            headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({
                                              client_record_id: deal.id,
                                              client_id: selectedClient?.id,
                                            }),
                                          });
                                          if (!res.ok) {
                                            const err = await res.json().catch(() => ({}));
                                            toast.error(err.error || "Failed to generate description");
                                            return;
                                          }
                                          const result = await res.json();
                                          const fullText = `${result.description}\n\n---\n\nSocial Media Post:\n${result.social_post}`;
                                          await navigator.clipboard.writeText(fullText);
                                          toast.success("Listing description copied to clipboard!");
                                        } catch {
                                          toast.error("Failed to generate description");
                                        }
                                      }}
                                    >
                                      ✨ Generate Description
                                    </button>
                                    <button
                                      className="h-7 px-2 rounded text-[9px] border border-dashed text-slate-500 hover:border-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                                      title="Generate without emojis"
                                      onClick={async () => {
                                        toast.info("Generating (no emojis)…");
                                        try {
                                          const res = await fetch("/api/ai/listing-description", {
                                            method: "POST",
                                            headers: { "Content-Type": "application/json" },
                                            body: JSON.stringify({
                                              client_record_id: deal.id,
                                              client_id: selectedClient?.id,
                                              no_emoji: true,
                                            }),
                                          });
                                          if (!res.ok) {
                                            const err = await res.json().catch(() => ({}));
                                            toast.error(err.error || "Failed to generate description");
                                            return;
                                          }
                                          const result = await res.json();
                                          const fullText = `${result.description}\n\n---\n\nSocial Media Post:\n${result.social_post}`;
                                          await navigator.clipboard.writeText(fullText);
                                          toast.success("Description (no emojis) copied to clipboard!");
                                        } catch {
                                          toast.error("Failed to generate description");
                                        }
                                      }}
                                    >
                                      No emoji
                                    </button>
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                      </div>
                    )}

                    {/* Property Showings */}
                    <ShowingsSection
                      clientId={selectedClient.id}
                      clientName={selectedClient.name}
                      showings={selectedClientShowings}
                      onShowingsChange={(updated) => {
                        // Replace this client's showings in the global list
                        const otherShowings = localShowings.filter((s) => s.client_id !== selectedClient.id);
                        setLocalShowings([...updated, ...otherShowings]);
                      }}
                    />

                    {/* Offers, and for a seller: showings of the listing and price changes */}
                    <ClientOffersSection
                      key={selectedClient.id}
                      clientId={selectedClient.id}
                      userId={userId}
                      listings={selectedClientListingAppointments}
                      onPipelineStageChanged={(dealId, stage) =>
                        setLinkedPipelineDeals((prev) => prev.map((d) => (d.id === dealId ? { ...d, stage } : d)))}
                      onListingPriceChanged={(listingId, price) =>
                        setLocalListingAppointments((prev) => prev.map((a) => (a.id === listingId ? { ...a, actual_list_price: price } : a)))}
                    />

                    {/* Listing Appointments */}
                    <div className={CRM_SECTION_CARD}>
                      <div className="flex items-center justify-between">
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <CalendarDays className="h-3 w-3" />
                          </div>
                          Listing Appointments
                        </h3>
                        <button
                          onClick={() => setShowAddApptForm((v) => !v)}
                          className="flex items-center gap-0.5 text-[10px] text-orange-600 hover:text-orange-700 font-medium"
                        >
                          <Plus className="h-3 w-3" /> Add
                        </button>
                      </div>

                      {showAddApptForm && (
                        <div className="space-y-2 bg-white/60 dark:bg-orange-900/20 rounded-lg p-3 border border-orange-100 dark:border-orange-800/30">
                          <div className="grid grid-cols-2 gap-2">
                            <div>
                              <span className="text-[10px] text-muted-foreground block mb-1">Date *</span>
                              <Input
                                type="date"
                                className="h-7 text-xs"
                                value={newApptForm.appointment_date}
                                onChange={(e) => setNewApptForm((f) => ({ ...f, appointment_date: e.target.value }))}
                              />
                            </div>
                            <div>
                              <span className="text-[10px] text-muted-foreground block mb-1">Est. List Price</span>
                              <Input
                                type="number"
                                placeholder="$"
                                className="h-7 text-xs"
                                value={newApptForm.estimated_list_price}
                                onChange={(e) => setNewApptForm((f) => ({ ...f, estimated_list_price: e.target.value }))}
                              />
                            </div>
                          </div>
                          <div>
                            <span className="text-[10px] text-muted-foreground block mb-1">Property Address</span>
                            <Input
                              className="h-7 text-xs"
                              placeholder="123 Main St…"
                              value={newApptForm.property_address}
                              onChange={(e) => setNewApptForm((f) => ({ ...f, property_address: e.target.value }))}
                            />
                          </div>
                          <div className="flex gap-2 justify-end">
                            <button
                              onClick={() => setShowAddApptForm(false)}
                              className="text-[10px] text-muted-foreground hover:text-foreground px-2 py-1"
                            >
                              Cancel
                            </button>
                            <button
                              onClick={addListingAppointment}
                              disabled={!newApptForm.appointment_date}
                              className="text-[10px] bg-orange-500 hover:bg-orange-600 disabled:opacity-50 text-white px-3 py-1 rounded-md font-medium"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      )}

                      {selectedClientListingAppointments.length === 0 && !showAddApptForm ? (
                        <p className="text-xs text-muted-foreground text-center py-1">No listing appointments recorded.</p>
                      ) : (
                        <div className="space-y-2">
                          {[...selectedClientListingAppointments]
                            .sort((a, b) => b.appointment_date.localeCompare(a.appointment_date))
                            .map((appt) => {
                              const accuracy =
                                appt.estimated_list_price != null && appt.actual_sale_price != null && appt.actual_sale_price > 0
                                  ? Math.round((1 - Math.abs(appt.estimated_list_price - appt.actual_sale_price) / appt.actual_sale_price) * 100)
                                  : null;
                              return (
                                <div key={appt.id} className="py-2 px-3 rounded-lg bg-white/50 dark:bg-orange-900/20 border border-orange-100/60 dark:border-orange-800/30 space-y-2">
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0 flex-1">
                                      <p className="text-xs font-medium truncate">{appt.property_address || "No address"}</p>
                                      <p className="text-[10px] text-muted-foreground">{fmtDate(appt.appointment_date)}</p>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <Select
                                        value={appt.status}
                                        onValueChange={(v) => updateApptField(appt.id, "status", v)}
                                      >
                                        <SelectTrigger className="h-6 text-[9px] w-28 border-dashed bg-transparent">
                                          <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                          {(Object.keys(LISTING_STATUS_LABELS) as ListingStatus[]).map((s) => (
                                            <SelectItem key={s} value={s} className="text-xs">{LISTING_STATUS_LABELS[s]}</SelectItem>
                                          ))}
                                        </SelectContent>
                                      </Select>
                                      <button
                                        onClick={() => deleteListingAppointment(appt.id)}
                                        className="h-6 w-6 flex items-center justify-center rounded text-muted-foreground hover:text-destructive"
                                      >
                                        <X className="h-3 w-3" />
                                      </button>
                                    </div>
                                  </div>
                                  <label className="block">
                                    <span className="text-[9px] text-muted-foreground block mb-0.5">
                                      {appt.status === "scheduled" ? "Expected on the market by" : "On the market since"}
                                    </span>
                                    {/* Saved on leaving the field: a date being typed passes through wrong years. */}
                                    <Input
                                      key={appt.go_live_date ?? "none"}
                                      type="date"
                                      className="h-6 text-[10px] px-2"
                                      defaultValue={appt.go_live_date ?? ""}
                                      onBlur={(e) => {
                                        const next = e.target.value || null;
                                        if (next !== (appt.go_live_date ?? null)) updateApptField(appt.id, "go_live_date", next);
                                      }}
                                    />
                                  </label>
                                  {/* Price tracking */}
                                  <div className="grid grid-cols-3 gap-1.5">
                                    <div>
                                      <span className="text-[9px] text-muted-foreground block mb-0.5">Est. List</span>
                                      <Input
                                        type="number"
                                        placeholder="$"
                                        className="h-6 text-[10px] px-2"
                                        value={appt.estimated_list_price ?? ""}
                                        onChange={(e) => updateApptField(appt.id, "estimated_list_price", e.target.value ? Number(e.target.value) : null)}
                                      />
                                    </div>
                                    <div>
                                      <span className="text-[9px] text-muted-foreground block mb-0.5">List Price</span>
                                      <Input
                                        type="number"
                                        placeholder="$"
                                        className="h-6 text-[10px] px-2"
                                        value={appt.actual_list_price ?? ""}
                                        onChange={(e) => updateApptField(appt.id, "actual_list_price", e.target.value ? Number(e.target.value) : null)}
                                      />
                                    </div>
                                    <div>
                                      <span className="text-[9px] text-muted-foreground block mb-0.5">Sold For</span>
                                      <Input
                                        type="number"
                                        placeholder="$"
                                        className="h-6 text-[10px] px-2"
                                        value={appt.actual_sale_price ?? ""}
                                        onChange={(e) => updateApptField(appt.id, "actual_sale_price", e.target.value ? Number(e.target.value) : null)}
                                      />
                                    </div>
                                  </div>
                                  {accuracy !== null && (
                                    <p className={cn("text-[9px] font-medium", accuracy >= 95 ? "text-green-600" : accuracy >= 85 ? "text-amber-600" : "text-red-500")}>
                                      Price accuracy: {accuracy}%
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                        </div>
                      )}
                    </div>

                    {/* Household Activity — read-only. Deals this client was named
                        on but doesn't hold GCI credit for; their own totalGCI
                        stat above is unaffected. */}
                    {householdDeals.length > 0 && (
                      <div className={CRM_SECTION_CARD}>
                        <h3 className={CRM_SECTION_HEADER}>
                          <div className={CRM_SECTION_ICON_CHIP}>
                            <Users className="h-3 w-3" />
                          </div>
                          Household Activity
                        </h3>
                        <div className="space-y-1.5">
                          {householdDeals.map((deal) => {
                            const primary = deal.client_id ? clientById.get(deal.client_id) : null;
                            return (
                              <div
                                key={deal.id}
                                className="py-1.5 px-2 rounded-lg bg-white/50 dark:bg-slate-900/30 border border-slate-200/60 dark:border-slate-800/40 cursor-pointer hover:border-violet-300/60"
                                onClick={() => { if (deal.client_id) openDetailPanel(deal.client_id); }}
                              >
                                <div className="flex items-center justify-between">
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-medium text-foreground truncate">
                                      {deal.address || "No address"}
                                    </p>
                                    <p className="text-[10px] text-muted-foreground/70">
                                      {primary ? `Counts toward ${primary.name}'s total` : "Primary contact not found"}
                                    </p>
                                  </div>
                                  <span className="text-sm font-bold tabular-nums text-muted-foreground/60 shrink-0 ml-3">
                                    {fmtCurrency(deal.gci ?? 0)}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                </div>

                <div role="tabpanel" id="profile-panel-lookback" aria-labelledby="profile-tab-lookback" hidden={panelTab !== "lookback"} className="space-y-3">
                    {/* Loads each time the tab opens, so it shows what was just logged. */}
                    {panelTab === "lookback" && <ClientLookbackPanel key={selectedClient.id} clientId={selectedClient.id} userId={userId} />}
                </div>

                <div role="tabpanel" id="profile-panel-crew" aria-labelledby="profile-tab-crew" hidden={panelTab !== "crew"} className="space-y-3">
                    {/* What Agent Runway remembers — AI memory profile */}
                    <ClientMemoryPanel clientId={selectedClient.id} />

                    {/* AI Actions */}
                    <div className={CRM_SECTION_CARD}>
                      <h3 className={CRM_SECTION_HEADER}>
                        <div className={CRM_SECTION_ICON_CHIP}>
                          <Sparkles className="h-3 w-3" />
                        </div>
                        AI Actions
                      </h3>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          className="h-8 rounded-lg text-[11px] font-medium border border-dashed border-indigo-200 text-indigo-600 hover:bg-indigo-100/50 hover:border-indigo-300 dark:text-indigo-400 dark:hover:bg-indigo-900/30 transition-colors flex items-center justify-center gap-1.5"
                          onClick={async () => {
                            if (!selectedClient?.email) {
                              toast.error("Add an email address first");
                              return;
                            }
                            toast.info("Drafting referral ask…");
                            try {
                              const res = await fetch("/api/ai/draft-outreach", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  client_id: selectedClient.id,
                                  opportunity_type: CLIENT_PANEL_DRAFT_TYPES.referral,
                                }),
                              });
                              if (res.ok) {
                                toast.success("Referral ask drafted — check Flight Control");
                              } else {
                                const err = await res.json().catch(() => ({}));
                                if (err.status === "call_only") {
                                  // CASL (consentStatus): unsubscribed, or implied consent lapsed with no express consent on record.
                                  toast.info("Call instead of email", { description: err.error, duration: 10000 });
                                } else {
                                  toast.error(err.error || "Failed to draft referral ask");
                                }
                              }
                            } catch {
                              toast.error("Failed to draft referral ask");
                            }
                          }}
                        >
                          <Handshake className="h-3.5 w-3.5" /> Ask for Referral
                        </button>
                        <button
                          className="h-8 rounded-lg text-[11px] font-medium border border-dashed border-indigo-200 text-indigo-600 hover:bg-indigo-100/50 hover:border-indigo-300 dark:text-indigo-400 dark:hover:bg-indigo-900/30 transition-colors flex items-center justify-center gap-1.5"
                          onClick={async () => {
                            if (!selectedClient?.email) {
                              toast.error("Add an email address first");
                              return;
                            }
                            toast.info("Drafting check-in…");
                            try {
                              const res = await fetch("/api/ai/draft-outreach", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  client_id: selectedClient.id,
                                  opportunity_type: CLIENT_PANEL_DRAFT_TYPES.checkIn,
                                }),
                              });
                              if (res.ok) {
                                toast.success("Check-in drafted — check Flight Control");
                              } else {
                                const err = await res.json().catch(() => ({}));
                                if (err.status === "call_only") {
                                  // CASL (consentStatus): unsubscribed, or implied consent lapsed with no express consent on record.
                                  toast.info("Call instead of email", { description: err.error, duration: 10000 });
                                } else {
                                  toast.error(err.error || "Failed to draft check-in");
                                }
                              }
                            } catch {
                              toast.error("Failed to draft check-in");
                            }
                          }}
                        >
                          <Hand className="h-3.5 w-3.5" /> Check In
                        </button>
                        <button
                          className="h-8 rounded-lg text-[11px] font-medium border border-dashed border-indigo-200 text-indigo-600 hover:bg-indigo-100/50 hover:border-indigo-300 dark:text-indigo-400 dark:hover:bg-indigo-900/30 transition-colors flex items-center justify-center gap-1.5"
                          onClick={async () => {
                            if (!selectedClient?.email) {
                              toast.error("Add an email address first");
                              return;
                            }
                            toast.info("Drafting review request…");
                            try {
                              const res = await fetch("/api/ai/draft-outreach", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  client_id: selectedClient.id,
                                  opportunity_type: CLIENT_PANEL_DRAFT_TYPES.review,
                                }),
                              });
                              if (res.ok) {
                                toast.success("Review request drafted — check Flight Control");
                              } else {
                                const err = await res.json().catch(() => ({}));
                                if (err.status === "call_only") {
                                  // CASL (consentStatus): unsubscribed, or implied consent lapsed with no express consent on record.
                                  toast.info("Call instead of email", { description: err.error, duration: 10000 });
                                } else {
                                  toast.error(err.error || "Failed to draft review request");
                                }
                              }
                            } catch {
                              toast.error("Failed to draft review request");
                            }
                          }}
                        >
                          <Star className="h-3.5 w-3.5" /> Request Review
                        </button>
                        <button
                          className="h-8 rounded-lg text-[11px] font-medium border border-dashed border-indigo-200 text-indigo-600 hover:bg-indigo-100/50 hover:border-indigo-300 dark:text-indigo-400 dark:hover:bg-indigo-900/30 transition-colors flex items-center justify-center gap-1.5"
                          onClick={async () => {
                            if (!selectedClient?.email) {
                              toast.error("Add an email address first");
                              return;
                            }
                            toast.info("Drafting anniversary message…");
                            try {
                              const res = await fetch("/api/ai/draft-outreach", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  client_id: selectedClient.id,
                                  opportunity_type: CLIENT_PANEL_DRAFT_TYPES.anniversary,
                                }),
                              });
                              if (res.ok) {
                                toast.success("Anniversary message drafted — check Flight Control");
                              } else {
                                const err = await res.json().catch(() => ({}));
                                if (err.status === "call_only") {
                                  // CASL (consentStatus): unsubscribed, or implied consent lapsed with no express consent on record.
                                  toast.info("Call instead of email", { description: err.error, duration: 10000 });
                                } else {
                                  toast.error(err.error || "Failed to draft message");
                                }
                              }
                            } catch {
                              toast.error("Failed to draft message");
                            }
                          }}
                        >
                          <PartyPopper className="h-3.5 w-3.5" /> Anniversary Note
                        </button>
                      </div>
                    </div>

                    {/* Flight Plan Templates — Phase 2.3 (HML gap closure) */}
                    <WorkflowSuggestionsPanel
                      clientId={selectedClient.id}
                      clientName={selectedClient.name}
                      flightStatus={selectedClient.status}
                      hasClosedRecord={hasClosedDeal(clientDeals)}
                    />
                </div>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      <CompleteItemDialog
        task={tickingTask}
        clientName={tickingTask?.client_id ? clientById.get(tickingTask.client_id)?.name ?? "" : ""}
        onClose={() => setTickingTask(null)}
        onCompleted={(task, change, activity) => applyChecklistOutcome(task.id, change, { activity })}
        onRescheduled={(task, dueDate, activity) => applyChecklistOutcome(task.id, { due_date: dueDate }, { activity })}
      />

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* ADD CLIENT DIALOG                                                   */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      <Dialog open={addClientOpen} onOpenChange={(open: boolean) => {
        setAddClientOpen(open);
        if (!open) {
          setVoiceBanner(false);
          setVoiceDraft(null);
          setNewClientName("");
          setNewClientFirstName("");
          setNewClientLastName("");
          setNewClientEmail("");
          setNewClientPhone("");
          setNewClientSecondaryEmail("");
          setNewClientSecondaryPhone("");
          setNewClientStatus("boarding");
          setNewClientSource("");
          setNewClientTags([]);
          setNewClientSide("");
          setNewClientBirthdate("");
          setNewClientNotes("");
          setNewClientBudget("");
          setNewClientPreferredContact("");
          setNewClientTimeframe("");
          setNewClientStreet("");
          setNewClientUnit("");
          setNewClientCity("");
          setNewClientProvince("");
          setNewClientPostal("");
          setNewClientCountry("Canada");
          setNameError(false);
        }
      }}>
        <DialogContent className="sm:max-w-2xl w-[95vw] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserPlus className="h-4 w-4" />
              Add Client
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-5 pt-2">
            {/* Voice pre-fill banner */}
            {voiceBanner && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2">
                <div className="flex items-start gap-2">
                  <span className="text-base leading-none mt-0.5">✨</span>
                  <p className="text-[11px] text-amber-800 leading-snug">
                    Pre-filled from voice — please review and edit before saving.
                    {voiceDraft?.missingFields && voiceDraft.missingFields.length > 0 && (
                      <span className="block mt-0.5 text-amber-600">
                        Still needed: {voiceDraft.missingFields.join(", ")}
                      </span>
                    )}
                  </p>
                </div>
                {voiceDraft?.transcript_cleaned && (
                  <details className="mt-1.5">
                    <summary className="text-[10px] text-amber-700 cursor-pointer hover:text-amber-900 font-medium select-none">
                      View raw transcript
                    </summary>
                    <p className="mt-1 text-[10px] text-amber-700/80 leading-relaxed bg-amber-100/50 rounded px-2 py-1.5 italic">
                      &ldquo;{voiceDraft.transcript_cleaned}&rdquo;
                    </p>
                  </details>
                )}
              </div>
            )}

            {/* ── Section: Identity ─────────────────────────────────────────── */}
            <div className="space-y-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Personal</p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">First Name <span className="text-red-500">*</span></Label>
                  <Input
                    autoFocus
                    placeholder="First name"
                    value={newClientFirstName}
                    onChange={(e) => { setNewClientFirstName(e.target.value); setNameError(false); }}
                    className={cn("h-9 text-sm", voiceTint("name"), nameError && !newClientFirstName.trim() && "border-red-500 focus-visible:ring-red-500")}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Last Name</Label>
                  <Input
                    placeholder="Last name"
                    value={newClientLastName}
                    onChange={(e) => { setNewClientLastName(e.target.value); setNameError(false); }}
                    className={cn("h-9 text-sm", voiceTint("name"))}
                  />
                </div>
              </div>
              {nameError && <p className="text-xs text-red-500 -mt-1">First name is required</p>}
              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Birthdate</Label>
                  <Input
                    type="date"
                    value={newClientBirthdate}
                    onChange={(e) => setNewClientBirthdate(e.target.value)}
                    className="h-9 text-sm"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Lead Source</Label>
                  <Input
                    placeholder="e.g. Referral, SOI"
                    value={newClientSource}
                    onChange={(e) => setNewClientSource(e.target.value)}
                    className={cn("h-9 text-sm", voiceTint("source"))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Preferred Contact</Label>
                  <select
                    value={newClientPreferredContact}
                    onChange={(e) => setNewClientPreferredContact(e.target.value)}
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value="">No preference</option>
                    <option value="phone">Phone</option>
                    <option value="email">Email</option>
                    <option value="text">Text</option>
                  </select>
                </div>
              </div>
            </div>

            {/* ── Section: Contact Info ─────────────────────────────────────── */}
            <div className="space-y-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Contact Information</p>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Email</Label>
                  <Input
                    type="email"
                    placeholder="email@example.com"
                    value={newClientEmail}
                    onChange={(e) => setNewClientEmail(e.target.value)}
                    className={cn("h-9 text-sm", voiceTint("email"))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Phone</Label>
                  <Input
                    type="tel"
                    placeholder="(613) 555-0123"
                    value={newClientPhone}
                    onChange={(e) => setNewClientPhone(e.target.value)}
                    className={cn("h-9 text-sm", voiceTint("phone"))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Secondary Email</Label>
                  <Input
                    type="email"
                    placeholder="alt@example.com"
                    value={newClientSecondaryEmail}
                    onChange={(e) => setNewClientSecondaryEmail(e.target.value)}
                    className="h-9 text-sm"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Secondary Phone</Label>
                  <Input
                    type="tel"
                    placeholder="(613) 555-0456"
                    value={newClientSecondaryPhone}
                    onChange={(e) => setNewClientSecondaryPhone(e.target.value)}
                    className="h-9 text-sm"
                  />
                </div>
              </div>
            </div>

            {/* ── Section: CRM Details ──────────────────────────────────────── */}
            <div className="space-y-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">CRM Details</p>
              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Flight Status</Label>
                  <Select value={newClientStatus} onValueChange={(v) => setNewClientStatus(v as ClientStatus)}>
                    <SelectTrigger className={cn("h-9 text-sm", voiceTint("status"))}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(Object.keys(CLIENT_STATUS_LABELS) as ClientStatus[]).map((s) => (
                        <SelectItem key={s} value={s}>
                          <span className="inline-flex items-center gap-1.5">
                            <span className={cn("h-2 w-2 rounded-full", CLIENT_STATUS_COLORS[s].dot)} />
                            {CLIENT_STATUS_LABELS[s]}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Budget</Label>
                  <Input
                    placeholder="$500,000"
                    value={newClientBudget}
                    onChange={(e) => setNewClientBudget(e.target.value)}
                    className="h-9 text-sm"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Timeframe</Label>
                  <Input
                    placeholder="e.g. 3 months, spring"
                    value={newClientTimeframe}
                    onChange={(e) => setNewClientTimeframe(e.target.value)}
                    className="h-9 text-sm"
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Tags</Label>
                <TagPicker value={newClientTags} onChange={setNewClientTags} />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Notes</Label>
                <Textarea
                  placeholder="Background, preferences, anything useful for context..."
                  value={newClientNotes}
                  onChange={(e) => setNewClientNotes(e.target.value)}
                  rows={2}
                  className="text-sm resize-none"
                />
              </div>
            </div>

            {/* ── Section: Address ──────────────────────────────────────────── */}
            <div className="space-y-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Address (optional)
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Input
                  placeholder="Street address"
                  value={newClientStreet}
                  onChange={(e) => setNewClientStreet(e.target.value)}
                  className={cn("h-9 text-sm", voiceTint("street"))}
                />
                <Input
                  placeholder="Unit / Suite / Apt"
                  value={newClientUnit}
                  onChange={(e) => setNewClientUnit(e.target.value)}
                  className={cn("h-9 text-sm", voiceTint("unit"))}
                />
              </div>
              <div className="grid grid-cols-4 gap-3">
                <Input
                  placeholder="City"
                  value={newClientCity}
                  onChange={(e) => setNewClientCity(e.target.value)}
                  className={cn("h-9 text-sm", voiceTint("city"))}
                />
                <Input
                  placeholder={getCountryLabels(newClientCountry).provinceLabel}
                  value={newClientProvince}
                  onChange={(e) => setNewClientProvince(e.target.value)}
                  className={cn("h-9 text-sm", voiceTint("province"))}
                />
                <Input
                  placeholder={getCountryLabels(newClientCountry).postalPlaceholder || getCountryLabels(newClientCountry).postalLabel}
                  value={newClientPostal}
                  onChange={(e) => setNewClientPostal(e.target.value)}
                  className={cn("h-9 text-sm", voiceTint("postal"))}
                />
                <Input
                  placeholder="Country"
                  value={newClientCountry}
                  onChange={(e) => setNewClientCountry(e.target.value)}
                  className={cn("h-9 text-sm", voiceTint("country"))}
                />
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <Button
                disabled={addClientSaving}
                onClick={handleAddClient}
                className="flex-1"
              >
                {addClientSaving ? "Adding…" : "Add Client"}
              </Button>
              <Button variant="ghost" onClick={() => setAddClientOpen(false)}>
                Cancel
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ══════════════════════════════════════════════════════════════════ */}
      {/* CSV IMPORT DIALOG                                                  */}
      {/* ══════════════════════════════════════════════════════════════════ */}
      <Dialog open={importOpen} onOpenChange={(open: boolean) => {
        setImportOpen(open);
        if (!open) {
          setImportStep("upload");
          setCsvHeaders([]);
          setCsvRows([]);
          setMapName("");
          setMapEmail("__none__");
          setMapPhone("__none__");
          setMapSource("__none__");
          setMapCity("__none__");
          setMapProvince("__none__");
          setMapStreet("__none__");
          setMapPostal("__none__");
          setMapCountry("__none__");
          setMapPhoneType("__none__");
          setImportResult(null);
          setImportAsNewLeads(false);
        }
      }}>
        <DialogContent className="sm:max-w-lg w-[95vw] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Upload className="h-4 w-4" />
              Import Contacts
            </DialogTitle>
          </DialogHeader>

          {/* Step indicator */}
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {(["upload", "map", "confirm", "done"] as ImportStep[]).map(
              (s, i) => (
                <div key={s} className="flex items-center gap-2">
                  {i > 0 && <span className="text-border">›</span>}
                  <span
                    className={cn(
                      "font-medium",
                      importStep === s
                        ? "text-primary"
                        : i < (["upload", "map", "confirm", "done"] as ImportStep[]).indexOf(importStep)
                        ? "text-emerald-600"
                        : "text-muted-foreground",
                    )}
                  >
                    {i + 1}. {s.charAt(0).toUpperCase() + s.slice(1)}
                  </span>
                </div>
              ),
            )}
          </div>

          <Separator />

          {/* Step 1: Upload */}
          {importStep === "upload" && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Upload a CSV or Excel file with your contacts. The first row should be column headers.
                {" "}
                <button
                  type="button"
                  className="text-primary underline underline-offset-2 hover:text-primary/80"
                  onClick={() => {
                    const csv = "Name,Email,Phone,Street Address,City,Province,Postal Code,Country,Lead Source\nJane Smith,jane@example.com,902-555-0123,123 Main St,Halifax,NS,B3H 1A1,Canada,Referral\n";
                    const blob = new Blob([csv], { type: "text/csv" });
                    const url = URL.createObjectURL(blob);
                    const a = Object.assign(document.createElement("a"), { href: url, download: "agent-runway-import-template.csv" });
                    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
                  }}
                >
                  Download template
                </button>
              </p>
              <div
                className="border-2 border-dashed border-border rounded-xl p-8 text-center cursor-pointer hover:border-primary/40 transition-colors"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="h-8 w-8 text-muted-foreground mx-auto mb-2" />
                <p className="text-sm font-medium text-foreground">
                  Click to upload contacts
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  .csv, .tsv, .txt, .xlsx, or .xls files
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.tsv,.txt,.xlsx,.xls,text/csv,text/tab-separated-values,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                  className="hidden"
                  onChange={handleFileChange}
                />
              </div>
            </div>
          )}

          {/* Step 2: Map columns */}
          {importStep === "map" && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Map your CSV columns to contact fields. {csvRows.length} rows detected.
              </p>

              {/* Preview first 3 rows */}
              {csvRows.slice(0, 3).length > 0 && (
                <div className="rounded-lg border border-border overflow-x-auto">
                  <table className="text-xs w-full">
                    <thead className="bg-muted">
                      <tr>
                        {csvHeaders.slice(0, 5).map((h) => (
                          <th
                            key={h}
                            className="px-2 py-1.5 text-left font-semibold text-muted-foreground"
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {csvRows.slice(0, 3).map((row, i) => (
                        <tr key={i}>
                          {csvHeaders.slice(0, 5).map((h) => (
                            <td
                              key={h}
                              className="px-2 py-1.5 text-muted-foreground truncate max-w-[120px]"
                            >
                              {row[h]}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Column mapping */}
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-x-4 gap-y-3 items-center">
                  <Label className="text-xs font-semibold">
                    Name <span className="text-red-500">*</span>
                  </Label>
                  <Select value={mapName} onValueChange={setMapName}>
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue placeholder="Select column" />
                    </SelectTrigger>
                    <SelectContent>
                      {csvHeaders.map((h) => (
                        <SelectItem key={h} value={h}>
                          {h}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Email</Label>
                  <Select value={mapEmail} onValueChange={setMapEmail}>
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => (
                        <SelectItem key={h} value={h}>
                          {h}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Phone</Label>
                  <Select value={mapPhone} onValueChange={setMapPhone}>
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => (
                        <SelectItem key={h} value={h}>
                          {h}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Lead Source</Label>
                  <Select value={mapSource} onValueChange={setMapSource}>
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => (
                        <SelectItem key={h} value={h}>{h}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Street Address</Label>
                  <Select value={mapStreet} onValueChange={setMapStreet}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">City</Label>
                  <Select value={mapCity} onValueChange={setMapCity}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Province / Region</Label>
                  <Select value={mapProvince} onValueChange={setMapProvince}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Postal Code</Label>
                  <Select value={mapPostal} onValueChange={setMapPostal}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Country</Label>
                  <Select value={mapCountry} onValueChange={setMapCountry}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Phone Type</Label>
                  <Select value={mapPhoneType} onValueChange={setMapPhoneType}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Secondary Email</Label>
                  <Select value={mapSecondaryEmail} onValueChange={setMapSecondaryEmail}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Secondary Phone</Label>
                  <Select value={mapSecondaryPhone} onValueChange={setMapSecondaryPhone}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Tags</Label>
                  <Select value={mapTags} onValueChange={setMapTags}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Background / Notes</Label>
                  <Select value={mapBackground} onValueChange={setMapBackground}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Price / Budget</Label>
                  <Select value={mapPrice} onValueChange={setMapPrice}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Created Date</Label>
                  <Select value={mapCreatedDate} onValueChange={setMapCreatedDate}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>

                  <Label className="text-xs">Last Activity Date</Label>
                  <Select value={mapLastActivity} onValueChange={setMapLastActivity}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">— Skip —</SelectItem>
                      {csvHeaders.map((h) => <SelectItem key={h} value={h}>{h}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* ── Sticky truncation warning ───────────────────────────── */}
              {importTruncationWarning && (
                <div className="rounded-lg border border-rose-300/70 bg-rose-50/70 px-3.5 py-2.5 text-xs text-rose-900 dark:border-rose-800/50 dark:bg-rose-950/30 dark:text-rose-200">
                  <span className="font-semibold">Data truncated:</span> {importTruncationWarning}
                </div>
              )}

              {/* ── Data-loss warning for extra email/phone columns ──────── */}
              {importExtraFieldsWarning && (
                <div className="rounded-lg border border-amber-200/60 bg-amber-50/50 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-800/40 dark:bg-amber-950/20 dark:text-amber-300">
                  {importExtraFieldsWarning}
                </div>
              )}

              {/* ── Communication history detection ─────────────────────── */}
              {detectedCommHistory && (
                <div
                  className={cn(
                    "rounded-xl border p-3.5 cursor-pointer transition-colors select-none",
                    importCommHistory
                      ? "border-sky-200/60 bg-sky-50/40 dark:border-sky-800/40 dark:bg-sky-950/20"
                      : "border-border/50 bg-muted/20 hover:bg-muted/40",
                  )}
                  onClick={() => setImportCommHistory((v) => !v)}
                >
                  <div className="flex items-start gap-3">
                    <div className={cn(
                      "mt-0.5 h-4 w-4 shrink-0 rounded border-2 flex items-center justify-center transition-colors",
                      importCommHistory ? "border-sky-500 bg-sky-500" : "border-muted-foreground/40",
                    )}>
                      {importCommHistory && <CheckCheck className="h-2.5 w-2.5 text-white" />}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground leading-tight">
                        Import communication history
                      </p>
                      <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                        Detected{" "}
                        {[
                          detectedCommHistory.noteHeaders.length > 0 && `${detectedCommHistory.noteHeaders.length} notes`,
                          detectedCommHistory.callHeaders.length > 0 && `${detectedCommHistory.callHeaders.length} calls`,
                          detectedCommHistory.textHeaders.length > 0 && `${detectedCommHistory.textHeaders.length} texts`,
                        ].filter(Boolean).join(", ")}{" "}
                        per contact. These will be imported as activity history so the Flight Crew has context from day one.
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* ── Phase 2 Item 5: Smart status column ───────────────────── */}
              {smartStatusColumn !== "__none__" && smartStatusValues.length > 0 && (
                <div className="rounded-xl border border-indigo-200/60 bg-indigo-50/40 p-3.5 dark:border-indigo-800/40 dark:bg-indigo-950/20">
                  <button
                    type="button"
                    className="flex w-full items-start justify-between gap-3 text-left"
                    onClick={() => setSmartColumnExpanded((v) => !v)}
                  >
                    <div className="flex items-start gap-2.5">
                      <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500" />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-foreground leading-tight">
                          We see you have a &ldquo;{smartStatusColumn}&rdquo; column
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground leading-relaxed">
                          Want to map its values to flight statuses? Optional — if you skip,
                          we&apos;ll use closed-deal and pipeline matching to assign statuses automatically.
                        </p>
                      </div>
                    </div>
                    <ChevronDown
                      className={cn(
                        "mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform",
                        smartColumnExpanded && "rotate-180",
                      )}
                    />
                  </button>

                  {smartColumnExpanded && (
                    <div className="mt-3 space-y-2 border-t border-indigo-200/40 pt-3 dark:border-indigo-800/40">
                      <p className="text-xs text-muted-foreground">
                        {smartStatusValues.length} unique{" "}
                        {smartStatusValues.length === 1 ? "value" : "values"} detected.
                        Map each to a flight status — leave as &ldquo;Skip&rdquo; to use auto-promotion.
                      </p>
                      <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                        {smartStatusValues.map((val) => (
                          <div
                            key={val}
                            className="grid grid-cols-[1fr_auto] items-center gap-2"
                          >
                            <div
                              className="truncate rounded-md border border-border/50 bg-background/60 px-2 py-1 text-xs font-mono"
                              title={val}
                            >
                              {val}
                            </div>
                            <Select
                              value={smartStatusMap[val] ?? "skip"}
                              onValueChange={(v) =>
                                setSmartStatusMap((prev) => ({
                                  ...prev,
                                  [val]: v as SmartStatusValue,
                                }))
                              }
                            >
                              <SelectTrigger className="h-7 w-32 text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="skip">— Skip —</SelectItem>
                                <SelectItem value="boarding">Boarding</SelectItem>
                                <SelectItem value="scheduled">Scheduled</SelectItem>
                                <SelectItem value="in_flight">In-Flight</SelectItem>
                                <SelectItem value="cruising">Cruising</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        ))}
                      </div>
                      <div className="flex justify-end pt-1">
                        <button
                          type="button"
                          className="text-xs text-muted-foreground hover:text-foreground underline"
                          onClick={() => {
                            const reset: Record<string, SmartStatusValue> = {};
                            for (const v of smartStatusValues) reset[v] = "skip";
                            setSmartStatusMap(reset);
                          }}
                        >
                          Clear all
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ── Phase 2 Item 6: AI notes scan ─────────────────────────── */}
              {notesColumn !== "__none__" && (
                <NotesScanCard
                  notesColumn={notesColumn}
                  csvRows={csvRows}
                  mapName={mapName}
                  loading={notesScanLoading}
                  result={notesScanResult}
                  apply={notesScanApply}
                  onScan={async () => {
                    if (!mapName) {
                      toast.error("Pick the Name column first so we know which contacts to scan.");
                      return;
                    }
                    setNotesScanLoading(true);
                    try {
                      // Build payload — only rows with non-empty notes
                      const payload = csvRows
                        .map((r, idx) => ({
                          idx,
                          name: (r[mapName] ?? "").trim(),
                          notes: (r[notesColumn] ?? "").trim(),
                        }))
                        .filter((r) => r.name && r.notes && r.notes.length >= 5)
                        // Cap at 200 to stay within token budget for Haiku
                        .slice(0, 200);

                      if (payload.length === 0) {
                        toast.info("No notes content found to scan.");
                        setNotesScanResult({ activeRowIndices: [], sampledNames: [] });
                        return;
                      }

                      const res = await fetch("/api/ai/scan-import-notes", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ rows: payload }),
                      });
                      if (!res.ok) {
                        const err = await res.text();
                        throw new Error(err || "Scan failed");
                      }
                      const json = (await res.json()) as {
                        activeRowIndices: number[];
                        sampledNames: string[];
                      };
                      setNotesScanResult(json);
                      if (json.activeRowIndices.length === 0) {
                        toast.info("No active-deal language detected — your import is good to go.");
                      }
                    } catch (err) {
                      console.error("[notes-scan]", err);
                      toast.error("Couldn't scan notes right now. Continue without it.");
                    } finally {
                      setNotesScanLoading(false);
                    }
                  }}
                  onToggleApply={(v) => setNotesScanApply(v)}
                />
              )}

              <div className="flex gap-2 pt-1">
                <Button
                  disabled={!mapName}
                  onClick={() => setImportStep("confirm")}
                >
                  Continue
                </Button>
                <Button variant="ghost" onClick={() => setImportStep("upload")}>
                  Back
                </Button>
              </div>
            </div>
          )}

          {/* Step 3: Confirm */}
          {importStep === "confirm" && (
            <div className="space-y-4">
              <div className="rounded-xl bg-muted/40 p-4 space-y-1">
                <p className="text-sm font-semibold text-foreground">
                  Ready to import {csvRows.length} contacts
                </p>
                <p className="text-xs text-muted-foreground">
                  Duplicates (matching existing names) will be skipped automatically.
                </p>
              </div>
              <div className="text-xs text-muted-foreground space-y-1">
                <div className="flex gap-2">
                  <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                  <span>Name column: <strong className="text-foreground">{mapName}</strong></span>
                </div>
                {mapEmail !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Email column: <strong className="text-foreground">{mapEmail}</strong></span>
                  </div>
                )}
                {mapPhone !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Phone column: <strong className="text-foreground">{mapPhone}</strong></span>
                  </div>
                )}
                {mapSource !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Lead source column: <strong className="text-foreground">{mapSource}</strong></span>
                  </div>
                )}
                {mapStreet !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Street address column: <strong className="text-foreground">{mapStreet}</strong></span>
                  </div>
                )}
                {mapCity !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>City column: <strong className="text-foreground">{mapCity}</strong></span>
                  </div>
                )}
                {mapProvince !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Province column: <strong className="text-foreground">{mapProvince}</strong></span>
                  </div>
                )}
                {mapPostal !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Postal code column: <strong className="text-foreground">{mapPostal}</strong></span>
                  </div>
                )}
                {mapCountry !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Country column: <strong className="text-foreground">{mapCountry}</strong></span>
                  </div>
                )}
                {mapPhoneType !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Phone type column: <strong className="text-foreground">{mapPhoneType}</strong></span>
                  </div>
                )}
                {mapSecondaryEmail !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Secondary email: <strong className="text-foreground">{mapSecondaryEmail}</strong></span>
                  </div>
                )}
                {mapSecondaryPhone !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Secondary phone: <strong className="text-foreground">{mapSecondaryPhone}</strong></span>
                  </div>
                )}
                {mapTags !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Tags: <strong className="text-foreground">{mapTags}</strong></span>
                  </div>
                )}
                {mapBackground !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Background notes: <strong className="text-foreground">{mapBackground}</strong></span>
                  </div>
                )}
                {mapPrice !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Price / budget: <strong className="text-foreground">{mapPrice}</strong></span>
                  </div>
                )}
                {mapCreatedDate !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Created date: <strong className="text-foreground">{mapCreatedDate}</strong></span>
                  </div>
                )}
                {mapLastActivity !== "__none__" && (
                  <div className="flex gap-2">
                    <CheckCheck className="h-3.5 w-3.5 text-emerald-500 shrink-0 mt-0.5" />
                    <span>Last activity: <strong className="text-foreground">{mapLastActivity}</strong></span>
                  </div>
                )}
              </div>
              {importExtraFieldsWarning && (
                <div className="rounded-lg border border-amber-200/60 bg-amber-50/50 px-3.5 py-2.5 text-xs text-amber-800 dark:border-amber-800/40 dark:bg-amber-950/20 dark:text-amber-300">
                  {importExtraFieldsWarning}
                </div>
              )}
              {detectedCommHistory && importCommHistory && (
                <div className="flex gap-2 text-xs text-muted-foreground">
                  <CheckCheck className="h-3.5 w-3.5 text-sky-500 shrink-0 mt-0.5" />
                  <span>Communication history will be imported ({[
                    detectedCommHistory.noteHeaders.length > 0 && `${detectedCommHistory.noteHeaders.length} notes`,
                    detectedCommHistory.callHeaders.length > 0 && `${detectedCommHistory.callHeaders.length} calls`,
                    detectedCommHistory.textHeaders.length > 0 && `${detectedCommHistory.textHeaders.length} texts`,
                  ].filter(Boolean).join(", ")} per contact)</span>
                </div>
              )}
              {/* Import intent toggle */}
              <div
                className={cn(
                  "rounded-xl border p-3.5 cursor-pointer transition-colors select-none",
                  importAsNewLeads
                    ? "border-amber-500/40 bg-amber-500/8"
                    : "border-border/50 bg-muted/20 hover:bg-muted/40",
                )}
                onClick={() => setImportAsNewLeads((v) => !v)}
              >
                <div className="flex items-start gap-3">
                  <div className={cn(
                    "mt-0.5 h-4 w-4 shrink-0 rounded border-2 flex items-center justify-center transition-colors",
                    importAsNewLeads ? "border-amber-500 bg-amber-500" : "border-muted-foreground/40",
                  )}>
                    {importAsNewLeads && <CheckCheck className="h-2.5 w-2.5 text-white" />}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-foreground leading-tight">
                      These are new leads I haven&apos;t contacted yet
                    </p>
                    <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                      {importAsNewLeads
                        ? "Contacts will be added as Boarding — contact alerts will apply."
                        : "Default: contacts added as Cruising (past clients / sphere). No speed-to-lead alerts."}
                    </p>
                  </div>
                </div>
              </div>

              {/* Progress bar */}
              {importProgress && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>{importProgress.phase}</span>
                    <span>{importProgress.current.toLocaleString()} / {importProgress.total.toLocaleString()}</span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                    <div
                      className="h-full rounded-full bg-blue-500 transition-all duration-300"
                      style={{ width: `${importProgress.total > 0 ? Math.round((importProgress.current / importProgress.total) * 100) : 0}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="flex gap-2">
                <Button
                  disabled={importLoading}
                  onClick={handleImport}
                >
                  {importLoading ? "Importing…" : "Import Contacts"}
                </Button>
                <Button variant="ghost" onClick={() => setImportStep("map")} disabled={importLoading}>
                  Back
                </Button>
              </div>
            </div>
          )}

          {/* Step 4: Celebration screen */}
          {importStep === "done" && importResult && (
            <div className="space-y-5">
              {/* Hero — "you're done, congrats" */}
              <div className="rounded-2xl border border-blue-200/60 bg-gradient-to-br from-blue-50 via-sky-50 to-indigo-50 p-6 text-center dark:border-blue-800/40 dark:from-blue-950/40 dark:via-sky-950/30 dark:to-indigo-950/40">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white shadow-sm dark:bg-slate-900">
                  <Plane className="h-6 w-6 text-blue-600 dark:text-blue-400" />
                </div>
                <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                  Welcome aboard
                </h3>
                <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
                  We imported{" "}
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {importResult.imported.toLocaleString()}
                  </span>{" "}
                  {importResult.imported === 1 ? "contact" : "contacts"} from your file.
                </p>
              </div>

              {/* Bucket breakdown */}
              <div className="space-y-2 rounded-xl border border-border/60 bg-muted/20 p-4 text-sm">
                {importResult.matchedClosedDeal > 0 && (
                  <div className="flex items-start gap-2.5">
                    <CheckCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    <p className="text-foreground">
                      <span className="font-semibold">{importResult.matchedClosedDeal.toLocaleString()}</span>{" "}
                      matched to closed deals — they&apos;re in{" "}
                      <span className="font-semibold text-blue-600 dark:text-blue-400">Cruising</span>
                    </p>
                  </div>
                )}
                {importResult.matchedActiveDeal > 0 && (
                  <div className="flex items-start gap-2.5">
                    <CheckCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    <p className="text-foreground">
                      <span className="font-semibold">{importResult.matchedActiveDeal.toLocaleString()}</span>{" "}
                      matched to active pipeline deals — they&apos;re in{" "}
                      <span className="font-semibold text-sky-600 dark:text-sky-400">Boarding</span>
                    </p>
                  </div>
                )}
                {importResult.defaultCruising > 0 && (
                  <div className="flex items-start gap-2.5">
                    <CheckCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    <p className="text-foreground">
                      <span className="font-semibold">{importResult.defaultCruising.toLocaleString()}</span>{" "}
                      {importResult.defaultCruising === 1 ? "is" : "are"} in{" "}
                      <span className="font-semibold text-blue-600 dark:text-blue-400">Cruising</span>, ready when you are
                    </p>
                  </div>
                )}
                {importResult.enriched > 0 && (
                  <div className="flex items-start gap-2.5">
                    <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500" />
                    <p className="text-foreground">
                      <span className="font-semibold">{importResult.enriched.toLocaleString()}</span>{" "}
                      existing {importResult.enriched === 1 ? "contact" : "contacts"} enriched with new details
                    </p>
                  </div>
                )}
                {(importResult.notesImported > 0 || importResult.activitiesImported > 0) && (
                  <div className="flex items-start gap-2.5">
                    <FileText className="mt-0.5 h-4 w-4 shrink-0 text-sky-500" />
                    <p className="text-foreground">
                      {importResult.notesImported > 0 && (
                        <><span className="font-semibold">{importResult.notesImported.toLocaleString()}</span>{" "}
                        {importResult.notesImported === 1 ? "note" : "notes"}</>
                      )}
                      {importResult.notesImported > 0 && importResult.activitiesImported > 0 && " and "}
                      {importResult.activitiesImported > 0 && (
                        <><span className="font-semibold">{importResult.activitiesImported.toLocaleString()}</span>{" "}
                        {importResult.activitiesImported === 1 ? "activity" : "activities"}</>
                      )}
                      {" "}imported for AI context
                    </p>
                  </div>
                )}
              </div>

              {/* Data quality summary */}
              {importResult.imported > 0 && (
                <div className="rounded-xl border border-border/60 bg-background p-4">
                  <h4 className="text-xs font-semibold text-foreground mb-2.5 flex items-center gap-1.5">
                    <Users className="h-3.5 w-3.5 text-muted-foreground" />
                    Contact Completeness
                  </h4>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="flex items-center justify-between rounded-lg bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2">
                      <span className="text-muted-foreground">Has email</span>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400">{importResult.withEmail}</span>
                    </div>
                    <div className="flex items-center justify-between rounded-lg bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2">
                      <span className="text-muted-foreground">Has phone</span>
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400">{importResult.withPhone}</span>
                    </div>
                    <div className="flex items-center justify-between rounded-lg bg-blue-50 dark:bg-blue-950/30 px-3 py-2">
                      <span className="text-muted-foreground">Both</span>
                      <span className="font-semibold text-blue-700 dark:text-blue-400">{importResult.withBoth}</span>
                    </div>
                    {importResult.withNeither > 0 ? (
                      <div className="flex items-center justify-between rounded-lg bg-amber-50 dark:bg-amber-950/30 px-3 py-2">
                        <span className="text-muted-foreground">Neither</span>
                        <span className="font-semibold text-amber-700 dark:text-amber-400">{importResult.withNeither}</span>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between rounded-lg bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2">
                        <span className="text-muted-foreground">Neither</span>
                        <span className="font-semibold text-emerald-700 dark:text-emerald-400">0 ✓</span>
                      </div>
                    )}
                  </div>
                  {importResult.withNeither > 0 && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-2">
                      {importResult.withNeither} contact{importResult.withNeither === 1 ? " has" : "s have"} no email or phone — you may want to fill those in from the CRM.
                    </p>
                  )}
                </div>
              )}

              <p className="text-center text-sm text-muted-foreground">
                You&apos;re all set. Nothing here needs your attention right now.
              </p>

              {/* Primary CTA */}
              <Button
                className="w-full"
                onClick={() => {
                  setImportOpen(false);
                  resetImport();
                  router.push("/dashboard");
                }}
              >
                Take me to my dashboard →
              </Button>

              {/* Optional power-user nudge */}
              <div className="rounded-lg border border-dashed border-border/60 bg-background/40 p-3.5">
                <p className="text-xs text-muted-foreground leading-relaxed">
                  <span className="font-medium text-foreground">Optional:</span>{" "}
                  Are you actively working any of these imported clients right now?
                  You can flag them as Boarding from the CRM so we&apos;ll keep you on
                  top of follow-ups.
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2 h-7 text-xs"
                  onClick={() => {
                    setImportOpen(false);
                    resetImport();
                  }}
                >
                  Stay here and flag a few →
                </Button>
              </div>

              {/* Warnings (collapsed by default) */}
              {(importResult.errors.length > 0 || importResult.skipped > 0) && (
                <details className="rounded-lg border border-amber-200/60 bg-amber-50/50 p-3 dark:border-amber-800/40 dark:bg-amber-950/20">
                  <summary className="cursor-pointer text-xs font-medium text-amber-800 dark:text-amber-300">
                    {importResult.skipped > 0 && (
                      <>
                        {importResult.skipped.toLocaleString()} skipped
                        {importResult.errors.length > 0 ? " · " : ""}
                      </>
                    )}
                    {importResult.errors.length > 0 && (
                      <>
                        {importResult.errors.length} warning{importResult.errors.length !== 1 ? "s" : ""}
                      </>
                    )}{" "}
                    — click to expand
                  </summary>
                  <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto text-xs text-amber-700 dark:text-amber-400">
                    {importResult.errors.slice(0, 50).map((msg, i) => (
                      <li key={i}>{msg}</li>
                    ))}
                    {importResult.errors.length > 50 && (
                      <li className="font-medium">
                        …and {importResult.errors.length - 50} more
                      </li>
                    )}
                  </ul>
                </details>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ══ Archive Dialog ══ */}
      <Dialog open={archiveDialogOpen} onOpenChange={setArchiveDialogOpen}>
        <DialogContent className="sm:max-w-sm w-[95vw]">
          <DialogHeader>
            <DialogTitle>Move to Hangar</DialogTitle>
            <DialogDescription>
              {selectedClient?.name} will be hidden from your active client list but all their history and deals will be preserved.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <Label className="text-xs text-muted-foreground">Reason for archiving</Label>
            <Select value={archiveReason} onValueChange={(v) => setArchiveReason(v as ArchiveReason)}>
              <SelectTrigger className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="deceased">Deceased</SelectItem>
                <SelectItem value="moved_away">Moved Away</SelectItem>
                <SelectItem value="do_not_contact">Do Not Contact</SelectItem>
                <SelectItem value="other">Other</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setArchiveDialogOpen(false)}>Cancel</Button>
            <Button
              onClick={() => {
                if (selectedClient) handleArchiveClient(selectedClient.id, archiveReason);
              }}
            >
              <Archive className="mr-2 h-4 w-4" />
              Move to Hangar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ══ Delete Dialog ══ */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="sm:max-w-sm w-[95vw]">
          <DialogHeader>
            <DialogTitle>
              {deletePreview?.archived.length ? `Move ${selectedClient?.name} to the Hangar?` : `Permanently delete ${selectedClient?.name}?`}
            </DialogTitle>
            <DialogDescription>
              {deletePreview?.archived.length
                ? "This client has a deal on record or has unsubscribed. Deleting them would erase their opt-out and leave their deals with no client, so they'll be moved to the Hangar instead. You can restore them any time."
                : "Their notes, activity history and checklist items are deleted with them. This can't be undone."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={deleteLoading || !deletePreview}
              onClick={() => {
                if (selectedClient) handleDeleteClient(selectedClient.id);
              }}
            >
              {deleteLoading
                ? "Working…"
                : !deletePreview
                  ? "Checking…"
                  : deletePreview.archived.length
                    ? "Move to Hangar"
                    : "Delete Forever"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ══ Bulk Delete Dialog ══ */}
      <Dialog open={bulkDeleteOpen} onOpenChange={(o) => { if (!bulkLoading) setBulkDeleteOpen(o); }}>
        <DialogContent className="sm:max-w-md w-[95vw]">
          <DialogHeader>
            <DialogTitle>
              Delete {selectedIds.size} client{selectedIds.size === 1 ? "" : "s"}?
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                {!bulkPreview ? (
                  <p className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" />Checking the selected clients…</p>
                ) : (
                  <>
                    {bulkPreview.deleted.length > 0 && (
                      <p>
                        <strong className="text-foreground">{bulkPreview.deleted.length} will be permanently deleted</strong>, with their
                        notes, activity history and checklist items. This can&apos;t be undone.
                      </p>
                    )}
                    {bulkPreview.archived.length > 0 && (
                      <p>
                        <strong className="text-foreground">{bulkPreview.archived.length} will be moved to the Hangar instead</strong>: they
                        have a deal on record or unsubscribed, and deleting them would erase their opt-out or leave their deals with no
                        client. You can restore them any time.
                      </p>
                    )}
                    {bulkPreview.deleted.length + bulkPreview.archived.length === 0 && (
                      <p>None of the selected clients could be found. Refresh the page and try again.</p>
                    )}
                  </>
                )}
              </div>
            </DialogDescription>
          </DialogHeader>
          {bulkPreview && bulkPreview.deleted.length >= BULK_TYPE_TO_CONFIRM && (
            <div className="space-y-1.5">
              <label htmlFor="bulk-delete-confirm" className="text-xs text-muted-foreground">
                Type <strong className="text-foreground">DELETE</strong> to confirm
              </label>
              <Input
                id="bulk-delete-confirm"
                value={bulkConfirmText}
                onChange={(e) => setBulkConfirmText(e.target.value)}
                autoComplete="off"
              />
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" disabled={bulkLoading} onClick={() => setBulkDeleteOpen(false)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={
                bulkLoading ||
                !bulkPreview ||
                bulkPreview.deleted.length + bulkPreview.archived.length === 0 ||
                (bulkPreview.deleted.length >= BULK_TYPE_TO_CONFIRM && bulkConfirmText.trim().toUpperCase() !== "DELETE")
              }
              onClick={() => void runBulkDelete()}
            >
              {bulkLoading
                ? "Working…"
                : bulkPreview && bulkPreview.deleted.length === 0
                  ? `Move ${bulkPreview.archived.length} to Hangar`
                  : `Delete ${bulkPreview?.deleted.length ?? ""}`.trim()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ══ Duplicate Review Dialog ══ */}
      <DuplicateReviewDialog
        open={duplicatesOpen}
        onOpenChange={setDuplicatesOpen}
        clusters={duplicateClusters}
        possiblePairs={possibleDuplicatePairs}
        onDismiss={handleDismissDuplicates}
        clients={localClients.map((c) => ({
          id: c.id,
          name: c.name,
          email: c.email,
          phone: c.phone,
          created_at: c.created_at,
        }))}
        onMerge={handleMergeClients}
      />
    </div>
  );
}

// ── Sub-components ─────────────────────────────────────────────────────────────

function NotesScanCard({
  notesColumn,
  csvRows,
  mapName,
  loading,
  result,
  apply,
  onScan,
  onToggleApply,
}: {
  notesColumn: string;
  csvRows: CsvRow[];
  mapName: string;
  loading: boolean;
  result: { activeRowIndices: number[]; sampledNames: string[] } | null;
  apply: boolean;
  onScan: () => void;
  onToggleApply: (v: boolean) => void;
}) {
  const scannableCount = csvRows.filter((r) => {
    const notes = (r[notesColumn] ?? "").trim();
    const name = mapName ? (r[mapName] ?? "").trim() : "";
    return name && notes && notes.length >= 5;
  }).length;

  return (
    <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/5 p-4 space-y-3">
      <div className="flex items-start gap-3">
        <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500" />
        <div className="flex-1 space-y-1">
          <p className="text-sm font-semibold text-foreground">
            AI notes scan{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </p>
          <p className="text-xs text-muted-foreground">
            We spotted a{" "}
            <strong className="text-foreground">&ldquo;{notesColumn}&rdquo;</strong>{" "}
            column with content on {scannableCount}{" "}
            {scannableCount === 1 ? "contact" : "contacts"}. Want the AI to
            look for active-deal language (&ldquo;showing Saturday&rdquo;,
            &ldquo;offer in&rdquo;, &ldquo;closing March&rdquo;) and flag those
            clients as Boarding?
          </p>
        </div>
      </div>

      {result === null && (
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={loading || scannableCount === 0 || !mapName}
            onClick={onScan}
            className="h-8 text-xs"
          >
            {loading ? (
              <>
                <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                Scanning notes…
              </>
            ) : (
              <>
                <Sparkles className="mr-1.5 h-3 w-3" />
                Scan notes with AI
              </>
            )}
          </Button>
        </div>
      )}

      {result !== null && result.activeRowIndices.length > 0 && (
        <div className="space-y-2 rounded-lg border border-indigo-500/40 bg-background/50 p-3">
          <p className="text-sm font-semibold text-foreground">
            {result.activeRowIndices.length}{" "}
            {result.activeRowIndices.length === 1 ? "contact" : "contacts"}{" "}
            look like active deals
          </p>
          {result.sampledNames.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Examples:{" "}
              <span className="text-foreground">
                {result.sampledNames.slice(0, 5).join(", ")}
                {result.sampledNames.length > 5 ? "…" : ""}
              </span>
            </p>
          )}
          <label className="flex items-center gap-2 pt-1 cursor-pointer">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-border"
              checked={apply}
              onChange={(e) => onToggleApply(e.target.checked)}
            />
            <span className="text-xs text-foreground">
              Flag these as <strong>Boarding</strong> when I import
            </span>
          </label>
        </div>
      )}

      {result !== null && result.activeRowIndices.length === 0 && (
        <p className="text-xs text-muted-foreground italic">
          No active-deal language detected — your import is good to go.
        </p>
      )}
    </div>
  );
}

function SortableHead({
  col,
  label,
  active,
  dir,
  onSort,
  className,
}: {
  col: SortCol;
  label: string;
  active: SortCol;
  dir: SortDir;
  onSort: (col: SortCol) => void;
  className?: string;
}) {
  const isActive = col === active;
  return (
    <TableHead
      onClick={() => onSort(col)}
      className={cn(
        "text-xs font-medium text-muted-foreground uppercase tracking-wide cursor-pointer select-none hover:text-foreground transition-colors whitespace-nowrap",
        className,
      )}
    >
      <span className="inline-flex items-center gap-1">
        {label}
        {isActive ? (
          dir === "asc" ? (
            <ArrowUp className="h-3 w-3 shrink-0" />
          ) : (
            <ArrowDown className="h-3 w-3 shrink-0" />
          )
        ) : (
          <ArrowUpDown className="h-3 w-3 shrink-0 opacity-40" />
        )}
      </span>
    </TableHead>
  );
}

function _SummaryCard({
  icon,
  label,
  value,
  sub,
  accent,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string;
  accent: "blue" | "violet" | "emerald" | "amber";
}) {
  const accentMap = {
    blue:    { topBorder: "border-t-blue-500",    iconBg: "bg-blue-100",    iconColor: "text-blue-600" },
    violet:  { topBorder: "border-t-violet-500",  iconBg: "bg-violet-100",  iconColor: "text-violet-600" },
    emerald: { topBorder: "border-t-emerald-500", iconBg: "bg-emerald-100", iconColor: "text-emerald-600" },
    amber:   { topBorder: "border-t-amber-500",   iconBg: "bg-amber-100",   iconColor: "text-amber-600" },
  };
  const s = accentMap[accent];
  return (
    <Card className={cn("rounded-xl border-t-4 bg-white shadow-sm hover:shadow-md transition-shadow", s.topBorder)}>
      <CardContent className="pt-3 pb-3 px-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {label}
            </span>
            <p className="text-xl font-bold text-foreground tabular-nums leading-tight mt-0.5">
              {value}
            </p>
            <p className="text-[10px] text-muted-foreground mt-0.5">{sub}</p>
          </div>
          <div className={cn("rounded-lg p-2 shrink-0 mt-0.5", s.iconBg)}>
            <span className={s.iconColor}>{icon}</span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// ── Valuation Card ──────────────────────────────────────────────────────────

function ValuationCard({ valuation: v, rank }: { valuation: ClientValuation; rank: number }) {
  const tc = TIER_CONFIG[v.tier];
  // §9.1 band for the 0–100 composite. Gold is reserved for the single #1 client
  // (the top item the list is ranked by) — never every high scorer.
  const isTop = rank === 1;
  const scoreHex =
    v.compositeScore >= 81 ? SEMANTIC.strong
    : v.compositeScore >= 61 ? SEMANTIC.onTrack
    : v.compositeScore >= 41 ? SEMANTIC.watch
    : SEMANTIC.risk;
  return (
    <Card className="rounded-2xl shadow-sm hover:shadow-md transition-shadow">
      <CardContent className="pt-4 pb-3 px-4 space-y-3">
        {/* Header: rank + composite dial + name + tier + LGV */}
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className="text-[11px] font-bold tabular-nums w-4 text-center shrink-0"
            style={{ color: isTop ? GOLD : "#94A3B8" }}
          >
            {rank}
          </span>
          <ScoreDial score={v.compositeScore} size={40} hex={scoreHex} isStrong={isTop} />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-foreground truncate">
                {v.name}
              </span>
              <Badge
                variant="outline"
                className={cn("text-[10px] shrink-0 py-0 font-bold", tc.bg, tc.color, tc.border)}
              >
                {tc.label}
              </Badge>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Lifetime {fmtCurrency(v.lifetimeGCI)} · composite {v.compositeScore}/100
            </p>
          </div>
          <div className="text-right shrink-0">
            <p
              className={cn("text-lg font-bold tabular-nums", !isTop && "text-foreground")}
              style={isTop ? { color: GOLD } : undefined}
            >
              {fmtCurrency(v.lgv)}
            </p>
            <p className="text-[10px] text-muted-foreground">LGV</p>
          </div>
        </div>

        {/* Composite composition bar — what drives this client's value. One
            neutral instrument (a §9.1-restrained slate ramp, dominant factor
            darkest) replacing the former five-colour pill rainbow; the colour
            on this card is reserved for the composite dial's own band. */}
        {(() => {
          const b = v.compositeBreakdown;
          const total = b.lgv + b.health + b.runway + b.velocity + b.tax;
          const segs = [
            { key: "lgv" as const, label: "LGV", shade: "bg-slate-700", value: fmtCompact(v.lgv) },
            { key: "health" as const, label: "Health", shade: "bg-slate-500", value: `${v.healthContributionPct}%` },
            { key: "runway" as const, label: "Runway", shade: "bg-slate-400", value: `${v.runwayImpactMonths.toFixed(1)}mo` },
            { key: "velocity" as const, label: "Velocity", shade: "bg-slate-300", value: v.velocityDays !== null ? `${v.velocityDays}d` : "—" },
            { key: "tax" as const, label: "After Tax", shade: "bg-slate-200", value: `${v.taxEfficiencyCents}¢` },
          ];
          return (
            <div className="space-y-1.5">
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-100" role="img" aria-label="Composite score composition">
                {total > 0 &&
                  segs.map((s) => {
                    const pct = (b[s.key] / total) * 100;
                    if (pct <= 0) return null;
                    return (
                      <div
                        key={s.key}
                        className={s.shade}
                        style={{ width: `${pct}%` }}
                        title={`${s.label}: ${s.value} — ${Math.round(pct)}% of score`}
                      />
                    );
                  })}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {segs.map((s) => (
                  <span key={s.key} className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                    <span className={cn("h-1.5 w-1.5 rounded-sm shrink-0", s.shade)} />
                    <span className="font-semibold text-foreground tabular-nums">{s.value}</span>
                    {s.label}
                  </span>
                ))}
              </div>
            </div>
          );
        })()}

        {/* Insight badges */}
        {v.insights.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {v.insights.map((insight) => (
              <span
                key={insight}
                className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[10px] font-medium text-amber-700"
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                {insight}
              </span>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Inline Edit ──────────────────────────────────────────────────────────────

function InlineEdit({
  label,
  value,
  onSave,
  placeholder = "—",
  type = "text",
  format,
}: {
  label?: string;
  value: string;
  onSave: (value: string) => void;
  placeholder?: string;
  type?: "text" | "date";
  /** How to show a saved value when not editing (e.g. a birthday without a year). */
  format?: (value: string) => string;
}) {
  const [editing, setEditing] = useState(false);
  const [localVal, setLocalVal] = useState(value);

  function commit() {
    setEditing(false);
    if (localVal !== value) onSave(localVal);
  }

  if (editing) {
    return (
      <div>
        {label && <span className="text-[10px] text-muted-foreground block mb-0.5">{label}</span>}
        <Input
          autoFocus
          type={type}
          value={localVal}
          onChange={(e) => setLocalVal(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            // Enter: commit and exit edit mode
            if (e.key === "Enter") { (e.target as HTMLInputElement).blur(); }
            // Tab: let onBlur handle the save; browser naturally moves focus to
            // the next tabIndex={0} InlineEdit, whose onFocus activates it
            if (e.key === "Escape") { e.preventDefault(); setLocalVal(value); setEditing(false); }
          }}
          className="h-7 text-xs"
        />
      </div>
    );
  }

  return (
    <div
      className="cursor-pointer group"
      tabIndex={0}
      onClick={() => { setLocalVal(value); setEditing(true); }}
      onFocus={() => { setLocalVal(value); setEditing(true); }}
    >
      {label && <span className="text-[10px] text-muted-foreground block mb-0.5">{label}</span>}
      <span className={cn(
        "text-xs inline-flex items-center gap-1 group-hover:text-primary transition-colors",
        value ? "text-foreground" : "text-muted-foreground/50",
      )}>
        {value ? (format ? format(value) : value) : placeholder}
        <Pencil className="h-2.5 w-2.5 opacity-0 group-hover:opacity-50 transition-opacity" />
      </span>
    </div>
  );
}
