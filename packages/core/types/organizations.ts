// ── Organization Types ──────────────────────────────────────────────────────
// Multi-tenant architecture for brokerages and standalone teams.
// Matches enums and tables from migration 00033_organizations.sql.
// ────────────────────────────────────────────────────────────────────────────

// ── Enums ──────────────────────────────────────────────────────────────────

export type OrgType = "brokerage" | "team";

export type OrgMemberRole = "owner" | "admin" | "team_leader" | "agent";

/**
 * Who leads an organization: sees every member's figures, the reports and the
 * audit log, and manages members, invitations and settings. The database uses
 * the same three roles (private.my_led_org_ids, migration 00217), so changing
 * this list needs a migration too.
 */
export const ORG_LEADER_ROLES = ["owner", "admin", "team_leader"] as const satisfies readonly OrgMemberRole[];

export function isOrgLeader(role: string | null | undefined): boolean {
  return (ORG_LEADER_ROLES as readonly string[]).includes(role ?? "");
}

export type OrgMemberStatus = "active" | "pending" | "suspended" | "departed";

export type DataSharingTier = "tier1" | "tier2";

export type AuditAction =
  | "member_invited"
  | "member_joined"
  | "member_removed"
  | "member_departed"
  | "member_role_changed"
  | "consent_granted"
  | "consent_revoked"
  | "settings_changed"
  | "performance_viewed"
  | "export_requested";

// ── Display Labels ─────────────────────────────────────────────────────────

export const ORG_TYPE_LABELS: Record<OrgType, string> = {
  brokerage: "Brokerage",
  team: "Team",
};

export const ORG_MEMBER_ROLE_LABELS: Record<OrgMemberRole, string> = {
  owner: "Owner",
  admin: "Admin",
  team_leader: "Team Leader",
  agent: "Agent",
};

export const ORG_MEMBER_STATUS_LABELS: Record<OrgMemberStatus, string> = {
  active: "Active",
  pending: "Pending",
  suspended: "Suspended",
  departed: "Departed",
};

export const DATA_SHARING_TIER_LABELS: Record<DataSharingTier, string> = {
  tier1: "Basic",
  tier2: "Extended (adds GCI by month)",
};

export const AUDIT_ACTION_LABELS: Record<AuditAction, string> = {
  member_invited: "Member Invited",
  member_joined: "Member Joined",
  member_removed: "Member Removed",
  member_departed: "Member Departed",
  member_role_changed: "Role Changed",
  consent_granted: "Consent Granted",
  consent_revoked: "Consent Revoked",
  settings_changed: "Settings Changed",
  performance_viewed: "Performance Viewed",
  export_requested: "Export Requested",
};

// ── Row Types ──────────────────────────────────────────────────────────────

