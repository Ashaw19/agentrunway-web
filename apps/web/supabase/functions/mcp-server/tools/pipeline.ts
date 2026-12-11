import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { McpTool } from "./index.ts";
import { PIPELINE_STAGE_DEFAULTS } from "../../_shared/core/types/database.ts";
import { atlanticYear } from "../../_shared/core/lib/local-date.ts";
import { expectedCloseText } from "../../_shared/core/lib/close-quarter.ts";

/**
 * What a pipeline row is, in the agent's words (Andrew, 2026-12-11: "Those
 * are not even deals. They are in my pipeline as potential deals."). Every
 * row here is a potential deal until it closes; closed deals are
 * transactions (get_transactions). Sent with every answer so an assistant
 * never calls these deals.
 */
export const PIPELINE_ABOUT =
  "These are potential deals in the agent's pipeline, not deals. Nothing here has closed. Call them potential deals. " +
  "Leads and showings have nothing signed; offer, conditional and firm are under negotiation or contract but not closed. " +
  "Closed deals are transactions (get_transactions). Listing appointments and referrals not yet in the pipeline are opportunities (list_opportunities).";

/** One line per stage saying what has (and has not) happened. */
export const STAGE_STATUS: Record<string, string> = {
  lead: "Potential deal: a lead, nothing signed",
  showing: "Potential deal: showings under way, nothing signed",
  offer: "Potential deal: offer made, not accepted yet",
  conditional: "Potential deal: accepted with conditions, not firm yet",
  firm: "Potential deal: firm, not closed yet",
};

/**
 * That calendar year's GCI goal from income_goals, or null when the year has
 * no goal (no row, or a row set to $0). Years never carry forward. Mirrors
 * apps/web lib/income-goals.ts goalForYear and SQL income_goal_for_year().
 */
export function goalForYear(rows: ReadonlyArray<{ year: number; goal_gci: number | string | null }>, year: number): number | null {
  const row = rows.find((r) => Number(r.year) === year);
  const goal = row ? Number(row.goal_gci) || 0 : 0;
  return goal > 0 ? goal : null;
}

export function coverageInterpretation(ratio: number | null): string | null {
  return ratio == null ? null
    : ratio >= 1.5 ? "Coverage at or above 1.5× goal"
    : ratio >= 1.0 ? "Coverage at or above 1.0× goal"
    : ratio >= 0.6 ? "Coverage between 0.6× and 1.0× goal"
    : "Coverage below 0.6× goal";
}

const STAGE_DEFAULTS: Record<string, number> = PIPELINE_STAGE_DEFAULTS;

// Matches analytics.ts. `.neq("stage","closed")` used to be the filter here,
// which let `lost` deals through — and a lost deal RETAINS its
// probability_override, so a prospect abandoned at 75% kept contributing 75%
// weighted GCI to the Connector's forecast. #258 fixed analytics.ts and
// missed its sibling.
const TERMINAL_STAGES = "(closed,lost)";

