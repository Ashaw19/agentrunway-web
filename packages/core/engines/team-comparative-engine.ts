/**
 * Team Comparative Engine
 *
 * Generates agent-facing insights that compare an individual agent's
 * performance to team averages. These insights reference the team leader
 * by first name and suggest coaching conversations.
 *
 * Each message claims only what was compared: an agent against an average, or
 * against their own goal. Never a rank, and never a cause.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface TeamComparativeInput {
  /** The individual agent's metrics */
  agent: {
    ytd_gci: number;
    deal_count: number;
    pipeline_count: number;
    pipeline_value: number;
    goal_gci: number | null;
    /** Agent's expense ratio (expenses / GCI). null if Tier 3 / not shared */
    expense_ratio: number | null;
    /** YTD touchpoints (calls + emails + texts + meetings + showings) */
    ytd_touchpoints: number;
  };
  /** Team averages (computed from org_agent_performance) */
  team: {
    avg_ytd_gci: number;
    avg_deal_count: number;
    avg_pipeline_count: number;
    avg_pipeline_value: number;
    avg_expense_ratio: number | null;
    avg_ytd_touchpoints: number;
    member_count: number;
    /**
     * True when these are the rounded averages of the OTHER members
     * (fn_org_team_averages), which is all a non-leader can see.
     */
    others_rounded?: boolean;
  };
  /** Team leader's first name — used in suggestions */
  leaderFirstName: string;
  /** Team name */
  teamName: string;
  /** Seasonal fraction for pace calculations */
  seasonalFraction: number;
}

export interface TeamComparativeInsight {
  id: string;
  category:
    | "pace"
    | "pipeline"
    | "deal_size"
    | "activity"
    | "expense"
    | "coaching";
  severity: "praise" | "info" | "warning";
  title: string;
  message: string;
  /** Priority for sorting (higher = more important) */
  priority: number;
}

// ── Generator ────────────────────────────────────────────────────────────────

