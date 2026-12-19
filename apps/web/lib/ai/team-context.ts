import type { SupabaseClient } from "@supabase/supabase-js";
import { generateTeamComparativeInsights } from "@agent-runway/core/engines";
import { dayOfYear } from "@agent-runway/core/engines/projection-engine";
import { atlanticNoon } from "@agent-runway/core/lib/local-date";
import { fmtCurrency } from "@/lib/formatters";
import { isOrgLeader, type OrgAgentPerformance, type OrgTeamAverages } from "@/lib/types/organizations";

// The team part of the Flight Crew's context.
//
// A leader's chat works from every member's row. Any other member's chat gets
// their own row and anonymous averages only: what reaches the model can be
// repeated by it, so a teammate's name or figure must not be in the prompt.
// The database enforces the same split (00217); buildTeamContext drops other
// people's rows for a non-leader anyway.

export type TeamPerformanceRow = Pick<
  OrgAgentPerformance,
  "user_id" | "agent_name" | "role" | "ytd_gci" | "deal_count" | "pipeline_count" | "pipeline_value" | "goal_gci"
>;

export interface TeamActivityRow {
  user_id: string;
  total_activities: number;
}

export interface TeamContextInput {
  userId: string;
  role: string;
  teamName: string;
  /** Rows the caller may read: the whole team for a leader, else their own. */
  rows: TeamPerformanceRow[];
  /** Anonymous averages, for a member who isn't a leader. */
  averages: OrgTeamAverages | null;
  /** Per-member activity totals, for a leader. */
  activity: TeamActivityRow[];
  seasonalFraction: number;
}

export function buildTeamContext(input: TeamContextInput): string {
  return isOrgLeader(input.role) ? leaderContext(input) : memberContext(input);
}

function average(values: number[]): number {
  return values.length > 0 ? values.reduce((s, v) => s + v, 0) / values.length : 0;
}

function insightLines(
  own: TeamPerformanceRow,
  ownTouchpoints: number,
  team: { gci: number; deals: number; pipelineCount: number; pipelineValue: number; touchpoints: number; members: number; othersRounded?: boolean },
  leaderName: string,
  input: TeamContextInput,
): string {
  const insights = generateTeamComparativeInsights(
    {
      agent: {
        ytd_gci: Number(own.ytd_gci ?? 0),
        deal_count: own.deal_count ?? 0,
        pipeline_count: own.pipeline_count ?? 0,
        pipeline_value: Number(own.pipeline_value ?? 0),
        goal_gci: own.goal_gci ?? null,
        expense_ratio: null, // not shared at any tier
        ytd_touchpoints: ownTouchpoints,
      },
      team: {
        avg_ytd_gci: team.gci,
        avg_deal_count: team.deals,
        avg_pipeline_count: team.pipelineCount,
        avg_pipeline_value: team.pipelineValue,
        avg_expense_ratio: null,
        avg_ytd_touchpoints: team.touchpoints,
        member_count: team.members,
        others_rounded: team.othersRounded,
      },
      leaderFirstName: leaderName,
      teamName: input.teamName,
      seasonalFraction: input.seasonalFraction,
    },
    3,
  );
  if (insights.length === 0) return "";
  return (
    `\n\nTEAM COMPARATIVE INSIGHTS (pre-computed — surface these when relevant):\n` +
    insights.map((i) => `[${i.severity.toUpperCase()}] ${i.title}: ${i.message}`).join("\n")
  );
}

function memberContext(input: TeamContextInput): string {
  const { averages } = input;
  if (!averages || averages.member_count <= 1) return "";

  const lines = [
    averages.avg_ytd_gci != null ? `Teammates' Avg YTD GCI: ${fmtCurrency(Number(averages.avg_ytd_gci))} (rounded to the nearest $5,000)` : null,
    averages.avg_deal_count != null ? `Teammates' Avg Closed Deals: ${Number(averages.avg_deal_count)} (rounded to the nearest half)` : null,
    averages.avg_pipeline_count != null ? `Teammates' Avg Potential Deals: ${Number(averages.avg_pipeline_count)} (rounded to the nearest half)` : null,
  ].filter(Boolean);

  let out = `\n\nTEAM CONTEXT (${input.teamName}, ${averages.member_count} members):
${lines.length > 0 ? lines.join("\n") : "Team averages: not available yet. One appears once at least 3 other members have a figure to average."}
IMPORTANT: This agent can see only their own figures and these anonymous averages of the other members. Teammates' individual figures, names and rankings are not available to you. If asked, say that only the team's leaders can see individual figures, and never guess or work one out.`;

  const own = input.rows.find((r) => r.user_id === input.userId);
  if (own) {
    out += insightLines(
      own,
      0,
      {
        // A hidden average goes in as 0, which the engine skips.
        gci: Number(averages.avg_ytd_gci ?? 0),
        deals: Number(averages.avg_deal_count ?? 0),
        pipelineCount: Number(averages.avg_pipeline_count ?? 0),
        pipelineValue: Number(averages.avg_pipeline_value ?? 0),
        touchpoints: 0,
        members: averages.member_count,
        othersRounded: true,
      },
      "your team leader",
      input,
    );
  }
  return out;
}