export interface Organization {
  id: string;
  name: string;
  slug: string;
  type: OrgType;
  owner_id: string;
  logo_url: string | null;
  anonymize_agents: boolean;
  max_seats: number;
  subscription_status: string;
  org_goal_gci: number | null;
  /** Stripe billing fields (added by migration 00059) */
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  billing_email: string | null;
  is_beta: boolean;
  /**
   * When the org was deliberately converted from beta (is_beta=true) to
   * billable (is_beta=false). NULL = never converted. Added by migration
   * 00151; set by lib/actions/beta-conversion.ts. Non-billing-sensitive, so
   * it is exposed to plain members via the column-level SELECT grant.
   */
  beta_converted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrganizationMember {
  id: string;
  org_id: string;
  user_id: string;
  role: OrgMemberRole;
  status: OrgMemberStatus;
  data_sharing_tier: DataSharingTier;
  consent_granted_at: string | null;
  consent_version: number | null;
  joined_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrganizationInvitation {
  id: string;
  org_id: string;
  email: string;
  role: OrgMemberRole;
  token: string;
  invited_by: string;
  accepted_at: string | null;
  expires_at: string;
  created_at: string;
}

export interface SecurityAuditEntry {
  id: string;
  org_id: string;
  actor_id: string;
  action: AuditAction;
  target_user_id: string | null;
  metadata: Record<string, unknown>;
  ip_address: string | null;
  created_at: string;
}

// ── VIEW Type (org_agent_performance) ──────────────────────────────────────
// A leader gets one row per active member; any other member gets only their
// own row (00217).

export interface OrgAgentPerformance {
  org_id: string;
  user_id: string;
  role: OrgMemberRole;
  status: OrgMemberStatus;
  data_sharing_tier: DataSharingTier;

  // Tier 1 — always visible to leaders
  ytd_gci: number;
  deal_count: number;
  pipeline_count: number;
  pipeline_value: number;
  goal_gci: number;
  experience_years: number | null;

  // Tier 2 — only if agent opted in (null otherwise)
  monthly_gci: Record<string, number> | null;

  // Display
  agent_name: string;
  avatar_url: string;
}

/**
 * One row from fn_org_team_averages: anonymous, for members who can't see
 * teammates. It averages the OTHER members only, rounded (dollars to 5,000,
 * counts to a half), and a figure is null unless at least 3 of them contributed
 * to it, because an average built on one person is that person's figure.
 * member_count includes the caller (00218).
 */
export interface OrgTeamAverages {
  member_count: number;
  avg_ytd_gci: number | null;
  avg_deal_count: number | null;
  avg_pipeline_count: number | null;
  avg_pipeline_value: number | null;
}

// ── What sharing means ─────────────────────────────────────────────────────
// Every column leaders can read about a member, and the words the consent
// page uses for it. The guard test (apps/web/lib/__tests__/
// org-team-privacy.test.ts) reads the migrations and fails when a column is
// shared without a line here. If you add one, raise CURRENT_CONSENT_VERSION.

export interface SharingLine {
  text: string;
  /** "source.column" for each database column this line discloses. */
  columns: readonly string[];
}

export const TEAM_SHARING_DISCLOSURE: {
  basic: readonly SharingLine[];
  extended: readonly SharingLine[];
  never: readonly string[];
} = {
  basic: [
    {
      text: "Your name, profile photo, role and sharing level",
      columns: ["performance.agent_name", "performance.avatar_url", "performance.role", "performance.status", "performance.data_sharing_tier"],
    },
    {
      text: "This year's closed GCI and number of closed deals",
      columns: ["performance.ytd_gci", "performance.deal_count"],
    },
    {
      text: "The number of potential deals in your pipeline and their estimated commission",
      columns: ["performance.pipeline_count", "performance.pipeline_value"],
    },
    {
      text: "Your income goal and years of experience",
      columns: ["performance.goal_gci", "performance.experience_years"],
    },
    {
      text: "Pending sales (accepted but not closed): how many, their total sale price, the average commission rate and the nearest closing date",
      columns: ["pending.pending_count", "pending.pending_value", "pending.avg_probability", "pending.nearest_close"],
    },
    {
      text: "How many calls, emails, texts, meetings and showings you logged this year, the date of the latest one, and how many active clients you have",
      columns: [
        "activity.total_activities", "activity.calls", "activity.emails", "activity.texts", "activity.meetings",
        "activity.showings", "activity.active_clients", "activity.last_activity_at",
      ],
    },
    {
      text: "Whether you entered expenses and uploaded receipts this quarter, and how many expense categories you use (no amounts)",
      columns: ["expenses.has_expenses_this_quarter", "expenses.expense_category_count", "expenses.has_receipt_uploads"],
    },
  ],
  extended: [
    { text: "This year's closed GCI by month", columns: ["performance.monthly_gci"] },
  ],
  never: [
    "Client names, contact details and notes",
    "Property addresses",
    "Tax figures",
    "Expense amounts and expense ratios",
    "Commission splits and cash reserves",
    "Earnings from previous years",
  ],
};

// ── Context (passed through layout to sidebar) ─────────────────────────────

export interface OrgContext {
  org: Organization;
  membership: OrganizationMember;
  isAdmin: boolean;
  isOwner: boolean;
}

// ── Consent version constant ───────────────────────────────────────────────
// Increment when consent disclosure text changes materially.
// 2 (2026-12-19): lists everything leaders can see, drops the expense ratio
// that was promised at Tier 2 and never shared, and says teammates see only
// anonymous averages.
export const CURRENT_CONSENT_VERSION = 2;

// ── Org Dashboard Types ───────────────────────────────────────────────────

export type OrgDashboardTab = "overview" | "leaderboard" | "trends" | "insights";

export type PaceStatus = "ahead" | "on-track" | "behind" | "no-goal";

export type OrgInsightSeverity = "critical" | "warning" | "info" | "praise";

export type LeaderboardSortKey =
  | "ytd_gci"
  | "deal_count"
  | "pipeline_value"
  | "avg_deal_size"
  | "goal_progress";

export interface OrgInsight {
  id: string;
  severity: OrgInsightSeverity;
  title: string;
  message: string;
  agentName?: string;
  agentId?: string;
  priority: number; // 0–100, higher = more urgent
}

export interface LeaderboardFilters {
  role: OrgMemberRole | "all";
  paceStatus: PaceStatus | "all";
  cohort: string; // "all" | Cohort values from benchmark engine
  search: string;
}

export const PACE_STATUS_LABELS: Record<PaceStatus, string> = {
  ahead: "Ahead",
  "on-track": "On Track",
  behind: "Behind",
  "no-goal": "No Goal Set",
};

export const ORG_INSIGHT_SEVERITY_COLORS: Record<OrgInsightSeverity, string> = {
  critical: "text-red-500 bg-red-500/10 border-red-500/20", // §9.1 risk (was rose)
  warning: "text-amber-500 bg-amber-500/10 border-amber-500/20",
  info: "text-blue-500 bg-blue-500/10 border-blue-500/20",
  praise: "text-emerald-500 bg-emerald-500/10 border-emerald-500/20",
};
