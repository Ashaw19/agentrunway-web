import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { McpTool } from "./index.ts";
import { calculate as calculateTax, type Province } from "../lib/canadian-tax-engine.ts";
import {
  computeProjectedNetForTax,
  type EffectiveCashSettingsSlice,
  type SplitPreset,
} from "../lib/effective-cash.ts";
import {
  computeHSTNetOwing,
  gstHstLabel,
  gstHstRate,
} from "../lib/hst-engine.ts";
// The core helper (not the mirror): it takes the HST commission statements
// show (transactions.commission_hst), as the web does.
import { taxYearFiguresNote } from "../../_shared/core/tax-copy/engine-tables.ts";
import { computeHSTCollected } from "../../_shared/core/engines/hst-engine.ts";
import { statementHstShare } from "../../_shared/core/engines/commission-hst-engine.ts";
import {
  computeListingWeightedGCI,
  projectedYearEndGCI,
  projectedYearEndTransactions,
  seasonalFractionElapsed,
} from "../lib/projection-engine.ts";
import { CANONICAL_TAX_DISCLAIMER } from "../lib/constants.ts";
import { loadExpenseInputs, vehicleUseSummary } from "../lib/expense-inputs.ts";
import { getFilingPeriods } from "../../_shared/core/engines/filing-period-engine.ts";
import { atlanticISODate, atlanticYear } from "../../_shared/core/lib/local-date.ts";
import {
  incomeReportingMethod,
  taxYearGCIAdjustment,
  taxYearProjectedGCI,
} from "../../_shared/core/engines/tax-year.ts";

// Canonical stage probabilities — mirrors packages/core/types/database.ts
// PIPELINE_STAGE_DEFAULTS. `lost: 0.0` was added there by migration 00154 and
// must stay in sync here: without it, a lost deal misses this map, falls to the
// unknown-stage fallback, and gets forecast as a live deal.
const PIPELINE_STAGE_DEFAULTS: Record<string, number> = {
  lead: 0.1, showing: 0.25, offer: 0.5, conditional: 0.75, firm: 0.9, closed: 1.0, lost: 0.0,
};

// Terminal stages are excluded from every fetch below; a deal in one of them is
// either already a transaction ('closed') or dead ('lost').
const TERMINAL_STAGES = "(closed,lost)";

// ── Shared dashboard-parity fetch + seasonal weights ─────────────────────────
//
// The dashboard derives the projection from a SEASONAL fraction (agent-specific
// quarter weights from history, else national, else uniform) and feeds
// `pipelineWeighted + listingWeighted` into projectedYearEndGCI. The MCP tools
// must mirror that exactly or the Connector disagrees with the dashboard.
// These helpers centralize the dashboard's seasonal-weights derivation so all
// three analytics tools share one definition.
// See memory/findings/dashboard_metric_divergence_fix_2026-06-26.md.

/**
 * Derive seasonal quarter weights the same way the dashboard does:
 *   1. agent-specific (avg of history_items.quarter_gci when ≥2 years have data)
 *   2. else national_quarter_pcts (when use_national_seasonality)
 *   3. else uniform [0.25,0.25,0.25,0.25]
 * Returns fractions (sum ≈ 1); seasonalFractionElapsed normalizes regardless.
 */
function deriveSeasonalWeights(
  historyRows: Array<{ quarter_gci?: number[] | null }> | null | undefined,
  useNationalSeasonality: boolean | null | undefined,
  nationalQuarterPcts: number[] | null | undefined,
): number[] {
  const withData = (historyRows ?? []).filter((h) =>
    (h.quarter_gci ?? []).some((v) => (v ?? 0) > 0),
  );
  if (withData.length >= 2) {
    const avgQ = [0, 1, 2, 3].map((q) =>
      withData.reduce((sum, h) => sum + ((h.quarter_gci ?? [])[q] ?? 0), 0) / withData.length,
    );
    const total = avgQ.reduce((a, b) => a + b, 0);
    if (total > 0) return avgQ.map((v) => v / total);
  }
  if (useNationalSeasonality) {
    return nationalQuarterPcts ?? [0.25, 0.25, 0.25, 0.25];
  }
  return [0.25, 0.25, 0.25, 0.25];
}