export function generateTeamComparativeInsights(
  input: TeamComparativeInput,
  limit: number = 5,
): TeamComparativeInsight[] {
  const { agent, team, leaderFirstName, seasonalFraction } = input;
  const insights: TeamComparativeInsight[] = [];
  const average = team.others_rounded ? "your teammates' average" : "the team average";

  // ── 1. Pace comparison ────────────────────────────────────────────────
  if (agent.goal_gci && agent.goal_gci > 0 && seasonalFraction > 0) {
    const expectedGci = agent.goal_gci * seasonalFraction;
    const agentPace = agent.ytd_gci / expectedGci;
    // Note: team goal data (avg_goal_gci) is not available in the input,
    // so we cannot compute a meaningful team pace. These two compare the
    // agent with their OWN goal, and must not claim anything about the team.

    if (agentPace < 0.75) {
      insights.push({
        id: "pace_behind_team",
        category: "pace",
        severity: "warning",
        title: "Behind your goal pace",
        message: `Your income so far is ${Math.round(agentPace * 100)}% of what your own goal needs by now. Consider going over your potential deals with ${leaderFirstName}.`,
        priority: 90,
      });
    } else if (agentPace >= 1.25) {
      insights.push({
        id: "pace_ahead",
        category: "pace",
        severity: "praise",
        title: "Ahead of your goal pace",
        message: `Your income so far is ${Math.round((agentPace - 1) * 100)}% above what your own goal needs by now.`,
        priority: 50,
      });
    }
  }

  // ── 2. Pipeline coverage comparison ───────────────────────────────────
  if (team.avg_pipeline_count > 0) {
    const agentPipelineRatio =
      agent.pipeline_count > 0
        ? agent.pipeline_count / team.avg_pipeline_count
        : 0;

    if (agentPipelineRatio < 0.5 && agent.deal_count > 0) {
      insights.push({
        id: "pipeline_low_vs_team",
        category: "pipeline",
        severity: "warning",
        title: "Pipeline is light",
        message: `You have ${agent.pipeline_count} potential deal${agent.pipeline_count !== 1 ? "s" : ""}. ${average[0].toUpperCase()}${average.slice(1)} is ${Math.round(team.avg_pipeline_count * 2) / 2}. Consider talking about lead sources with ${leaderFirstName}.`,
        priority: 85,
      });
    } else if (agentPipelineRatio > 2.0) {
      insights.push({
        id: "pipeline_strong",
        category: "pipeline",
        severity: "praise",
        title: "More potential deals than average",
        message: `You have ${agent.pipeline_count} potential deals. That's more than twice ${average}.`,
        priority: 40,
      });
    }
  }

  // ── 3. Deal size comparison ───────────────────────────────────────────
  // Not from rounded averages: one divided by the other can be off by half.
  if (!team.others_rounded && agent.deal_count > 0 && team.avg_deal_count > 0) {
    const agentAvgDeal = agent.ytd_gci / agent.deal_count;
    const teamAvgDeal = team.avg_ytd_gci / team.avg_deal_count;

    if (teamAvgDeal > 0) {
      const ratio = agentAvgDeal / teamAvgDeal;

      if (ratio < 0.7) {
        insights.push({
          id: "deal_size_low",
          category: "deal_size",
          severity: "info",
          title: "Lower commission per deal",
          message: `Your average deal GCI is $${Math.round(agentAvgDeal).toLocaleString()} vs the team average of $${Math.round(teamAvgDeal).toLocaleString()}. Consider whether targeting higher-value listings could boost your earnings — ${leaderFirstName} might have insights on market positioning.`,
          priority: 60,
        });
      } else if (ratio > 1.5) {
        insights.push({
          id: "deal_size_high",
          category: "deal_size",
          severity: "praise",
          title: "Higher commission per deal",
          message: `Your average deal GCI is ${Math.round((ratio - 1) * 100)}% higher than the team average.`,
          priority: 35,
        });
      }
    }
  }

  // ── 4. Activity / touchpoint comparison ───────────────────────────────
  if (team.avg_ytd_touchpoints > 0) {
    const ratio = agent.ytd_touchpoints / team.avg_ytd_touchpoints;

    if (ratio < 0.4) {
      insights.push({
        id: "activity_low",
        category: "activity",
        severity: "warning",
        title: "Low client engagement",
        message: `You've logged ${agent.ytd_touchpoints} client touchpoints this year. ${average[0].toUpperCase()}${average.slice(1)} is ${Math.round(team.avg_ytd_touchpoints)}. Consider reviewing your contact strategy with ${leaderFirstName}.`,
        priority: 75,
      });
    } else if (ratio > 2.0) {
      insights.push({
        id: "activity_high",
        category: "activity",
        severity: "praise",
        title: "Above average client contact",
        message: `You've logged ${agent.ytd_touchpoints} client touchpoints this year. That's more than twice ${average}.`,
        priority: 30,
      });
    }
  }

  // ── 5. Expense ratio comparison (only if Tier 2 data shared) ──────────
  if (
    agent.expense_ratio !== null &&
    team.avg_expense_ratio !== null &&
    team.avg_expense_ratio > 0
  ) {
    const diff =
      ((agent.expense_ratio - team.avg_expense_ratio) /
        team.avg_expense_ratio) *
      100;

    if (diff > 20) {
      insights.push({
        id: "expense_high_vs_team",
        category: "expense",
        severity: "info",
        title: "Higher expense ratio",
        message: `Your expense ratio is ${Math.round(diff)}% higher than ${average}. Consider discussing your expense strategy with ${leaderFirstName} — there may be cost-saving opportunities.`,
        priority: 55,
      });
    } else if (diff < -20) {
      insights.push({
        id: "expense_efficient",
        category: "expense",
        severity: "praise",
        title: "Efficient operations",
        message: `Your expense ratio is ${Math.round(Math.abs(diff))}% lower than ${average}.`,
        priority: 25,
      });
    }
  }

  // Sort by priority (highest first) and limit
  return insights.sort((a, b) => b.priority - a.priority).slice(0, limit);
}