function leaderContext(input: TeamContextInput): string {
  const { rows, activity } = input;
  if (rows.length <= 1) return "";

  const leader = rows.find((m) => m.role === "owner" || m.role === "team_leader");
  const leaderName = leader?.agent_name?.split(" ")[0] ?? "your team lead";
  const team = {
    gci: average(rows.map((m) => Number(m.ytd_gci ?? 0))),
    deals: average(rows.map((m) => m.deal_count ?? 0)),
    pipelineCount: average(rows.map((m) => m.pipeline_count ?? 0)),
    pipelineValue: average(rows.map((m) => Number(m.pipeline_value ?? 0))),
    touchpoints: average(activity.map((a) => Number(a.total_activities ?? 0))),
    members: rows.length,
  };

  let out = `\n\nTEAM CONTEXT (${input.teamName}, ${rows.length} agents):
Team Leader: ${leaderName}
Team Avg YTD GCI: ${fmtCurrency(team.gci)}
Team Avg Closed Deals: ${Math.round(team.deals)}
Team Avg Potential Deals: ${Math.round(team.pipelineCount)}
IMPORTANT: When comparing this agent to team averages, always reference ${leaderName} by name (not "team lead" or "your manager"). Suggest discussions with ${leaderName} when coaching opportunities arise.`;

  const own = rows.find((m) => m.user_id === input.userId);
  if (own) {
    const ownTouchpoints = Number(activity.find((a) => a.user_id === input.userId)?.total_activities ?? 0);
    out += insightLines(own, ownTouchpoints, team, leaderName, input);
  }

  // Leader nudge: members who haven't entered anything yet.
  const inactive = rows.filter(
    (m) => m.user_id !== input.userId && (m.deal_count ?? 0) === 0 && (m.pipeline_count ?? 0) === 0,
  );
  if (inactive.length > 0) {
    const names = inactive.map((m) => m.agent_name?.split(" ")[0] ?? "an agent").join(", ");
    out +=
      `\n\n[INACTIVE MEMBERS] ${inactive.length} of ${rows.length - 1} agents ` +
      `(${names}) have no transactions or potential deals yet. ` +
      `If the topic is relevant, gently suggest the leader check in with them about getting started — ` +
      `entering even one potential deal or past transaction helps unlock their dashboard insights. ` +
      `Keep the tone encouraging, not critical.`;
  }
  return out;
}

/** Reads what the caller is allowed to read, then builds the context. */
export async function loadTeamContext(
  supabase: SupabaseClient,
  userId: string,
  membership: { org_id: string; role: string; organizations: unknown },
): Promise<string> {
  const leader = isOrgLeader(membership.role);
  const orgData = membership.organizations as { name: string } | { name: string }[] | null;
  const teamName = (Array.isArray(orgData) ? orgData[0]?.name : orgData?.name) ?? "your team";

  let performance = supabase
    .from("org_agent_performance")
    .select("user_id, agent_name, role, ytd_gci, deal_count, pipeline_count, pipeline_value, goal_gci")
    .eq("org_id", membership.org_id);
  if (!leader) performance = performance.eq("user_id", userId);

  const [{ data: rows }, { data: activity }, { data: averages }] = await Promise.all([
    performance,
    // Leaders only: the function refuses anyone else.
    leader
      ? supabase.rpc("fn_org_crm_activity_summary", { p_org_id: membership.org_id })
      : Promise.resolve({ data: null }),
    leader
      ? Promise.resolve({ data: null })
      : supabase.rpc("fn_org_team_averages", { p_org_id: membership.org_id }).maybeSingle(),
  ]);

  return buildTeamContext({
    userId,
    role: membership.role,
    teamName,
    rows: (rows ?? []) as TeamPerformanceRow[],
    averages: averages as OrgTeamAverages | null,
    activity: (activity ?? []) as TeamActivityRow[],
    seasonalFraction: Math.max(dayOfYear(atlanticNoon()) / 365, 0.01),
  });
}