export function getAnalyticsTools(supabase: SupabaseClient, userId: string): McpTool[] {
  return [
    // ── get_dashboard_kpis ──────────────────────────────────────────────────
    {
      name: "get_dashboard_kpis",
      description:
        "Returns the agent's key performance indicators for the current year: YTD GCI, transaction count, pipeline value, expenses, goal progress, and projected year-end GCI.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "Dashboard KPIs",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async () => {
        const now = new Date();
        // Atlantic year: from 8 pm Atlantic on Dec 31 the UTC year is already next year.
        const yearStart = `${atlanticYear(now)}-01-01`;
        const today = atlanticISODate(now);

        const [settingsRes, txRes, pipelineRes, expenseInputs, listingRes, historyRes] = await Promise.all([
          supabase
            .from("user_settings")
            .select("goal_gci, goal_transactions, ytd_gci, ytd_transactions, province, use_national_seasonality, national_quarter_pcts")
            .eq("user_id", userId)
            .maybeSingle(),
          supabase
            .from("transactions")
            .select("sale_price, commission_pct, gci_override, team_split_pct, date, status")
            .eq("user_id", userId)
            .eq("status", "closed")
            .gte("date", yearStart)
            .lte("date", today),
          supabase
            .from("pipeline_deals")
            .select("estimated_price, estimated_commission_pct, stage, probability_override")
            .eq("user_id", userId)
            .not("stage", "in", TERMINAL_STAGES),
          // Receipts, recurring expenses and the legacy monthly estimate: the
          // dashboard's tables and filters (lib/expense-inputs.ts).
          loadExpenseInputs(supabase, userId, now),
          // Active listing appointments — same scheduled/active set the dashboard reads.
          supabase
            .from("listing_appointments")
            .select("estimated_list_price, estimated_commission_pct, status")
            .eq("user_id", userId)
            .in("status", ["scheduled", "active"]),
          supabase
            .from("history_items")
            .select("quarter_gci")
            .eq("user_id", userId),
        ]);

        const settings = settingsRes.data;
        const transactions = txRes.data ?? [];
        const deals = pipelineRes.data ?? [];
        const listings = listingRes.data ?? [];
        const history = historyRes.data ?? [];

        // YTD GCI from closed transactions this year
        const ytdGCI = transactions.reduce((sum, tx) => {
          if (tx.gci_override != null) return sum + tx.gci_override;
          const raw = (tx.sale_price ?? 0) * (tx.commission_pct ?? 0.025);
          return sum + ((tx.team_split_pct != null && tx.team_split_pct > 0)
            ? raw * tx.team_split_pct
            : raw);
        }, 0);

        // Pipeline weighted GCI
        const pipelineWeighted = deals.reduce((sum, deal) => {
          const prob = deal.probability_override ??
            PIPELINE_STAGE_DEFAULTS[deal.stage as keyof typeof PIPELINE_STAGE_DEFAULTS] ??
            PIPELINE_STAGE_DEFAULTS.lead;
          const estGCI = (deal.estimated_price ?? 0) * (deal.estimated_commission_pct ?? 0.025);
          return sum + estGCI * prob;
        }, 0);

        // Listing-weighted GCI — canonical helper, matches dashboard.
        const listingWeighted = computeListingWeightedGCI(listings);

        // YTD expenses: the dashboard's `expensesYTD`, net of the GST/HST a
        // registrant claims as ITCs (ytdExpenseTotals, t2125-expenses-engine).
        const ytdExpenses = expenseInputs.totals.expensesYTD;

        const goalGCI = settings?.goal_gci ?? 0;
        const goalTx = settings?.goal_transactions ?? 0;

        // Seasonal fraction — agent/national/uniform weights, exactly as the
        // dashboard derives them. Replaces the prior plain yearDay/yearDays.
        const seasonalWeights = deriveSeasonalWeights(
          history,
          settings?.use_national_seasonality,
          settings?.national_quarter_pcts,
        );
        const fraction = seasonalFractionElapsed(seasonalWeights, now);

        // Canonical projection — pipeline + listing weighted GCI (matches dashboard).
        const projectedYearEnd = ytdGCI > 0 || pipelineWeighted > 0 || listingWeighted > 0
          ? Math.round(projectedYearEndGCI(ytdGCI, pipelineWeighted + listingWeighted, fraction, goalGCI))
          : null;

        const goalProgressPct = goalGCI > 0 ? Math.round((ytdGCI / goalGCI) * 100) : null;
        const paceVsGoalPct = goalGCI > 0 && fraction > 0
          ? Math.round(((ytdGCI / (goalGCI * fraction)) - 1) * 100)
          : null;

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              as_of: today,
              year: atlanticYear(now),
              ytd_gci: Math.round(ytdGCI),
              ytd_transactions: transactions.length,
              ytd_expenses: Math.round(ytdExpenses),
              ytd_net_income: Math.round(ytdGCI - ytdExpenses),
              pipeline_weighted_gci: Math.round(pipelineWeighted),
              pipeline_deal_count: deals.length,
              listing_weighted_gci: Math.round(listingWeighted),
              goal_gci: goalGCI,
              goal_transactions: goalTx,
              goal_progress_pct: goalProgressPct,
              pace_vs_goal_pct: paceVsGoalPct,
              projected_year_end_gci: projectedYearEnd,
              year_pct_elapsed: Math.round(fraction * 100),
            }, null, 2),
          }],
        };
      },
    },

    // ── get_runway_score ────────────────────────────────────────────────────
    {
      name: "get_runway_score",
      description:
        "Returns the agent's Runway Score — a 0–100 composite business health grade (A+ to F) based on goal pace, pipeline health, expense control, market benchmark, and financial runway.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "Runway Score",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async () => {
        const { data: settings } = await supabase
          .from("user_settings")
          .select("runway_score_snapshot")
          .eq("user_id", userId)
          .maybeSingle();

        const snapshot = settings?.runway_score_snapshot as
          | { score: number; grade?: string; month?: string; components?: unknown[] }
          | null;

        if (!snapshot?.score) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                available: false,
                message: "Runway Score not yet computed. Open Agent Runway and navigate to the dashboard to generate your score.",
              }, null, 2),
            }],
          };
        }

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              score: snapshot.score,
              // Canonical prose band — mirrors packages/core/engines/runway-score-engine.ts stateLabel()
              stateLabel: stateLabelFromScore(snapshot.score),
              // @deprecated Visual-shorthand letter only; use stateLabel for prose.
              grade: snapshot.grade ?? gradeFromScore(snapshot.score),
              month: snapshot.month ?? null,
              components: snapshot.components ?? null,
            }, null, 2),
          }],
        };
      },
    },

    // ── get_forecast ────────────────────────────────────────────────────────
    {
      name: "get_forecast",
      description:
        "Returns the agent's projected year-end GCI and transaction count based on current pace, pipeline, and historical performance.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "Year-End Forecast",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async () => {
        // Atlantic year: from 8 pm Atlantic on Dec 31 the UTC year is already next year.
        const yearStart = `${atlanticYear()}-01-01`;
        const today = atlanticISODate();

        const [settingsRes, txRes, pipelineRes, listingRes, historyRes] = await Promise.all([
          supabase
            .from("user_settings")
            .select("goal_gci, goal_transactions, use_national_seasonality, national_quarter_pcts")
            .eq("user_id", userId)
            .maybeSingle(),
          supabase
            .from("transactions")
            .select("sale_price, commission_pct, gci_override, team_split_pct, date")
            .eq("user_id", userId)
            .eq("status", "closed")
            .gte("date", yearStart)
            .lte("date", today),
          supabase
            .from("pipeline_deals")
            .select("estimated_price, estimated_commission_pct, stage, probability_override, expected_close_date")
            .eq("user_id", userId)
            .not("stage", "in", TERMINAL_STAGES),
          supabase
            .from("listing_appointments")
            .select("estimated_list_price, estimated_commission_pct, status")
            .eq("user_id", userId)
            .in("status", ["scheduled", "active"]),
          supabase
            .from("history_items")
            .select("year, annual_gci, annual_tx, quarter_gci")
            .eq("user_id", userId)
            .order("year", { ascending: false }),
        ]);

        const settings = settingsRes.data;
        const transactions = txRes.data ?? [];
        const deals = pipelineRes.data ?? [];
        const listings = listingRes.data ?? [];
        const history = historyRes.data ?? [];

        // YTD GCI
        const ytdGCI = transactions.reduce((sum, tx) => {
          if (tx.gci_override != null) return sum + tx.gci_override;
          const raw = (tx.sale_price ?? 0) * (tx.commission_pct ?? 0.025);
          return sum + ((tx.team_split_pct != null && tx.team_split_pct > 0)
            ? raw * tx.team_split_pct
            : raw);
        }, 0);

        // Pipeline weighted GCI (whole active pipeline — matches dashboard;
        // expected_close_date is NOT used to gate the projection input).
        const pipelineWeighted = deals.reduce((sum, deal) => {
          const prob = deal.probability_override ??
            PIPELINE_STAGE_DEFAULTS[deal.stage as keyof typeof PIPELINE_STAGE_DEFAULTS] ??
            PIPELINE_STAGE_DEFAULTS.lead;
          const estGCI = (deal.estimated_price ?? 0) * (deal.estimated_commission_pct ?? 0.025);
          return sum + estGCI * prob;
        }, 0);
        const listingWeighted = computeListingWeightedGCI(listings);

        const now = new Date();
        const goalGCI = settings?.goal_gci ?? 0;

        // Seasonal fraction + canonical projection (matches dashboard exactly).
        // Replaces the prior bespoke "60% pace + 40% pipeline" blend, which
        // existed nowhere in the canonical engine and disagreed with every
        // other surface. See dashboard_metric_divergence_fix_2026-06-26.md.
        const seasonalWeights = deriveSeasonalWeights(
          history,
          settings?.use_national_seasonality,
          settings?.national_quarter_pcts,
        );
        const fraction = seasonalFractionElapsed(seasonalWeights, now);
        const projection = Math.round(
          projectedYearEndGCI(ytdGCI, pipelineWeighted + listingWeighted, fraction, goalGCI),
        );
        const projectedTx = projectedYearEndTransactions(transactions.length, deals.length, fraction);

        const confidence = transactions.length >= 5 ? "high" : transactions.length >= 2 ? "medium" : "low";

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              year: atlanticYear(now),
              as_of: today,
              ytd_gci: Math.round(ytdGCI),
              ytd_transactions: transactions.length,
              pipeline_weighted_gci: Math.round(pipelineWeighted),
              listing_weighted_gci: Math.round(listingWeighted),
              projected_year_end_gci: projection,
              projected_year_end_transactions: projectedTx,
              goal_gci: goalGCI,
              on_track_for_goal: goalGCI > 0 ? projection >= goalGCI : null,
              confidence,
              data_points: transactions.length,
              prior_years: history.slice(0, 3).map((h) => ({
                year: h.year,
                gci: h.annual_gci,
                transactions: h.annual_tx,
              })),
            }, null, 2),
          }],
        };
      },
    },

    // ── get_tax_estimate ────────────────────────────────────────────────────
    {
      name: "get_tax_estimate",
      description:
        "Returns a Canadian income tax estimate for the agent's projected year-end net income, including CPP contributions, federal and provincial tax, effective rate, and quarterly installment amount. Commission income counts in the tax year set by the agent's income reporting method (income_reporting_method: cash = the year the commission was paid, accrual = the year the deal closed; tax_year_gci_adjustment = commissions paid in a different year from closing). ESTIMATE ONLY — not tax advice.",
      inputSchema: {
        type: "object",
        properties: {
          override_income: {
            type: "number",
            description: "Optional: override the projected net income used for the tax estimate. If omitted, uses the current year projection minus YTD expenses.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        title: "Canadian Tax Estimate",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (args) => {
        const overrideIncome = (args as { override_income?: number }).override_income;
        const now = new Date();
        // Atlantic year: from 8 pm Atlantic on Dec 31 the UTC year is already next year.
        const taxYear = atlanticYear(now);
        const yearStart = `${taxYear}-01-01`;
        const today = atlanticISODate(now);

        const [settingsRes, txRes, carryInRes, expenseInputs, pipelineRes, listingRes, historyRes] = await Promise.all([
          supabase
            .from("user_settings")
            .select(
              "goal_gci, province, split_preset, post_cap_threshold_gci, " +
              "post_cap_agent_pct, post_cap_brokerage_pct, tx_fee_rate_pct, " +
              "tx_fee_annual_cap, monthly_brokerage_fee, use_national_seasonality, " +
              "national_quarter_pcts, income_reporting_method, " +
              // REAL plan fields (migration 00161) — plan-aware net-for-tax
              "comp_plan, real_join_date, real_cap_amount, real_pre_cap_agent_pct, " +
              "real_post_cap_agent_pct, real_post_cap_fee, real_elite_fee, " +
              "real_elite_threshold, real_cbr_fee, real_beop_annual, " +
              "real_signup_fee, real_cap_paid_seed, real_post_cap_fees_paid_seed",
            )
            .eq("user_id", userId)
            .maybeSingle(),
          supabase
            .from("transactions")
            .select("sale_price, commission_pct, gci_override, team_split_pct, date, commission_paid_date")
            .eq("user_id", userId)
            .eq("status", "closed")
            .gte("date", yearStart)
            .lte("date", today),
          // A cash-method agent's carry-in: deals closed before January 1
          // whose commission was paid this year (the web's
          // loadTaxYearCarryIn). The helper ignores them for accrual.
          supabase
            .from("transactions")
            .select("sale_price, commission_pct, gci_override, team_split_pct, date, commission_paid_date")
            .eq("user_id", userId)
            .eq("status", "closed")
            .lt("date", yearStart)
            .gte("commission_paid_date", yearStart)
            .lte("commission_paid_date", `${taxYear}-12-31`),
          // Receipts, recurring expenses and the legacy monthly estimate: the
          // dashboard's tables and filters (lib/expense-inputs.ts).
          loadExpenseInputs(supabase, userId, now),
          supabase
            .from("pipeline_deals")
            .select("estimated_price, estimated_commission_pct, stage, probability_override")
            .eq("user_id", userId)
            .not("stage", "in", TERMINAL_STAGES),
          supabase
            .from("listing_appointments")
            .select("estimated_list_price, estimated_commission_pct, status")
            .eq("user_id", userId)
            .in("status", ["scheduled", "active"]),
          supabase
            .from("history_items")
            .select("quarter_gci")
            .eq("user_id", userId),
        ]);

        const settings = settingsRes.data;
        const transactions = txRes.data ?? [];
        const deals = pipelineRes.data ?? [];
        const listings = listingRes.data ?? [];
        const history = historyRes.data ?? [];

        const ytdGCI = transactions.reduce((sum, tx) => {
          if (tx.gci_override != null) return sum + tx.gci_override;
          const raw = (tx.sale_price ?? 0) * (tx.commission_pct ?? 0.025);
          return sum + ((tx.team_split_pct != null && tx.team_split_pct > 0)
            ? raw * tx.team_split_pct
            : raw);
        }, 0);

        // The dashboard's `expensesYTD` and `expensesRemaining` (legacy monthly
        // estimate + recurring_expenses), both net of the GST/HST a registrant
        // claims as ITCs. They feed annualExpenses = expensesYTD +
        // expensesRemaining (what is still to come this year), as on the dashboard.
        const ytdExpenses = expenseInputs.totals.expensesYTD;
        const expensesRemaining = expenseInputs.totals.expensesRemaining;

        // Pipeline + listing weighted GCI for the projection (matches dashboard).
        const pipelineWeighted = deals.reduce((sum, deal) => {
          const prob = deal.probability_override ??
            PIPELINE_STAGE_DEFAULTS[deal.stage as keyof typeof PIPELINE_STAGE_DEFAULTS] ??
            PIPELINE_STAGE_DEFAULTS.lead;
          const estGCI = (deal.estimated_price ?? 0) * (deal.estimated_commission_pct ?? 0.025);
          return sum + estGCI * prob;
        }, 0);
        const listingWeighted = computeListingWeightedGCI(listings);

        // Seasonal fraction (agent/national/uniform) — matches dashboard.
        const seasonalWeights = deriveSeasonalWeights(
          history,
          settings?.use_national_seasonality,
          settings?.national_quarter_pcts,
        );
        const fraction = seasonalFractionElapsed(seasonalWeights, now);

        // D-2 fix (Audit 1, 2026-04-22): net-for-tax via the canonical helper.
        // 2026-06-26: the projected GCI fed into it now uses the canonical
        // SEASONAL projection (incl. pipeline + listing weighted GCI), not the
        // prior plain `ytdGCI / yearFraction`, so the tax estimate's projected
        // income matches the dashboard. See dashboard_metric_divergence_fix_2026-06-26.md.
        // Tax-year income (core/engines/tax-year.ts, the dashboard's): a
        // cash-method agent's commissions count in the year paid. 0 for
        // accrual; the projection itself stays on closing dates.
        const incomeMethod = incomeReportingMethod(settings);
        const taxGCIAdjustment = taxYearGCIAdjustment(
          [...transactions, ...(carryInRes.data ?? [])],
          incomeMethod,
          taxYear,
        );

        let netIncome: number;
        let projectedGCI: number;
        if (overrideIncome != null) {
          netIncome = overrideIncome;
          projectedGCI = projectedYearEndGCI(ytdGCI, pipelineWeighted + listingWeighted, fraction, settings?.goal_gci ?? 0);
        } else if (settings) {
          projectedGCI = projectedYearEndGCI(ytdGCI, pipelineWeighted + listingWeighted, fraction, settings.goal_gci ?? 0);
          const settingsSlice: EffectiveCashSettingsSlice = {
            split_preset: (settings.split_preset ?? "p100_0") as SplitPreset,
            post_cap_threshold_gci: settings.post_cap_threshold_gci ?? 0,
            post_cap_agent_pct: settings.post_cap_agent_pct ?? 1,
            post_cap_brokerage_pct: settings.post_cap_brokerage_pct ?? 0,
            tx_fee_rate_pct: settings.tx_fee_rate_pct ?? 0,
            tx_fee_annual_cap: settings.tx_fee_annual_cap ?? 0,
            monthly_brokerage_fee: settings.monthly_brokerage_fee ?? 0,
            // REAL plan fields (migration 00161) — plan-aware net-for-tax.
            // Live YTD deal count from the fetched transactions (not the
            // stored settings counter) drives per-deal fee modeling.
            comp_plan: settings.comp_plan ?? "simple_split",
            real_join_date: settings.real_join_date ?? null,
            real_cap_amount: settings.real_cap_amount ?? null,
            real_pre_cap_agent_pct: settings.real_pre_cap_agent_pct ?? null,
            real_post_cap_agent_pct: settings.real_post_cap_agent_pct ?? null,
            real_post_cap_fee: settings.real_post_cap_fee ?? null,
            real_elite_fee: settings.real_elite_fee ?? null,
            real_elite_threshold: settings.real_elite_threshold ?? null,
            real_cbr_fee: settings.real_cbr_fee ?? null,
            real_beop_annual: settings.real_beop_annual ?? null,
            real_signup_fee: settings.real_signup_fee ?? null,
            real_cap_paid_seed: settings.real_cap_paid_seed ?? null,
            real_post_cap_fees_paid_seed: settings.real_post_cap_fees_paid_seed ?? null,
            // Full-year deal count, scaled to match projectedGCI (a full-year
            // figure) — NOT the raw YTD count. Passing YTD count against a
            // full-year GCI understated CBR/BEOP fee modeling for any agent
            // partway through their year (fixed 2026-07-13 review).
            ytd_transactions:
              ytdGCI > 0
                ? Math.max(transactions.length, Math.round(transactions.length * (projectedGCI / ytdGCI)))
                : Math.max(1, Math.round(projectedGCI / 15000)),
          };
          netIncome = computeProjectedNetForTax({
            projectedGCI: taxYearProjectedGCI(projectedGCI, taxGCIAdjustment),
            expensesYTD: ytdExpenses,
            expensesRemaining,
            settings: settingsSlice,
          });
        } else {
          // Missing settings — fall back to the simple YTD net.
          projectedGCI = ytdGCI;
          netIncome = Math.max(0, ytdGCI - ytdExpenses);
        }

        netIncome = Math.max(0, Math.round(netIncome));

        const province = (settings?.province ?? "ontario") as Province;
        // Projected deal count via canonical helper (matches dashboard).
        const projectedDealCount = Math.max(
          1,
          projectedYearEndTransactions(transactions.length, deals.length, fraction),
        );

        const taxResult = calculateTax(netIncome, province, projectedDealCount, taxYear);
        const figuresNote = taxYearFiguresNote(taxYear, province);

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              disclaimer: CANONICAL_TAX_DISCLAIMER,
              tax_year: taxResult.taxYear,
              ...(figuresNote ? { tax_year_note: figuresNote } : {}),
              province: taxResult.provinceName,
              projected_net_income: netIncome,
              gross_income: Math.round(taxResult.grossIncome),
              cpp1_contribution: Math.round(taxResult.cpp1Contribution),
              cpp2_contribution: Math.round(taxResult.cpp2Contribution),
              total_cpp: Math.round(taxResult.totalCPP),
              federal_tax: Math.round(taxResult.federalTax),
              provincial_tax: Math.round(taxResult.provincialTax),
              total_tax: Math.round(taxResult.totalTax),
              total_burden: Math.round(taxResult.totalBurden),
              effective_rate_pct: Math.round(taxResult.effectiveRate * 100 * 10) / 10,
              quarterly_installment: Math.round(taxResult.quarterlyEstimate),
              per_deal_set_aside: Math.round(taxResult.perDealSetAside),
              projected_deal_count: projectedDealCount,
              // CRA T4002 ch. 1: commission agents report on the cash method
              // (year received) or the accrual method (year earned).
              income_reporting_method: incomeMethod,
              tax_year_gci_adjustment: Math.round(taxGCIAdjustment),
            }, null, 2),
          }],
        };
      },
    },

    // ── get_hst_status ──────────────────────────────────────────────────────
    // D-4 fix (Audit 1, 2026-04-22): closes the MCP coverage gap on HST.
    // Calls the canonical computeHSTCollected helper (mirrored from
    // packages/core/engines/hst-engine.ts) so every surface — chat, dashboard,
    // reports, forecast, MCP — returns the same HST cash-flow number for the
    // same inputs. Respects both gst_hst_registered and
    // brokerage_withholds_hst: a registered agent whose brokerage remits HST
    // has an agent-side collected amount of $0 (the brokerage holds and
    // remits it to CRA).
    //
    // ESTIMATE ONLY — this is a cash-flow view based on invoiced GCI to date,
    // not a filing return. Verify with an accountant before making any filing
    // or financial decision.
    {
      name: "get_hst_status",
      description:
        "Returns the agent's GST/HST status for the current year: registration flag, YTD GCI, collected amount, input tax credits (ITCs) estimated from recorded receipts and recurring expenses (vehicle_business_use is the business-use share the vehicle ITCs are limited to: computed from the CRA logbook when it covers the year, else declared in Settings; pct is a percentage), net owing, remittance path (self vs brokerage), filing frequency, and the next filing period deadline. ESTIMATE ONLY — not tax advice.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        title: "GST/HST Status",
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async () => {
        const now = new Date();
        const year = atlanticYear(now); // Atlantic, not the edge runtime's UTC year
        const yearStart = `${year}-01-01`;
        const today = atlanticISODate(now);

        const [settingsRes, txRes, expenseInputs] = await Promise.all([
          supabase
            .from("user_settings")
            .select(
              "province, gst_hst_registered, brokerage_withholds_hst, " +
              "filing_frequency, business_number",
            )
            .eq("user_id", userId)
            .maybeSingle(),
          supabase
            .from("transactions")
            .select("sale_price, commission_pct, gci_override, team_split_pct, date, commission_hst")
            .eq("user_id", userId)
            .eq("status", "closed")
            .gte("date", yearStart)
            .lte("date", today),
          // This year's receipts and the active recurring expenses, for the ITCs.
          loadExpenseInputs(supabase, userId, now),
        ]);

        const settings = settingsRes.data;
        const transactions = txRes.data ?? [];

        // Mirrors the YTD GCI computation in get_dashboard_kpis and the
        // dashboard — same columns, same fallback chain.
        const ytdGCI = transactions.reduce((sum, tx) => {
          if (tx.gci_override != null) return sum + tx.gci_override;
          const raw = (tx.sale_price ?? 0) * (tx.commission_pct ?? 0.025);
          return sum + ((tx.team_split_pct != null && tx.team_split_pct > 0)
            ? raw * tx.team_split_pct
            : raw);
        }, 0);

        const province = settings?.province ?? "ontario";
        const hstRate = gstHstRate(province);
        const label = gstHstLabel(province);
        const isRegistered = settings?.gst_hst_registered ?? false;
        const brokerageWithholdsHst = settings?.brokerage_withholds_hst ?? false;
        const filingFrequency = (settings?.filing_frequency ?? "annual") as
          | "monthly"
          | "quarterly"
          | "annual";
        // ITCs: what the GST34 pre-fill claims on this year's receipts plus
        // the recurring expenses charged to date (inputTaxCreditsForPeriod:
        // itcForExpense's 50% meal limit and the business-use share on
        // vehicle costs and home bills).
        // Zero for someone who is not registered. Until 2026-10-13 this was
        // a number typed into Settings, which recorded receipts never changed.
        const itcsPaidOnExpenses = expenseInputs.itcs.total;

        // Canonical helper — never reimplement.
        const recorded = statementHstShare(transactions);
        const collected = computeHSTCollected({
          ytdGCI,
          hstRate,
          isRegistered,
          brokerageWithholdsHst,
          recorded,
        });
        const netOwing = computeHSTNetOwing({
          hstCollected: collected,
          hstPaidOnExpenses: itcsPaidOnExpenses,
        });

        // Periods and deadlines come from the canonical filing-period-engine
        // (Dec 31 fiscal year-end, standard for most sole-prop realtors).
        const nextFilingPeriod = getNextFilingDeadline(filingFrequency, now);

        // Remittance path: describes who physically remits — no verbs.
        const remittancePath = !isRegistered
          ? "not_registered"
          : brokerageWithholdsHst
          ? "brokerage_remits"
          : "agent_self_remits";

        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              disclaimer: "ESTIMATE ONLY — based on CRA-published rates and the agent's invoiced GCI to date. Not legal or tax advice. Verify with an accountant before making any filing or financial decision.",
              as_of: today,
              year,
              province,
              tax_label: label,
              rate: hstRate,
              is_registered: isRegistered,
              business_number: settings?.business_number ?? null,
              brokerage_withholds_hst: brokerageWithholdsHst,
              remittance_path: remittancePath,
              filing_frequency: filingFrequency,
              ytd_gci: Math.round(ytdGCI),
              ytd_collected: Math.round(collected),
              // Deals whose HST is the commission statement's figure
              // (transactions.commission_hst); the rest are estimated at the
              // rate on the full commission.
              ytd_collected_basis: recorded.gci > 0
                ? `The ${label} the commission statements show on the deals it was entered for, plus ${label} at the rate on the full commission for the rest.`
                : `${label} at the rate on the full commission (no commission statement figure entered).`,
              itcs_paid_on_expenses: Math.round(itcsPaidOnExpenses),
              itcs_basis: isRegistered
                ? `Estimated from the ${label} recorded on this year's receipts and on recurring expenses charged to date. CRA limits applied: 50% on meals and entertainment, the business-use share on vehicle costs and on home bills.`
                : `Not registered for ${label}: no input tax credits are claimed.`,
              // The share the vehicle ITCs above were limited to: the
              // logbook's for the year when it covers it, else the setting.
              vehicle_business_use: vehicleUseSummary(expenseInputs.vehicleUse),
              net_owing: Math.round(netOwing),
              next_filing_period: nextFilingPeriod,
              source: "CRA — canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate.html",
            }, null, 2),
          }],
        };
      },
    },
  ];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Deliberate mirror of `grade()` in packages/core/engines/runway-score-engine.ts.