export function getPipelineTools(supabase: SupabaseClient, userId: string): McpTool[] {
  return [
    // ── get_pipeline ────────────────────────────────────────────────────
    {
      name: "get_pipeline",
      description:
        "Returns the agent's pipeline: potential deals (not closed, most not signed) with their stage, what has happened so far, estimated GCI, probability, expected close date and client name. Call them potential deals, never deals.",
      inputSchema: {
        type: "object",
        properties: {
          stage: {
            type: "string",
            enum: ["lead", "showing", "offer", "conditional", "firm"],
            description: "Filter to a specific pipeline stage. Omit for every potential deal in the pipeline.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: "Pipeline (potential deals)",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (args) => {
        const { stage } = args as { stage?: string };

        let query = supabase
          .from("pipeline_deals")
          .select("id, address, estimated_price, estimated_commission_pct, stage, side, probability_override, expected_close_date, client_name, notes, created_at")
          .eq("user_id", userId)
          .not("stage", "in", TERMINAL_STAGES)
          .order("stage", { ascending: false }); // firm first

        if (stage) query = query.eq("stage", stage);

        const { data, error } = await query;
        if (error) throw error;

        const potentialDeals = (data ?? []).map((d) => {
          const prob = d.probability_override ?? STAGE_DEFAULTS[d.stage] ?? STAGE_DEFAULTS.lead;
          const estGCI = (d.estimated_price ?? 0) * (d.estimated_commission_pct ?? 0.025);
          return {
            id: d.id,
            address: d.address,
            stage: d.stage,
            status: STAGE_STATUS[d.stage] ?? "Potential deal",
            side: d.side,
            estimated_price: d.estimated_price,
            estimated_gci: Math.round(estGCI),
            weighted_gci: Math.round(estGCI * prob),
            probability_pct: Math.round(prob * 100),
            expected_close_date: d.expected_close_date,
            // Quarter until firm (Andrew 2026-12-11); the exact date once firm.
            expected_close: expectedCloseText(d.expected_close_date, d.stage, (iso) => iso),
            client_name: d.client_name,
          };
        });

        const totalWeighted = potentialDeals.reduce((s, d) => s + d.weighted_gci, 0);
        const totalEstimated = potentialDeals.reduce((s, d) => s + d.estimated_gci, 0);

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              about: PIPELINE_ABOUT,
              potential_deal_count: potentialDeals.length,
              total_estimated_gci: totalEstimated,
              total_weighted_gci: totalWeighted,
              filter_stage: stage ?? "all",
              potential_deals: potentialDeals,
            }, null, 2),
          }],
        };
      },
    },

    // ── get_pipeline_forecast ───────────────────────────────────────────
    {
      name: "get_pipeline_forecast",
      description:
        "Returns the pipeline of potential deals by stage, and by the calendar year each is expected to close, with weighted GCI against that year's own income goal (years never borrow another year's goal). Potential deals are not closed or signed deals; call them potential deals.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "Pipeline Forecast (potential deals)",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async () => {
        const [pipelineRes, goalsRes] = await Promise.all([
          supabase
            .from("pipeline_deals")
            .select("estimated_price, estimated_commission_pct, stage, probability_override, expected_close_date")
            .eq("user_id", userId)
            .not("stage", "in", TERMINAL_STAGES),
          supabase
            .from("income_goals")
            .select("year, goal_gci")
            .eq("user_id", userId),
        ]);

        if (pipelineRes.error) throw pipelineRes.error;
        if (goalsRes.error) throw goalsRes.error;
        const rows = pipelineRes.data ?? [];
        const goals = (goalsRes.data ?? []) as Array<{ year: number; goal_gci: number | string | null }>;

        const gciOf = (d: { estimated_price: number | null; estimated_commission_pct: number | null }) =>
          (d.estimated_price ?? 0) * (d.estimated_commission_pct ?? 0.025);
        const probOf = (d: { stage: string; probability_override: number | null }) =>
          d.probability_override ?? STAGE_DEFAULTS[d.stage] ?? STAGE_DEFAULTS.lead;

        // Stage summary
        const stageOrder = ["lead", "showing", "offer", "conditional", "firm"];
        const stageSummary = stageOrder.map((stage) => {
          const inStage = rows.filter((d) => d.stage === stage);
          return {
            stage,
            status: STAGE_STATUS[stage],
            default_probability_pct: Math.round((STAGE_DEFAULTS[stage] ?? STAGE_DEFAULTS.lead) * 100),
            potential_deal_count: inStage.length,
            estimated_gci: Math.round(inStage.reduce((s, d) => s + gciOf(d), 0)),
            weighted_gci: Math.round(inStage.reduce((s, d) => s + gciOf(d) * probOf(d), 0)),
          };
        });

        // By the calendar year each is expected to close, against that year's goal.
        const currentYear = atlanticYear();
        const yearOf = (d: { expected_close_date: string | null }) => {
          const y = Number(String(d.expected_close_date ?? "").slice(0, 4));
          return Number.isInteger(y) && y > 1900 ? y : null;
        };
        const years = [...new Set(rows.map(yearOf).filter((y): y is number => y !== null))].sort((a, b) => a - b);
        const byCloseYear = years.map((year) => {
          const inYear = rows.filter((d) => yearOf(d) === year);
          const weighted = Math.round(inYear.reduce((s, d) => s + gciOf(d) * probOf(d), 0));
          const goal = goalForYear(goals, year);
          const ratio = goal ? Math.round((weighted / goal) * 100) / 100 : null;
          return {
            year,
            potential_deal_count: inYear.length,
            weighted_gci: weighted,
            goal_gci: goal,
            goal_note: goal ? null : `No income goal is set for ${year}.`,
            coverage_ratio: ratio,
            coverage_interpretation: coverageInterpretation(ratio),
          };
        });
        const undated = rows.filter((d) => yearOf(d) === null);

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              about: PIPELINE_ABOUT,
              current_year: currentYear,
              potential_deal_count: rows.length,
              total_estimated_gci: stageSummary.reduce((s, r) => s + r.estimated_gci, 0),
              total_weighted_gci: stageSummary.reduce((s, r) => s + r.weighted_gci, 0),
              // Coverage is per close year only: a potential deal closing next
              // year is never measured against this year's goal.
              by_close_year: byCloseYear,
              no_expected_close_date: {
                potential_deal_count: undated.length,
                weighted_gci: Math.round(undated.reduce((s, d) => s + gciOf(d) * probOf(d), 0)),
              },
              by_stage: stageSummary,
            }, null, 2),
          }],
        };
      },
    },
  ];
}