// KEEP IN SYNC with the canonical engine. Edge function runs in Deno and
// cannot import the @agent-runway/core package.
// @deprecated for prose use — retained as fallback for snapshot rows missing
// the `grade` field so the visual-shorthand letter still resolves.
function gradeFromScore(score: number): string {
  if (score >= 92) return "A+";
  if (score >= 85) return "A";
  if (score >= 75) return "B";
  if (score >= 62) return "C";
  if (score >= 50) return "D";
  return "F";
}

// Deliberate mirror of `stateLabel()` in packages/core/engines/runway-score-engine.ts.
// KEEP IN SYNC with the canonical engine. This is the ONLY label the MCP tool
// surfaces for prose — Captain renders it verbatim, no translation needed.
// See memory/feedback_tax_information_not_advice.md and CREW_CONSTITUTION's
// money-proximate voice guidance.
function stateLabelFromScore(score: number): "Strong" | "On Track" | "Building" | "At Risk" {
  if (score >= 81) return "Strong";
  if (score >= 61) return "On Track";
  if (score >= 41) return "Building";
  return "At Risk";
}

// ── HST filing-period helper ────────────────────────────────────────────────
// The periods and their CRA deadlines are `getFilingPeriods` in
// packages/core/engines/filing-period-engine.ts (through the Deno copy). This
// file kept its own copy until 2026-10-13; it still gave Q4 a Mar 31 deadline
// after the engine was corrected to Jan 31 (one month after the quarter ends).
// Returns the filing period whose deadline is the next one from `now`. Last
// year's periods are searched first: in January the next deadline belongs to
// last year's final period (Q4 or December, due Jan 31; an annual filer's,
// due Jun 15), which a search starting at the current year skipped.
function getNextFilingDeadline(
  frequency: "monthly" | "quarterly" | "annual",
  now: Date,
): { label: string; period_start: string; period_end: string; deadline: string } {
  const todayISO = atlanticISODate(now);
  const year = Number(todayISO.slice(0, 4));

  const next =
    [year - 1, year]
      .flatMap((y) => getFilingPeriods(frequency, y))
      .find((p) => p.deadline >= todayISO) ??
    getFilingPeriods(frequency, year + 1)[0];

  return {
    label: next.label,
    period_start: next.startDate,
    period_end: next.endDate,
    deadline: next.deadline,
  };
}
