import { streamText, stepCountIs } from "ai";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { NextRequest } from "next/server";

// Opus 5.5 always thinks; a Navigator turn with several tool calls needs room.
export const maxDuration = 300;
import { getRequestUser } from "@/lib/supabase/request-user";
import { checkRateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { log } from "@/lib/logger";
import { KNOWLEDGE_BASE } from "@/lib/knowledge-base";
import { buildPersonaPrefix } from "@/lib/flight-crew/system-prompts";
import { DEFAULT_PERSONA, type Persona } from "@/lib/flight-crew/personas";
import { CANONICAL_TAX_DISCLAIMER } from "@/lib/flight-crew/constants";
import { INCOME_REPORTING_METHOD_SETTING, SMALL_SUPPLIER_RULE } from "@agent-runway/core/tax-copy";
import { incomeReportingMethod, taxYearGCIAdjustment, taxYearProjectedGCI } from "@agent-runway/core/engines/tax-year";
import {
  flightCrewEnabled,
  navigatorEnabled,
  dispatcherEnabled,
} from "@/lib/flags";
import { AGENT_RUNWAY_VOICE } from "@/lib/outreach-prompts";
import { requirePro } from "@/lib/require-pro";
import { computeGCI, computeWeightedGCI, activePipelineDeals } from "@/lib/types/database";
import { capYearCarryOver, computePlanGross, describeSplit, toPlanDeals, type PlanDealRow } from "@/lib/engines/real-compensation-engine";
import { fmtCurrency } from "@/lib/formatters";
import { describeIncomeGoals, incomeGoalCurrentYear, goalForYear, hasGoalRow } from "@/lib/income-goals";
import { pipelineLinedUpForYear } from "@agent-runway/core/engines/year-plan-engine";
import { atlanticISODate, atlanticNoon } from "@agent-runway/core/lib/local-date";
import {
  seasonalFractionElapsed,
  paceVsGoalPercent,
  projectedYearEndGCI,
  projectedYearEndTransactions,
  computeListingWeightedGCI,
  dailyPaceRequired,
  daysRemaining,
  dayOfYear,
  trendDirection,
  currentQuarter as getCurrentQuarter,
} from "@agent-runway/core/engines/projection-engine";
import {
  survivalResult,
  RISK_BAND_LADDER,
  RISK_BAND_RANGE,
  RISK_LEVEL_LABEL,
  type SurvivalResult,
} from "@agent-runway/core/engines/survival-engine";
import { computeCashPosition, type CashPositionResult } from "@agent-runway/core/engines/cash-position-engine";
import {
  computePipelineMonthlyIncome,
  computeProjectedNetForTax,
} from "@agent-runway/core/engines/effective-cash";
import { compute as computeRunwayScore, type RunwayScoreResult } from "@agent-runway/core/engines/runway-score-engine";
import { buildHealthReport } from "@agent-runway/core/engines/health-report";
import {
  EXPENSE_RATIO_COPY,
  EXPENSE_RATIO_LIKELY_INCOMPLETE_BELOW,
  expenseRatioBand,
  expenseRatioBandRange,
} from "@agent-runway/core/engines/expense-ratio-bands";
import { calculate as calculateTax, type CanadianTaxResult, gstHstRate, gstHstLabel } from "@agent-runway/core/engines/canadian-tax-engine";
import { computeHSTCollected } from "@agent-runway/core/engines/hst-engine";
import { statementHstShare } from "@agent-runway/core/engines/commission-hst-engine";
import { compare as benchmarkCompare, COHORT_LABELS, type BenchmarkResult } from "@agent-runway/core/engines/benchmark-engine";
import { probabilityBands, type ProbabilityBands } from "@agent-runway/core/engines/probabilistic-forecast-engine";
import { computeWhereYouStand, type WhereYouStandResult } from "@agent-runway/core/engines/where-you-stand-engine";
import {
  computeBaselines,
  detectAllDeviations,
  experienceTier,
  deviationPromptFragment,
} from "@agent-runway/core/engines/deviation-engine";
import { generateInsights, type Insight } from "@agent-runway/core/engines/insights-engine";
import { recurringHSTEntriesForPeriod } from "@agent-runway/core/engines/recurring-expense-engine";
import { itcForExpense } from "@agent-runway/core/engines/gst34-engine";
import { expenseTaxContext } from "@agent-runway/core/engines/expense-totals-engine";
import { allowanceRateFigure } from "@agent-runway/core/engines/vehicle-logbook-engine";
import { loadVehicleLogbook, loadYearMileageTotals } from "@/lib/vehicle-logbook/load";
import { ytdExpenseTotals, ytdExpensesGstHstIncluded } from "@agent-runway/core/engines/t2125-expenses-engine";
import { ccaOpportunityLine, documentationLine, expenseItemsOf, missingDeductionsLine, trackedExpenseCounts, type ExpenseCategoryRow } from "@/lib/ai/expense-tax-intel";
import { getCurrentFilingPeriod, deadlineUrgency } from "@agent-runway/core/engines/filing-period-engine";

import type { RecurringExpense, FilingFrequency } from "@/lib/types/database";
import { generateTeamComparativeInsights } from "@agent-runway/core/engines";
import { classifyTopic, classifyTopicMulti, PAGE_TO_TOPICS, TOPIC_ACTION_LINKS, type TroubleshootingTopic } from "@/lib/troubleshooting-classifier";
import { getPlaybooks } from "@/lib/troubleshooting-playbooks";
import { buildDiagnostics } from "@/lib/chat-diagnostics";
import { logChatAnalytics, countTopicFollowUps } from "@/lib/chat-analytics";
import {
  models,
  aiCallHeaders,
  TASK_BUDGETS_BETA_HEADER,
  TAX_SAFETY_INJECT_HEADER,
} from "@/lib/ai/provider";
import { selectModelTier, personaEffort } from "@/lib/ai/router";
import { fullStreamWithTierRetry, type ClaudeTier } from "@/lib/ai/claude-tier-retry";
import { buildPromptParts, injectCanary, validateNavigatorOutput } from "@/lib/ai/security";
import { fetchMemories, addMemory } from "@/lib/ai/memory";
import { createPersonaAgentTools, NEEDS_APPROVAL_TOOLS, describeApproval } from "@/lib/ai/tools";
import { ledgerFetch, withWriteLedger } from "@/lib/ai/write-ledger";
import { undoApprovalCard } from "@/lib/ai/undo-approval";
import { seasonalCommissionPatternLine } from "@/lib/ai/seasonal-tax-intel";
import { paychequeAllocationLines } from "@/lib/ai/paycheque-allocation-intel";
import type { Province, Transaction as CoreTransaction, ContactActivity } from "@agent-runway/core/types/database";

/** Returns a safe user-facing message for AI stream errors without leaking internal details. */
function safeUserErrorMessage(detail: string): string {
  const d = detail.toLowerCase();
  if (d.includes("rate limit") || d.includes("429")) return "⚠️ The AI is currently busy. Please wait a moment and try again.";
  if (d.includes("overloaded") || d.includes("503")) return "⚠️ The AI service is temporarily overloaded. Please try again shortly.";
  if (d.includes("context length") || d.includes("too long") || d.includes("token")) return "⚠️ Your conversation is too long for the AI to process. Try starting a new chat.";
  if (d.includes("content policy") || d.includes("safety")) return "⚠️ The AI declined to respond to this request.";
  if (d.includes("timeout") || d.includes("timed out")) return "⚠️ The AI took too long to respond. Please try again.";
  return "⚠️ Something went wrong with the AI. Please try again.";
}

export async function POST(req: NextRequest) {
  const requestId = req.headers.get("x-request-id") ?? crypto.randomUUID();

  // ── 1. Auth guard ────────────────────────────────────────────────────────
  // Cookie-based auth (web) is the primary path. Mobile clients (Expo) hit
  // this same endpoint with a `Authorization: Bearer <access_token>` header.
  // Either way `supabase` is scoped to the user so RLS still applies
  // (lib/supabase/request-user.ts, shared with /api/briefing).
  // See `memory/project_mobile_parity_audit_2026-05-26.md` gap #1.
  // ledgerFetch: the writes a Flight Crew tool makes during this turn are
  // recorded in ai_run_writes (lib/ai/write-ledger.ts). Every other request
  // on this client passes straight through.
  const auth = await getRequestUser(req, { fetch: ledgerFetch });
  if (!auth) {
    return new Response("Unauthorized", { status: 401 });
  }
  const { user, supabase } = auth;

  const proCheck = await requirePro(supabase, user.id);
  if (!proCheck.allowed) return proCheck.response!;

  // ── 2. Rate limit: 30 AI messages per 60-minute window ──────────────────
  const rl = await checkRateLimit(user.id, "chat", 30, 60);
  if (!rl.allowed) {
    return new Response("Too many requests. Please wait before sending more messages.", {
      status: 429,
      headers: rateLimitHeaders(rl),
    });
  }

  // ── 3. Config guard ──────────────────────────────────────────────────────
  if (!process.env.ANTHROPIC_API_KEY) {
    return new Response(
      "Flight Crew is not configured yet. Please add your ANTHROPIC_API_KEY to Vercel environment variables.",
      { status: 503 },
    );
  }

  let parsedBody: { messages?: unknown; currentPage?: unknown; persona?: unknown };
  try {
    parsedBody = await req.json();
  } catch {
    return new Response("Invalid request body", { status: 400 });
  }
  const { messages, currentPage, persona: personaRaw } = parsedBody;

  if (!Array.isArray(messages)) {
    return new Response("Invalid request body", { status: 400 });
  }

  // Flight Crew: validate persona, default to Captain for legacy clients
  // that don't send the field.
  const requestedPersona: Persona =
    personaRaw === "captain" || personaRaw === "navigator" || personaRaw === "dispatcher"
      ? personaRaw
      : DEFAULT_PERSONA;

  // ── Flight Crew feature flags: graceful degradation to Captain ──────────
  // Evaluate the three Flight Crew flags (master + per-persona). Any
  // persona-gating flag that's false silently downgrades that persona's
  // request to Captain — no error surfaced to the user. `flightCrewEnabled`
  // is a master kill-switch: when false, every request becomes Captain.
  // Flags are evaluated server-side via the Flags SDK; defaults are `true`,
  // so if the provider is unreachable we fail open (Flight Crew stays on).
  const [crewOn, navOn, dispatchOn] = await Promise.all([
    flightCrewEnabled().catch(() => true),
    navigatorEnabled().catch(() => true),
    dispatcherEnabled().catch(() => true),
  ]);

  let persona: Persona = requestedPersona;
  if (!crewOn) {
    persona = "captain";
  } else if (requestedPersona === "navigator" && !navOn) {
    persona = "captain";
  } else if (requestedPersona === "dispatcher" && !dispatchOn) {
    persona = "captain";
  }

  if (persona !== requestedPersona) {
    // Sentry/log trail: we want visibility when a flag-driven downgrade fires.
    log.info(
      {
        requestId,
        userId: user.id,
        requested: requestedPersona,
        served: persona,
        reason: !crewOn ? "flight_crew_disabled" : `${requestedPersona}_disabled`,
      },
      "[chat] Flight Crew persona downgraded via feature flag",
    );
  }

  // Sanitize currentPage to a plain path segment — prevents prompt injection
  const safePage = typeof currentPage === "string"
    ? currentPage.replace(/[^a-z0-9/\-_]/gi, "").slice(0, 64)
    : "";

  // ── 4. Topic classification — route to relevant troubleshooting playbook ─
  const latestUserMessage = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const matchedTopics = classifyTopicMulti(String(latestUserMessage));
  let topTopics: TroubleshootingTopic[] = matchedTopics.slice(0, 2).map((m) => m.topic);

  // Enhancement #5: Sticky topic context — if current message is vague but
  // recent messages had a strong topic, carry that topic forward. This handles
  // follow-ups like "what about the pipeline part?" after asking about runway score.
  if (topTopics.length === 0) {
    const userMessages = messages.filter((m: { role: string }) => m.role === "user").reverse();
    for (const prevMsg of userMessages.slice(1, 4)) {
      const prevTopics = classifyTopicMulti(String(prevMsg.content));
      if (prevTopics.length > 0) {
        topTopics = prevTopics.slice(0, 2).map((m) => m.topic);
        break;
      }
    }
  }

  // Enhancement #1: Page-aware auto-injection — if classifier found nothing
  // (or only weak matches), use the current page as a topic signal.
  if (topTopics.length === 0 && safePage) {
    const pageTopics = PAGE_TO_TOPICS[safePage];
    if (pageTopics) {
      topTopics = pageTopics.slice(0, 2);
    }
  }

  const isTroubleshooting = topTopics.length > 0;

  // Enhancement #4: Escalation detection — if user has 4+ follow-ups on
  // the same topic, they're likely stuck. We'll inject escalation guidance.
  const preFollowUps = countTopicFollowUps(
    messages.filter((m: { role: string }) => m.role === "user" || m.role === "assistant"),
    classifyTopic,
    topTopics[0] ?? "general",
  );
  const isEscalation = preFollowUps >= 4;

  // Start memory fetch in parallel with everything else — non-blocking, graceful no-op if not configured
  const memoriesPromise = fetchMemories(user.id, String(latestUserMessage));

  // Build troubleshooting context (playbooks + live diagnostics) in parallel with financial context
  let troubleshootingContext = "";
  const troubleshootingPromise = isTroubleshooting
    ? (async () => {
        const [playbooks, diagnostics] = await Promise.all([
          Promise.resolve(getPlaybooks(topTopics)),
          buildDiagnostics(user.id, topTopics),
        ]);
        troubleshootingContext = playbooks + diagnostics;
      })()
    : Promise.resolve();

  // ── 5. Build financial context server-side (never trust client-provided data) ─
  let financialContext = "No user data available.";
  try {
    // The user's calendar (Atlantic), not the server's UTC clock: from 8 pm
    // Atlantic on Dec 31, UTC is already next year (month-end evenings: next
    // month). `today` anchors every engine's year / month / day math; the
    // seasonal fraction takes the real instant and reads Atlantic itself.
    const today = atlanticNoon();
    const currentYear = today.getFullYear();
    const todayISO = atlanticISODate();
    const ytdStart = `${currentYear}-01-01`;
    // The vehicle business-use share: the logbook's when it covers the year
    // (expenseTaxContext → vehicle-logbook-engine), the setting otherwise.
    const logbookPromise = loadVehicleLogbook(supabase, user.id, currentYear);
    const settled = await Promise.allSettled([
        supabase.from("user_settings").select("*").eq("user_id", user.id).maybeSingle(),                                                                  // 0
        supabase.from("transactions").select("id, date, commission_paid_date, commission_hst, sale_price, commission_pct, team_split_pct, gci_override").eq("user_id", user.id).eq("status", "closed"), // 1
        supabase.from("pipeline_deals").select("estimated_price, estimated_commission_pct, probability_override, stage, expected_close_date").eq("user_id", user.id), // 2
        supabase.from("expense_categories").select("key, expense_items(key, monthly_recurring)").eq("user_id", user.id),                   // 3
        supabase.from("clients").select("id", { count: "exact", head: true }).eq("user_id", user.id).is("archived_at", null).in("status", ["boarding", "in_flight"]).lt("last_contact_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()), // 4
        supabase.from("clients").select("id", { count: "exact", head: true }).eq("user_id", user.id).is("archived_at", null).in("status", ["boarding", "in_flight"]).lt("last_contact_at", new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()), // 5
        supabase.from("receipt_expenses").select("category_key, total_amount, tax_amount").eq("user_id", user.id).gte("expense_date", ytdStart).limit(10000), // 6
        supabase.from("recurring_expenses").select("*").eq("user_id", user.id).eq("is_active", true).limit(10000),                                    // 7
        supabase.from("receipt_expenses").select("id", { count: "exact", head: true }).eq("user_id", user.id).gte("expense_date", ytdStart),            // 8
        supabase.from("receipt_expenses").select("total_amount, tax_amount, category_key, expense_date").eq("user_id", user.id).gte("expense_date", ytdStart), // 9
        // ── Phase 2 context injection queries ──
        fetchAllRows((from, to) => supabase.from("contact_tasks").select("id, title, due_date, priority, client_id").eq("user_id", user.id).is("completed_at", null).order("due_date", { ascending: true }).order("id").range(from, to)), // 10: open tasks, every row: the context states the count
        supabase.from("outreach_queue").select("id, status", { count: "exact", head: false }).eq("user_id", user.id).in("status", ["draft", "ready"]),  // 11: pending outreach
        loadYearMileageTotals(supabase, user.id, currentYear).then((t) => ({ data: t })),                                                  // 12: YTD business km and trips (every trip, paged)
        supabase.from("referrals").select("direction, status, actual_fee_paid, estimated_value").eq("user_id", user.id).gte("referral_date", ytdStart), // 13: YTD referrals
        supabase.from("t2125_cca_assets").select("description, cca_class, original_cost, opening_ucc").eq("user_id", user.id),                            // 14: CCA assets
        supabase.from("listing_appointments").select("id, property_address, status, appointment_date, client_id, estimated_list_price, estimated_commission_pct").eq("user_id", user.id).in("status", ["scheduled", "active"]).order("appointment_date", { ascending: true }).limit(10000), // 15: active listing appointments — feeds BOTH the display context (top rows) AND listing-weighted GCI for the projection (must match dashboard: no row cap, same status filter). limit 10000 mirrors dashboard/page.tsx.
        supabase.from("property_showings").select("id, property_address, showing_date, client_id, client_rating").eq("user_id", user.id).gte("showing_date", new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().split("T")[0]).order("showing_date", { ascending: false }).limit(10), // 16: recent property showings
        supabase.from("income_goals").select("year, goal_gci").eq("user_id", user.id),                                                     // 17: income goal per calendar year (00169)
      ]);
    // Safely extract results — individual query failures won't kill the entire chat
    const val = <T,>(r: PromiseSettledResult<T>, fallback: T): T =>
      r.status === "fulfilled" ? r.value : fallback;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const emptyResult = { data: null, count: null } as any;
    const { data: settings } = val(settled[0], emptyResult);
    const { data: transactions } = val(settled[1], emptyResult);
    const { data: pipeline } = val(settled[2], emptyResult);
    const { data: expenseCategories } = val(settled[3], emptyResult);
    const { count: staleClientCount } = val(settled[4], emptyResult);
    const { count: staleClientCount14 } = val(settled[5], emptyResult);
    const { data: receiptRows } = val(settled[6], emptyResult);
    const { data: recurringExpRows } = val(settled[7], emptyResult);
    const { count: receiptCount } = val(settled[8], emptyResult);
    const { data: receiptDetailsRows } = val(settled[9], emptyResult);
    const { data: openTasksRows } = val(settled[10], emptyResult);
    const { data: outreachRows } = val(settled[11], emptyResult);
    const { data: mileageRows } = val(settled[12], emptyResult);
    const { data: referralRows } = val(settled[13], emptyResult);
    const { data: ccaRows } = val(settled[14], emptyResult);
    const { data: listingApptRows } = val(settled[15], emptyResult);
    const { data: showingRows } = val(settled[16], emptyResult);
    const { data: incomeGoalRows } = val(settled[17], emptyResult);
    const recurringExps = (recurringExpRows ?? []) as RecurringExpense[];
    // Expense totals are net of the GST/HST a registrant claims back as ITCs
    // (expense-totals-engine), same as the dashboard. `recurringExps` keeps
    // the amounts as entered for the ITC forecast below.
    const expenseTaxCtx = expenseTaxContext(settings, await logbookPromise);
    const vehicleUse = expenseTaxCtx.vehicleBusinessUse;

    if (settings && transactions) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ytdTx = transactions.filter((tx: any) => tx.date.startsWith(String(currentYear)));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ytdGCI = ytdTx.reduce((sum: number, tx: any) => sum + computeGCI(tx), 0);
      // A REAL agent's deals from the start of the anniversary year that
      // contains January 1, before it: the cap carries across January 1, so
      // the plan waterfall needs them (the dashboard's carry-over). Cap state only.
      const carryOverTx = capYearCarryOver<PlanDealRow>(settings, transactions, currentYear);
      // Tax-year income (core/engines/tax-year.ts): a cash-method agent's tax
      // figures count each deal in the year its commission was paid. Every
      // closed row is loaded above, so earlier closings paid this year are
      // among them. 0 for accrual; the production figures stay on closing dates.
      const incomeMethod = incomeReportingMethod(settings);
      const taxGCIAdjustment = taxYearGCIAdjustment(transactions, incomeMethod, currentYear);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const livePipeline = activePipelineDeals(pipeline ?? []);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pipelineWeighted = livePipeline.reduce((sum: number, d: any) => sum + computeWeightedGCI(d), 0);
      // Listing-appointment weighted GCI — canonical helper (projection-engine).
      // The dashboard projection feeds `pipelineWeighted + listingWeightedGCI`
      // into projectedYearEndGCI; the chat route omitted listings before
      // 2026-06-26, so a listing-heavy agent saw a lower projected GCI in
      // Captain's answer than on the dashboard. listingApptRows is the same
      // scheduled/active set the dashboard reads. See
      // memory/findings/dashboard_metric_divergence_fix_2026-06-26.md.
      const listingWeightedGCI = computeListingWeightedGCI(
        (listingApptRows ?? []) as { estimated_list_price: number | null; estimated_commission_pct: number | null; status: string }[],
      );
      // Year-to-date expenses and the monthly figure: the dashboard's one
      // engine call (ytdExpenseTotals, t2125-expenses-engine), so Captain's
      // Runway Score, survival months, tax projection and expense ratio run
      // on the figure the dashboard and the Expenses page show. Receipts, the
      // per-item monthly figures and the Recurring Expenses list; nothing
      // here combines them.
      const expenseCategoryRows = (expenseCategories ?? []) as ExpenseCategoryRow[];
      const expenseInputs = {
        receipts: receiptRows,
        recurring: recurringExps,
        expenseItems: expenseItemsOf(expenseCategoryRows),
        ctx: expenseTaxCtx,
        now: today,
      };
      const expenseTotals = ytdExpenseTotals(expenseInputs);
      // `expensesRemaining`: still to come this year. With expensesYTD, the
      // dashboard's annualExpenses.
      const { expensesYTD, monthlyRecurring, expensesRemaining } = expenseTotals;
      // The same expenses with the GST/HST left in: context only, so Flight
      // Crew can say how much of a registrant's total was claimed back.
      const expensesPaidYTD = ytdExpensesGstHstIncluded(expenseInputs);
      // Which expenses are tracked, for the tax-intel lines below: the lines
      // that total is the sum of (receipts, the per-item monthly figure, the
      // Recurring Expenses list). Until 2026-10-13 those lines read
      // expense_items.ytd_amount, which the app stopped writing.
      const receiptTotals = expenseTotals.receipts;
      const trackedExpenseLines = expenseTotals.tracked.lines;
      // Plan-aware label: 'real' has no pXX_YY preset — describeSplit renders
      // "REAL plan (~XX% effective)" instead of a null regex match.
      const splitLabel = describeSplit(settings);
      // Pace vs goal is computed in the engine outputs section below using
      // agent-specific seasonal weights (matching dashboard). Removed the
      // duplicate computation here that used settings.seasonal_weights directly
      // (often null/flat), which could produce a conflicting pace percentage.

      // ── Setup gap detection (post-onboarding) ──
      const setupGaps: string[] = [];
      if (expenseTaxCtx.vehicleBusinessUsePct === 0 && vehicleUse?.method === "declared")
        setupGaps.push("Declared vehicle business-use % is 0% and no logbook covers this year, so vehicle costs count for $0 on T2125 line 9281");
      if (!settings.home_office_business_use_pct || Number(settings.home_office_business_use_pct) === 0)
        setupGaps.push("Home office % is not set — missing potential deduction");
      if ((ccaRows ?? []).length === 0)
        setupGaps.push("No CCA assets tracked — business equipment isn't being depreciated");
      if ((recurringExpRows ?? []).length === 0)
        setupGaps.push("No recurring expenses set up — monthly subscriptions like MLS fees aren't being tracked");
      if (!(transactions ?? []).some((tx: Record<string, unknown>) => !String(tx.date).startsWith(String(currentYear))))
        setupGaps.push("No historical transactions — year-over-year comparison and personal records need past data (import at /history)");
      const ytdMileageKm = Number((mileageRows as { km: number } | null)?.km ?? 0);
      if (ytdMileageKm === 0)
        setupGaps.push("No business trips logged this year. Per CRA, a logbook of business trips (date, destination, purpose, km) with the odometer at the start and end of the year is the best evidence of a vehicle's business use (Expenses → Mileage)");

      financialContext = [
        `Current Year: ${currentYear}`,
        `YTD GCI: ${fmtCurrency(ytdGCI)}`,
        `Closed Deals YTD: ${ytdTx.length}`,
        ytdTx.length > 0 ? `Average Deal GCI: ${fmtCurrency(ytdGCI / ytdTx.length)}` : null,
        `Pipeline (Probability-Weighted GCI, deal-stage only): ${fmtCurrency(pipelineWeighted)} across ${livePipeline.length} active deals`,
        `Note: Pipeline figure above includes deal-stage pipeline only. Listing appointments and early-stage buyers are tracked separately on the Pipeline page.`,
        `Province: ${settings.province}`,
        `Commission Split: ${splitLabel}`,
        settings.monthly_brokerage_fee > 0 ? `Monthly Brokerage Fee: ${fmtCurrency(settings.monthly_brokerage_fee)}` : null,
        settings.tx_fee_rate_pct > 0 ? `Transaction Fee Rate: ${(settings.tx_fee_rate_pct * 100).toFixed(1)}%${settings.tx_fee_annual_cap > 0 ? ` (cap: ${fmtCurrency(settings.tx_fee_annual_cap)}/yr)` : ""}` : null,
        `Cash Reserve: ${fmtCurrency(settings.cash_reserve ?? 0)}`,
        settings.goal_gci > 0 ? `Annual GCI Goal (${incomeGoalCurrentYear()}): ${fmtCurrency(settings.goal_gci)}` : `Annual GCI Goal (${incomeGoalCurrentYear()}): Not set`,
        // Goals are per calendar year (Settings → Annual Goal); future years included.
        describeIncomeGoals(incomeGoalRows ?? [], incomeGoalCurrentYear()),
        // Dashboard "next year plan" view (year-plan-engine): what's already
        // lined up, and the business expenses its take-home deducts. That
        // figure is the engine's (expensesNextYear): recurring expenses by
        // their charge dates in that year, never the monthly figure times 12.
        (() => {
          const ny = incomeGoalCurrentYear() + 1;
          const lined = pipelineLinedUpForYear(pipeline ?? [], ny);
          const goal = hasGoalRow(incomeGoalRows ?? [], ny) ? goalForYear(incomeGoalRows ?? [], ny) : null;
          return `Next-year plan (${ny}): goal ${goal == null ? "not set" : goal > 0 ? fmtCurrency(goal) : "none ($0)"}; ${fmtCurrency(lined.weightedGCI)} probability-weighted GCI already lined up from ${lined.dealCount} active deal(s) expected to close in ${ny}${lined.undatedCount > 0 ? ` (${lined.undatedCount} active deal(s) have no expected close date)` : ""}; business expenses in the plan: ${fmtCurrency(expenseTotals.expensesNextYear)} (each Recurring Expenses entry by its charge dates in ${ny}, so one with an end date counts only up to it and one that starts in ${ny} counts from its start date, plus 12 months of the "/mo" figures on expense items; not Monthly Recurring x 12)`;
        })(),
        settings.experience_years != null ? `Years of Experience: ${settings.experience_years}` : null,
        expensesYTD > 0
          ? `YTD Business Expenses: ${fmtCurrency(expensesYTD)}` +
            (expenseTaxCtx.gstHstRegistered && expensesPaidYTD - expensesYTD >= 0.01
              ? ` (net of GST/HST claimed as input tax credits; the same expenses with GST/HST included: ${fmtCurrency(expensesPaidYTD)})`
              : "")
          : null,
        monthlyRecurring > 0 ? `Monthly Recurring Expenses: ${fmtCurrency(monthlyRecurring)}` : null,
        staleClientCount14 != null && staleClientCount14 > 0 ? `Stale Clients (14+ days, dashboard threshold): ${staleClientCount14}` : null,
        staleClientCount != null && staleClientCount > 0 ? `Stale Clients (30+ days, CRM threshold): ${staleClientCount}` : null,
        // ── Phase 2: Additional context from new queries ──
        (() => {
          const tasks = (openTasksRows ?? []) as { id: string; title: string; due_date: string; priority: string }[];
          if (tasks.length === 0) return null;
          const overdue = tasks.filter(t => t.due_date < todayISO).length;
          const upcoming = tasks.slice(0, 3).map(t => `"${t.title}" (due ${t.due_date}${t.priority === "high" ? " ⚡" : ""})`).join(", ");
          return `Checklist (/checklist, open items): ${tasks.length} open${overdue > 0 ? ` (${overdue} overdue)` : ""}. Next: ${upcoming}`;
        })(),
        (() => {
          const items = (outreachRows ?? []) as { status: string }[];
          if (items.length === 0) return null;
          const drafts = items.filter(i => i.status === "draft").length;
          const ready = items.filter(i => i.status === "ready").length;
          return `Outreach Queue: ${drafts} drafts, ${ready} ready to send`;
        })(),
        (() => {
          // km × CRA's per-km allowance rates is an employer-allowance
          // benchmark, not the T2125 vehicle deduction (actual costs ×
          // business use). Until 2026-10-18 this line called it a deduction.
          const totals = mileageRows as { km: number; tripCount: number } | null;
          const vehicleLine = vehicleUse
            ? ` Vehicle business use applied: ${vehicleUse.label}.` +
              (vehicleUse.readingsDue.length ? ` Odometer readings due: ${vehicleUse.readingsDue.map((d) => d.label).join("; ")}.` : "") +
              (vehicleUse.progress.length ? ` Logbook: ${vehicleUse.progress.map((p) => p.label).join("; ")}.` : "")
            : "";
          if (!totals || totals.tripCount === 0) return vehicleLine ? `Mileage YTD: no trips logged.${vehicleLine}` : null;
          const allowance = allowanceRateFigure(totals.km, currentYear);
          return `Mileage YTD: ${totals.km.toFixed(0)} business km across ${totals.tripCount} trips. At CRA's ${allowance.rates.year} per-km allowance rates that is ${fmtCurrency(allowance.amount)}, an employer-allowance benchmark, not the T2125 vehicle deduction (vehicle costs × business use).${vehicleLine}`;
        })(),
        (() => {
          const refs = (referralRows ?? []) as { direction: string; status: string; actual_fee_paid: number | null; estimated_value: number | null }[];
          if (refs.length === 0) return null;
          const inbound = refs.filter(r => r.direction === "inbound").length;
          const outbound = refs.filter(r => r.direction === "outbound").length;
          const feesPaid = refs.reduce((s, r) => s + Number(r.actual_fee_paid ?? 0), 0);
          return `Referrals YTD: ${inbound} inbound, ${outbound} outbound${feesPaid > 0 ? `, ${fmtCurrency(feesPaid)} in fees` : ""}`;
        })(),
        (() => {
          const assets = (ccaRows ?? []) as { description: string; cca_class: string; original_cost: number; opening_ucc: number }[];
          if (assets.length === 0) return null;
          const totalUCC = assets.reduce((s, a) => s + Number(a.opening_ucc), 0);
          return `CCA Assets: ${assets.length} asset${assets.length > 1 ? "s" : ""}, ${fmtCurrency(totalUCC)} undepreciated capital cost`;
        })(),
        (() => {
          const appts = (listingApptRows ?? []) as { id: string; property_address: string; status: string; appointment_date: string }[];
          if (appts.length === 0) return null;
          const upcoming = appts.map(a => `"${a.property_address}" (${a.appointment_date}, ${a.status})`).join(", ");
          return `Upcoming Listing Appointments: ${appts.length} — ${upcoming}`;
        })(),
        (() => {
          const shows = (showingRows ?? []) as { id: string; property_address: string; showing_date: string; client_rating: number | null }[];
          if (shows.length === 0) return null;
          const topRated = shows.filter(s => s.client_rating != null).sort((a, b) => (b.client_rating ?? 0) - (a.client_rating ?? 0))[0];
          return `Recent Showings (14 days): ${shows.length} showing${shows.length > 1 ? "s" : ""}${topRated ? `. Highest rated: "${topRated.property_address}" at ${topRated.client_rating}/5` : ""}`;
        })(),
        // Setup gaps (post-onboarding)
        setupGaps.length > 0 ? `\n[SETUP GAPS — incomplete profile items]:\n${setupGaps.map(g => `  • ${g}`).join("\n")}` : null,
      ].filter(Boolean).join("\n");

      // ── Compute engine outputs (parallel, fault-tolerant) ──────────────
      // These give the AI the same pre-computed numbers the dashboard shows,
      // preventing it from doing its own (potentially wrong) math.
      try {
        // Fetch additional data needed by some engines (activities + history)
        const [{ data: activities }, { data: historyItems }] = await Promise.all([
          // Every activity, in pages: one request stops at 1,000 rows, which
          // capped the touchpoint counts the engines compute from them.
          fetchAllRows((from, to) =>
            supabase
              .from("contact_activities")
              .select("id, user_id, client_id, type, description, activity_date, created_at")
              .eq("user_id", user.id)
              .order("id")
              .range(from, to)),
          supabase
            .from("history_items")
            .select("year, annual_tx, annual_gci, annual_expenses, quarter_gci")
            .eq("user_id", user.id),
        ]);

        // Zero-data guard — on a brand-new account, the engines would emit a
        // wall of misleading zeros ("0% of goal", "D grade", "$0 projected
        // year-end"). Skip engine computation entirely and inject a clear
        // onboarding hint so the AI knows to welcome the user instead of
        // reciting a deficit.
        const hasEngineData =
          (transactions ?? []).length > 0 ||
          (pipeline ?? []).length > 0 ||
          (historyItems ?? []).length > 0 ||
          expensesYTD > 0;
        if (!hasEngineData) {
          financialContext +=
            "\n\n── ACCOUNT STATE ──\n" +
            "This user has no business activity logged yet (no closed transactions, no potential deals, no history, no expenses). " +
            "Do not cite goal %, projections, runway score, benchmark percentile, or survival figures — those are all meaningless without data. " +
            "Welcome them, explain what Agent Runway can do for them, and guide them toward logging their first transaction or importing history.";
          throw new Error("ZERO_DATA_SKIP_ENGINES"); // jump to catch block cleanly
        }

        // ── Compute agent-specific seasonal weights (same logic as dashboard) ──
        // This ensures the AI uses the same seasonality as the dashboard projection card.
        const agentSeasonalWeights = (() => {
          const withData = (historyItems ?? []).filter((h: Record<string, unknown>) =>
            (h.quarter_gci as number[] | null)?.some((v: number) => (v ?? 0) > 0),
          );
          if (withData.length < 2) return null;
          const avgQ = [0, 1, 2, 3].map((q) =>
            withData.reduce((sum: number, h: Record<string, unknown>) =>
              sum + (((h.quarter_gci as number[])?.[q]) ?? 0), 0) / withData.length,
          );
          const total = avgQ.reduce((a, b) => a + b, 0);
          return total > 0 ? avgQ.map((v) => v / total) : null;
        })();

        // national_quarter_pcts may be stored as percentages [25,25,25,25] or fractions [0.25,...].
        // Normalize to fractions (sum ≈ 1) for the engine.
        const rawNationalPcts = settings.national_quarter_pcts ?? [0.25, 0.25, 0.25, 0.25];
        const nationalWeights = (() => {
          const sum = rawNationalPcts.reduce((a: number, b: number) => a + b, 0);
          if (sum > 2) return rawNationalPcts.map((v: number) => v / sum); // stored as percentages, normalize
          return rawNationalPcts; // already fractions
        })();
        const engineSeasonalWeights = agentSeasonalWeights
          ?? (settings.use_national_seasonality ? nationalWeights : [0.25, 0.25, 0.25, 0.25]);
        const engineFraction = seasonalFractionElapsed(engineSeasonalWeights);
        const seasonalSource = agentSeasonalWeights ? "agent (5-yr pattern)" : settings.use_national_seasonality ? "national" : "default";

        // Cast transactions to the shape engines expect
        const txForEngines = (transactions ?? []).map((tx: Record<string, unknown>) => ({
          ...tx,
          status: "closed" as const,
        })) as unknown as CoreTransaction[];
        const _ytdTxForEngines = txForEngines.filter(
          (tx) => tx.date.startsWith(String(currentYear)),
        );

        // Shared computations
        const avgDealGCI = ytdTx.length > 0 ? ytdGCI / ytdTx.length : 0;
        // ACTIVE deals only — this feeds projectedYearEndTransactions and the
        // "active deals" copy Captain speaks aloud.
        const pipelineCount = livePipeline.length;
        const remaining = daysRemaining(today);
        const _elapsedDays = dayOfYear(today);

        // 1. Projection Engine — uses engineFraction (agent-specific seasonal weights)
        // Projection input is pipeline-weighted + listing-weighted GCI, exactly
        // as the dashboard does (dashboard-content.tsx: `pipelineWeightedGCI +
        // listingWeightedGCI`). Survival's monthly-income input below still
        // uses pipeline-only, matching the dashboard's pipelineMonthlyEst.
        const projGCI = projectedYearEndGCI(
          ytdGCI, pipelineWeighted + listingWeightedGCI, engineFraction, settings.goal_gci ?? 0,
        );
        const projDeals = projectedYearEndTransactions(
          ytdTx.length, pipelineCount, engineFraction,
        );
        const trend = trendDirection(txForEngines, today);
        const dailyPace = settings.goal_gci > 0
          ? dailyPaceRequired(settings.goal_gci, ytdGCI, remaining)
          : 0;

        // Also compute a naive (non-seasonal) projection so AI can contrast
        const naiveFraction = Math.max(dayOfYear() / 365, 0.01);
        const naiveProjection = ytdGCI / naiveFraction;

        // 2. Canadian Tax Engine — projected net income after expenses.
        // Moved above survival because cashPosition below needs ytdTaxSetAside.
        // agentPct is still used downstream (paycheque allocation example strings).
        // Plan-aware: under 'real' the pXX_YY regex matches nothing — use the
        // pre-cap split as the illustrative agent share for HST example strings.
        const splitMatch2 = settings.split_preset?.match(/p(\d+)_(\d+)/);
        const agentPct =
          settings.comp_plan === "real"
            ? settings.real_pre_cap_agent_pct
            : splitMatch2
              ? Number(splitMatch2[1]) / 100
              : 1;
        // D-2 fix (Audit 1 2026-04-22): replaced old inline formula
        // `projGCI * agentPct - (expensesYTD / engineFraction)` with canonical
        // helper. Old formula ignored tx fees + monthly brokerage × 12, and
        // double-applied season scaling via `expensesYTD / engineFraction`.
        // This now matches dashboard-content.tsx:596-603 exactly.
        // On the projection as tax-year income (projGCI for an accrual agent).
        const taxProjGCI = taxYearProjectedGCI(projGCI, taxGCIAdjustment);
        const projectedNetIncome = computeProjectedNetForTax({
          projectedGCI: taxProjGCI,
          expensesYTD,
          expensesRemaining,
          settings,
          projectedDealCount: projDeals,
          now: today,
        });
        const taxResult: CanadianTaxResult = calculateTax(
          projectedNetIncome,
          (settings.province ?? "ontario") as Province,
          projDeals,
        );
        // The cash position below feeds Survival and the Runway Score, which
        // stay on closing dates: its tax to date is the estimate on the
        // closing-date projection, the dashboard's closingYearTaxBurden.
        // taxResult's for an accrual agent.
        const closingYearTaxBurden = taxGCIAdjustment === 0
          ? taxResult.totalBurden
          : calculateTax(
              computeProjectedNetForTax({
                projectedGCI: projGCI,
                expensesYTD,
                expensesRemaining,
                settings,
                projectedDealCount: projDeals,
                now: today,
              }),
              (settings.province ?? "ontario") as Province,
              projDeals,
            ).totalBurden;

        // 3. Cash Position Engine — implied business cash from YTD activity.
        // CRITICAL: must mirror dashboard-content.tsx:615-634 exactly so chat
        // and dashboard never disagree on the Survival/Runway Score inputs.
        // Prior bug: chat passed settings.cash_reserve (raw manual field) into
        // survivalResult, while dashboard passed cashPosition.effectiveCash.
        // That let Survival swing from 95/100 (strong) on the dashboard to
        // 25/100 (critical) in Captain's answer for the same agent, same
        // moment — then Captain gave alarmist "build up your buffer" advice
        // on a wrong number. See feedback_data_consistency_protocol.md.
        const hstRateValue = gstHstRate((settings.province ?? "ontario") as Province);
        // D-4 fix (Audit 1 2026-04-22): canonical HST helper. Previous inline
        // formula `ytdGCI * hstRate` missed the `brokerageWithholdsHst` case
        // (when the brokerage collects and remits, the agent's cash-flow view
        // is $0 collected). `computeHSTCollected` returns 0 when
        // !registered OR brokerage withholds. See hst-engine.ts.
        const ytdHstCollected = computeHSTCollected({
          ytdGCI,
          hstRate: hstRateValue,
          // Registration is the explicit `gst_hst_registered` flag ONLY — must
          // match the dashboard (dashboard-content.tsx: `settings?.gst_hst_registered
          // ?? false`). A populated `business_number` does NOT imply HST
          // registration (a BN can exist for payroll/import accounts with no
          // GST/HST program), so the old `|| !!business_number` fallback (fixed
          // 2026-06-26) made the chat collect HST the dashboard didn't, diverging
          // the cash position → survival → Runway Score. See
          // memory/findings/dashboard_metric_divergence_fix_2026-06-26.md.
          isRegistered: settings.gst_hst_registered ?? false,
          brokerageWithholdsHst: settings.brokerage_withholds_hst ?? false,
          // The HST commission statements show, on the deals it was entered for.
          recorded: statementHstShare(ytdTx),
        });
        // expensesYTD is already net of the ITCs a registrant claims
        // (expense-totals-engine), so no further ITC comes off the HST owing.
        // Lockstep with dashboard-content.tsx and effective-cash.ts.
        const ytdHstOnExpenses = 0;
        // Plan-aware (REAL waterfall or legacy split) — must stay in lockstep
        // with dashboard-content.tsx's cash-position block (the 53/61 pair):
        // its planDeals, the cap year's carry-over + the deals ytdGCI sums.
        const { grossAfterPlan: cpGrossAfterPlan } = computePlanGross(settings, ytdGCI, {
          deals: toPlanDeals(carryOverTx, ytdTx),
          windowStart: `${currentYear}-01-01`,
          windowEnd: `${currentYear + 1}-01-01`,
          asOf: todayISO,
        });
        const cpBrokerageFees = (settings.monthly_brokerage_fee ?? 0) * (today.getMonth() + 1);
        const cpYtdAgentNet = Math.max(0, cpGrossAfterPlan - cpBrokerageFees);
        const cashPosition: CashPositionResult = computeCashPosition({
          ytdGCI,
          ytdAgentNet: cpYtdAgentNet,
          ytdExpenses: expensesYTD,
          ytdTaxSetAside: closingYearTaxBurden * Math.min(engineFraction, 1),
          ytdHstCollected,
          ytdHstOnExpenses,
          brokerageWithholdsHst: settings.brokerage_withholds_hst ?? false,
          manualCashReserve: settings.cash_reserve ?? 0,
          fractionElapsed: engineFraction,
        });

        // 4. Survival Engine — uses implied cash (cashPosition.effectiveCash),
        // NOT the raw cash_reserve field. Matches dashboard-content.tsx:637-642.
        // Pipeline monthly income via canonical helper (D-1, Audit 1 2026-04-22):
        // must match dashboard's weighted / remainingMonths formula — not the
        // pre-fix heuristic (pipelineWeighted * 0.5) / 12.
        const pipelineMonthlyEst = computePipelineMonthlyIncome(pipelineWeighted, engineFraction);
        const survival: SurvivalResult = survivalResult(
          settings.monthly_brokerage_fee ?? 0,
          monthlyRecurring,
          cashPosition.effectiveCash,
          pipelineMonthlyEst,
        );

        // 5. Health Report + Runway Score Engine
        const healthReport = buildHealthReport(
          ytdGCI, settings.goal_gci ?? 0, engineFraction, pipelineWeighted, expensesYTD,
        );

        // 6. Benchmark Engine
        const benchmark: BenchmarkResult = benchmarkCompare(
          projGCI, settings.experience_years ?? null,
        );

        // 7. Runway Score (composite) — now built from the same Survival input
        // the dashboard used, so the two surfaces return identical scores.
        const runwayScore: RunwayScoreResult = computeRunwayScore(
          healthReport, benchmark.percentile, survival.months,
        );

        // 7. Probabilistic Forecast Engine
        const bands: ProbabilityBands = probabilityBands(
          txForEngines, projGCI, engineFraction, today,
        );

        // 8. Where You Stand Engine
        // (Market-momentum input retired with the licensed market data layer.)
        const cohort = benchmark.cohort;
        const hasPriorYear = (historyItems ?? []).some(
          (h: { year: number; annual_gci: number }) => h.year < currentYear && h.annual_gci > 0,
        );
        const wysResult: WhereYouStandResult = computeWhereYouStand({
          ytdGCI,
          ytdDealCount: ytdTx.length,
          projectedGCI: projGCI,
          avgDealGCI: avgDealGCI,
          goalGCI: settings.goal_gci ?? 0,
          fraction: engineFraction,
          benchmark,
          marketMomentum: null,
          experienceYears: settings.experience_years ?? null,
          cohort,
          hasPriorYearData: hasPriorYear,
          currentQuarter: getCurrentQuarter(today),
          now: today,
        });

        // 10. Deviation Engine
        const tier = experienceTier(settings.experience_years);
        const monthsElapsed = Math.max(1, today.getMonth() + 1);
        const currentMonthlyGCI = ytdGCI / monthsElapsed;
        const currentMonthlyDeals = ytdTx.length / monthsElapsed;
        const currentExpenseRatio = ytdGCI > 0 ? expensesYTD / ytdGCI : 0;

        // Count activities for current period
        const currentMonthlyTouchpoints = (activities ?? []).length / Math.max(1, monthsElapsed);

        const baselines = computeBaselines(
          txForEngines,
          (activities ?? []) as unknown as ContactActivity[],
          monthlyRecurring,
          currentMonthlyGCI,
          today,
        );
        const deviations = detectAllDeviations(
          baselines,
          currentMonthlyGCI,
          currentMonthlyDeals,
          currentExpenseRatio,
          currentMonthlyTouchpoints,
        );
        const deviationFragment = deviationPromptFragment(deviations, tier);

        // 11. Insights Engine
        const insights: Insight[] = generateInsights({
          transactions: txForEngines,
          pipelineDeals: (pipeline ?? []).map((d: Record<string, unknown>) => ({
            ...d,
            probability_override: d.probability_override as number | null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          })) as any,
          goalGCI: settings.goal_gci ?? 0,
          seasonalWeights: engineSeasonalWeights,
          expensesYTD,
          monthlyRecurringExpenses: monthlyRecurring,
          capIsConfigured: false,
          hasHitCap: false,
          gciRemainingToCap: 0,
          postCapAgentPct: 0,
          estimatedCapMonth: null,
          forecastReadiness: settings.goal_gci > 0 ? 0.8 : 0.2,
          // Engine only reads year/annual_gci/annual_tx — wider HistoryItem fields
          // (id, user_id, quarter_gci, etc.) aren't needed here, so cast through unknown.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          historyItems: (historyItems ?? []) as any,
          runwayScore: runwayScore.score,
          runwayGrade: runwayScore.grade,
          runwayStateLabel: runwayScore.stateLabel,
          runwayWeakestLabel: healthReport.weakestLabel,
          now: today,
        }, 5);

        // ── Build computed outputs context string ──────────────────────────
        const engineLines: (string | null)[] = [
          "",
          "── COMPUTED ENGINE OUTPUTS (use these exact figures, do not recalculate) ──",
          `Seasonality Source: ${seasonalSource}`,
          `Seasonal Fraction Elapsed: ${(engineFraction * 100).toFixed(1)}% of year's expected production`,
          `Projected Year-End GCI: ${fmtCurrency(projGCI)} (uses ${seasonalSource} seasonal weighting)`,
          `Without Seasonality (naive linear): ${fmtCurrency(naiveProjection)}`,
          `Projected Year-End Deals: ${projDeals}`,
          `Pace Status: ${(() => { const ep = settings.goal_gci > 0 ? paceVsGoalPercent(settings.goal_gci, ytdGCI, engineFraction) : 0; return `${ep >= 0 ? "+" : ""}${Math.round(ep)}% ${ep >= 0 ? "ahead of" : "behind"} seasonal pace`; })()}`,
          `Trend: ${trend === "up" ? "Up" : trend === "down" ? "Down" : "Flat"}`,
          settings.goal_gci > 0 ? `Daily Pace Needed: ${fmtCurrency(dailyPace)}/day to hit goal (${remaining} days remaining)` : null,
          "",
          `Runway Score: ${runwayScore.score}/100 (${runwayScore.stateLabel})`,
          ...runwayScore.components.map((c) => `  - ${c.label}: ${c.score}/100 (weight: ${c.weight})`),
          "",
          // Expense data completeness context — helps AI judge if expense score is realistic
          (() => {
            // Lines and categories with an amount this year. Counting
            // expense_items rows gave the size of the seeded list (the same
            // for every account), not what has been recorded.
            const tracked = trackedExpenseCounts(trackedExpenseLines, expenseCategoryRows);
            const expenseRatio = ytdGCI > 0 ? (expensesYTD / ytdGCI * 100) : 0;
            // The band every screen shows for this ratio (EXPENSE_RATIO_BANDS).
            const expenseBand = expenseRatioBand(ytdGCI > 0 ? expensesYTD / ytdGCI : NaN);
            const lines = [
              `Expense Data: ${fmtCurrency(expensesYTD)} YTD across ${tracked.lines} expense lines with an amount in ${tracked.categories} categories (expense-to-GCI ratio: ${expenseRatio.toFixed(1)}%)`,
              `  ${EXPENSE_RATIO_COPY.targetSentence} ${EXPENSE_RATIO_COPY.provenance}`,
              `  Band shown on the user's screens: ${expenseBand ? `${expenseBand.label} (${expenseRatioBandRange(expenseBand)})` : "none (no GCI yet, or no expenses recorded)"}`,
            ];
            if (ytdGCI > 0 && expensesYTD / ytdGCI < EXPENSE_RATIO_LIKELY_INCOMPLETE_BELOW) {
              lines.push(`  ⚠ Expense ratio (${expenseRatio.toFixed(1)}%) is unusually low — likely indicates incomplete expense tracking, not actual low costs. Most agents have desk fees, insurance, marketing, vehicle, MLS dues, and other costs. Gently note this to the user.`);
            }
            return lines.join("\n");
          })(),
          "",
          `Survival: ${survival.label} (Risk: ${survival.riskLevel === "notConfigured" ? "Not Configured" : `${RISK_LEVEL_LABEL[survival.riskLevel]}, ${RISK_BAND_RANGE[survival.riskLevel]}`}, includes pipeline income estimate)`,
          `  Bands shown on the user's screens: ${RISK_BAND_LADDER}`,
          survival.monthlyBurn > 0 ? `  Monthly Burn: ${fmtCurrency(survival.monthlyBurn)}` : null,
          survival.monthlyBurn > 0 && survival.monthlyIncome > 0
            ? `  Pipeline income estimate: ${fmtCurrency(survival.monthlyIncome)}/mo (the months above are cash ÷ (burn − this estimate))`
            : null,
          "",
          `Tax Estimates (${settings.business_structure ?? "sole proprietor"}, ${settings.province}):`,
          `  - Income reporting method (Settings → Tax Filing): ${INCOME_REPORTING_METHOD_SETTING.options[incomeMethod]}`,
          taxGCIAdjustment !== 0
            ? `  - Projected GCI as tax-year income: ${fmtCurrency(taxProjGCI)} (projected GCI ${fmtCurrency(projGCI)} ${taxGCIAdjustment > 0 ? "+" : "-"} ${fmtCurrency(Math.abs(taxGCIAdjustment))} of commissions paid in a different year from closing). The tax figures below are on it; production figures (YTD GCI, deals, pace, Runway Score) stay on closing dates.`
            : null,
          `  - Projected Net Self-Employment Income: ${fmtCurrency(projectedNetIncome)}`,
          `  - Effective Rate: ${(taxResult.effectiveRate * 100).toFixed(1)}%`,
          `  - Total Tax + CPP Burden: ${fmtCurrency(taxResult.totalBurden)}`,
          projDeals > 0 ? `  - Per-Deal Tax Portion (estimate): ${fmtCurrency(taxResult.perDealSetAside)}` : null,
          `  - Quarterly Instalment: ${fmtCurrency(taxResult.quarterlyEstimate)}`,
          "",
          `Benchmark: ${benchmark.percentile}th percentile in ${COHORT_LABELS[benchmark.cohort]} cohort${settings.experience_years != null ? ` (${settings.experience_years} years experience)` : ""}`,
          benchmark.distanceToNextTier != null && benchmark.nextTierLabel
            ? `  Distance to ${benchmark.nextTierLabel}: ${fmtCurrency(benchmark.distanceToNextTier)} more projected GCI`
            : null,
          "",
          "Probability Bands (year-end GCI):",
          `  - Pessimistic (P25): ${fmtCurrency(bands.p25)}`,
          `  - Base (P50): ${fmtCurrency(bands.p50)}`,
          `  - Optimistic (P75): ${fmtCurrency(bands.p75)}`,
          `  - Confidence: ${bands.confidence} (${bands.monthsOfData} months of data)`,
          "",
          `Where You Stand: ${wysResult.bandLabel} — ${wysResult.identityLine}`,
          `Momentum: ${wysResult.momentumLabel}${wysResult.momentumDetail ? ` — ${wysResult.momentumDetail}` : ""}`,
          wysResult.distanceLine ? `Next Tier: ${wysResult.distanceLine}` : null,
          wysResult.diagnosisLine ? `Diagnosis: ${wysResult.diagnosisLine}` : null,
        ];

        // Deviation fragment (only included if deviations exist)
        if (deviationFragment) {
          engineLines.push("", deviationFragment);
        }

        // Top insights
        if (insights.length > 0) {
          engineLines.push("", "Top Insights:");
          insights.forEach((ins, i) => {
            engineLines.push(`${i + 1}. [${ins.type.toUpperCase()}] ${ins.title}: ${ins.message}`);
          });
        }

        // ── Tax Intelligence Block ──────────────────────────────────────────
        // Pre-computed tax insights the Flight Crew can surface proactively.
        // Rule: NEVER encourage higher claims or suggest specific percentages
        // for vehicle/home-office business-use. Only promote responsible documentation.
        const taxIntelLines: (string | null)[] = [
          "",
          "── TAX INTELLIGENCE (surface these proactively when relevant) ──",
        ];

        // 1. Missing Deduction Detection — core categories with nothing tracked
        //    (no receipt this year, no monthly figure, no active recurring expense).
        taxIntelLines.push(
          missingDeductionsLine({
            closedDealsYTD: ytdTx.length,
            lines: trackedExpenseLines,
            categories: expenseCategoryRows,
          }),
        );

        // 2. Tax Installment Cash Flow Planning
        {
          const quarterlyInstalment = taxResult.quarterlyEstimate;
          const perDealSetAside = taxResult.perDealSetAside;
          const currentQ = getCurrentQuarter(today);
          const _nextInstalmentQ = currentQ < 4 ? currentQ + 1 : 1;
          const nextInstalmentLabel = currentQ === 1 ? "June 15" : currentQ === 2 ? "Sep 15" : currentQ === 3 ? "Dec 15" : "Mar 15";
          if (quarterlyInstalment > 500) {
            taxIntelLines.push(
              `[INSTALMENT PLANNING] Quarterly instalment estimate: ${fmtCurrency(quarterlyInstalment)}. ` +
              `Next CRA instalment date: ${nextInstalmentLabel}. ` +
              `Per-deal tax portion: ${fmtCurrency(perDealSetAside)}. ` +
              `${CANONICAL_TAX_DISCLAIMER}`,
            );
          }
        }

        // 3. GST/HST Refund vs. Owing Forecast
        {
          // D-4 fix (Audit 1 2026-04-22): replaced broken inline formula
          // `ytdGCI * agentPct * hstRate` with the canonical helper. HST is
          // charged on the full commission invoiced to the client — the
          // agent/brokerage split affects who collects, not the HST base.
          // Using the helper also eliminates the prior self-contradiction
          // where this block disagreed with the earlier `ytdHstCollected`
          // computation at ~line 538 in the same response. See hst-engine.ts.
          const filingFreq = (settings.filing_frequency ?? "quarterly") as FilingFrequency;
          const hstRateLocal = gstHstRate((settings.province ?? "ontario") as Parameters<typeof gstHstRate>[0]);
          const totalHSTCollected = computeHSTCollected({
            ytdGCI,
            hstRate: hstRateLocal,
            // gst_hst_registered ONLY — matches dashboard. See the ytdHstCollected
            // site above + dashboard_metric_divergence_fix_2026-06-26.md.
            isRegistered: settings.gst_hst_registered ?? false,
            brokerageWithholdsHst: settings.brokerage_withholds_hst ?? false,
            recorded: statementHstShare(ytdTx),
          });
          const receiptDetails = (receiptDetailsRows ?? []) as { total_amount?: number | null; tax_amount?: number | null; category_key?: string | null }[];
          // Same limits as the GST34 pre-fill (itcForExpense): half of meals
          // and entertainment, and the business-use share of vehicle costs
          // and of Home Office bills. Both shares are the same figures the
          // expense totals above were netted with.
          const vehicleUse = expenseTaxCtx.vehicleBusinessUsePct;
          const homeUse = expenseTaxCtx.homeOfficeBusinessUsePct;
          const receiptITCs = receiptDetails.reduce(
            (sum, r) => sum + itcForExpense(Number(r.tax_amount ?? 0), r.category_key, vehicleUse, false, homeUse).claimable, 0);
          const recurringITCs = recurringHSTEntriesForPeriod(recurringExps, `${todayISO.slice(0, 4)}-01-01`, todayISO)
            .reduce((sum, e) => sum + itcForExpense(e.tax_amount, e.category_key, vehicleUse, e.vehicle_use, homeUse).claimable, 0);
          const totalITCsClaimed = receiptITCs + recurringITCs;
          const netHST = totalHSTCollected - totalITCsClaimed;
          if (ytdGCI > 0) {
            const hstLabelLocal = gstHstLabel((settings.province ?? "ontario") as Parameters<typeof gstHstLabel>[0]);
            const contextLine = settings.brokerage_withholds_hst
              ? `Brokerage withholds ${hstLabelLocal} and remits to CRA — agent-side collected view is $0. ` +
                `The filing view (T2125 / GST34) still reports the collected amount on invoiced GCI — that's a filing matter, not a cash-flow one. `
              : !(settings.gst_hst_registered ?? false)
                ? `Agent is not registered for ${hstLabelLocal}. ${SMALL_SUPPLIER_RULE} `
                : "";
            taxIntelLines.push(
              `[GST/HST FORECAST] ${contextLine}` +
              `Estimated ${hstLabelLocal} collected YTD: ~${fmtCurrency(totalHSTCollected)}. ` +
              `ITCs estimated from receipts: ${fmtCurrency(totalITCsClaimed)}. ` +
              `Estimated net ${netHST >= 0 ? "payable" : "refundable"}: ${fmtCurrency(Math.abs(netHST))}. ` +
              `Filing frequency: ${filingFreq}. ` +
              (receiptCount != null && receiptCount < ytdTx.length * 3
                ? `Receipt capture rate: ${receiptCount} receipts vs ${ytdTx.length} deals. Every business receipt may support an ITC. `
                : "") +
              `${CANONICAL_TAX_DISCLAIMER}`,
            );
          }
        }

        // 4. Expense Ratio Trend Warning (YoY comparison)
        {
          const currentRatio = ytdGCI > 0 ? expensesYTD / ytdGCI : 0;
          const priorYears = (historyItems ?? [])
            .filter((h: { year: number; annual_gci: number; annual_expenses?: number }) =>
              h.year < currentYear && h.annual_gci > 0)
            .sort((a: { year: number }, b: { year: number }) => b.year - a.year);
          if (priorYears.length > 0 && ytdGCI > 0) {
            const lastYear = priorYears[0] as { year: number; annual_gci: number; annual_expenses?: number };
            const priorRatio = lastYear.annual_gci > 0 && (lastYear.annual_expenses ?? 0) > 0
              ? (lastYear.annual_expenses ?? 0) / lastYear.annual_gci
              : null;
            if (priorRatio != null && currentRatio > priorRatio + 0.05) {
              taxIntelLines.push(
                `[EXPENSE TREND] Current expense ratio: ${(currentRatio * 100).toFixed(1)}%. ` +
                `Prior year (${lastYear.year}) expense ratio: ${(priorRatio * 100).toFixed(1)}%. ` +
                `Year-over-year delta: +${((currentRatio - priorRatio) * 100).toFixed(1)} percentage points. ` +
                `Describe the numerical change only — draw no qualitative judgment on the trend.`,
              );
            }
          }
        }

        // 5. Incorporation Decision Support
        if (projectedNetIncome > 50000 && (settings.business_structure ?? "sole_proprietor") !== "corporation") {
          taxIntelLines.push(
            `[INCORPORATION SIGNAL] Projected net income: ${fmtCurrency(projectedNetIncome)}. ` +
            `Agent's current structure: ${settings.business_structure ?? "sole proprietor"}. ` +
            `CRA small-business deduction and corporate tax rates differ from personal marginal rates at this income level. ` +
            `State the structure comparison as rule and math only — do not characterize incorporation as advisable or appropriate. ` +
            `${CANONICAL_TAX_DISCLAIMER}`,
          );
        }

        // 6. Receipts behind the amounts: how many expense lines with an
        //    amount this year have a receipt logged, and where the rest come from.
        taxIntelLines.push(
          documentationLine({
            lines: trackedExpenseLines,
            receiptByKey: receiptTotals.byKey,
            receiptCount: receiptCount ?? 0,
          }),
        );

        // 7. Seasonal tax estimate adjustments
        // A heavy quarter — agent earning disproportionately. The quarter is
        // derived from `today` inside the helper (0-based index, 1-based label).
        taxIntelLines.push(
          seasonalCommissionPatternLine({
            today,
            seasonalWeights: engineSeasonalWeights,
            ytdTx,
            projectedGCI: taxProjGCI,
            annualTaxEstimate: taxResult.totalBurden,
            perDealSetAside: taxResult.perDealSetAside,
          }),
        );

        // 8. CCA (Depreciation) Reminders — over $500 on the hardware item this year
        taxIntelLines.push(ccaOpportunityLine(trackedExpenseLines));

        // 9. Filing Deadline Countdown
        {
          const filingFreq = (settings.filing_frequency ?? "quarterly") as FilingFrequency;
          try {
            const currentPeriod = getCurrentFilingPeriod(filingFreq, undefined, today);
            const deadlineInfo = deadlineUrgency(currentPeriod.deadline, today);
            if (deadlineInfo.daysUntil <= 30 && deadlineInfo.daysUntil > 0) {
              taxIntelLines.push(
                `[FILING DEADLINE] ${filingFreq.charAt(0).toUpperCase() + filingFreq.slice(1)} GST/HST return ` +
                `for ${currentPeriod.label} is due ${currentPeriod.deadline} (${deadlineInfo.label}). ` +
                `Days remaining: ${deadlineInfo.daysUntil}. ` +
                `The Tax page includes a GST34 pre-fill tool. State the date and available tool only — use no urgency language.`,
              );
            } else if (deadlineInfo.daysUntil <= 0) {
              taxIntelLines.push(
                `[OVERDUE FILING] ${filingFreq.charAt(0).toUpperCase() + filingFreq.slice(1)} GST/HST return ` +
                `for ${currentPeriod.label} was due ${currentPeriod.deadline} (${deadlineInfo.label}). ` +
                `CRA charges interest at the prescribed rate plus a late-filing penalty (1% of balance owing + 0.25% per month, up to 12 months, per ETA s.280) from the day after the due date. ` +
                `State the rule and the date only.`,
              );
            }
          } catch {
            // Non-critical — filing period computation may fail if settings are incomplete
          }
        }

        taxIntelLines.push("── END TAX INTELLIGENCE ──");
        engineLines.push(...taxIntelLines);

        // ── Per-Paycheque Allocation Guidance ──────────────────────────────
        // Who handles the GST/HST, and the engine's tax portion of a
        // commission: the year's estimate × the commission ÷ projected GCI,
        // the figure the deal-close screens print (paycheque-allocation-intel).
        engineLines.push(
          ...paychequeAllocationLines({
            province: settings.province ?? "ontario",
            brokerageWithholdsHst: settings.brokerage_withholds_hst === true,
            agentPct,
            projectedGCI: taxProjGCI,
            annualTaxEstimate: taxResult.totalBurden,
            perDealTaxPortion: taxResult.perDealSetAside,
          }),
        );

        engineLines.push("── END COMPUTED ENGINE OUTPUTS ──");

        financialContext += "\n\n" + engineLines.filter(Boolean).join("\n");
      } catch (engineErr) {
        // ZERO_DATA_SKIP_ENGINES is an intentional early-exit for brand-new
        // accounts — not a failure, so we don't log it as a warning.
        if ((engineErr as Error)?.message !== "ZERO_DATA_SKIP_ENGINES") {
          // Engine computation is non-critical — the AI still has raw financial data
          log.warn({ err: engineErr }, "[chat] Engine computation failed, continuing with raw data");
        }
      }
    }

    // ── Team context (if user belongs to an org) ────────────────────────
    const { data: membership } = await supabase
      .from("organization_members")
      .select("org_id, role, organizations(name)")
      .eq("user_id", user.id)
      .eq("status", "active")
      .maybeSingle();

    if (membership?.org_id) {
      const [{ data: teamPerf }, { data: activityData }] = await Promise.all([
        supabase
          .from("org_agent_performance")
          .select("user_id, agent_name, role, ytd_gci, deal_count, pipeline_count, pipeline_value, goal_gci")
          .eq("org_id", membership.org_id),
        supabase.rpc("fn_org_crm_activity_summary", { p_org_id: membership.org_id }),
      ]);

      if (teamPerf && teamPerf.length > 1) {
        const leader = teamPerf.find(
          (m) => m.role === "owner" || m.role === "team_leader"
        );
        const leaderName = leader?.agent_name?.split(" ")[0] ?? "your team lead";
        const orgData = membership.organizations as unknown as { name: string } | { name: string }[] | null;
        const teamName = (Array.isArray(orgData) ? orgData[0]?.name : orgData?.name) ?? "your team";

        const avgGci    = teamPerf.reduce((s, m) => s + (m.ytd_gci ?? 0), 0) / teamPerf.length;
        const avgDeals  = teamPerf.reduce((s, m) => s + (m.deal_count ?? 0), 0) / teamPerf.length;
        const avgPipeline = teamPerf.reduce((s, m) => s + (m.pipeline_count ?? 0), 0) / teamPerf.length;
        const avgPipelineValue = teamPerf.reduce((s, m) => s + (m.pipeline_value ?? 0), 0) / teamPerf.length;

        // Find this user's row in the team view
        const myRow = teamPerf.find((m) => m.user_id === user.id);
        const myActivity = (activityData ?? []).find((a: { user_id: string }) => a.user_id === user.id);
        const avgTouchpoints = activityData && (activityData as { total_activities: number }[]).length > 0
          ? (activityData as { total_activities: number }[]).reduce((s, a) => s + (a.total_activities ?? 0), 0) / (activityData as unknown[]).length
          : 0;

        financialContext += `\n\nTEAM CONTEXT (${teamName}, ${teamPerf.length} agents):
Team Leader: ${leaderName}
Team Avg YTD GCI: ${fmtCurrency(avgGci)}
Team Avg Closed Deals: ${Math.round(avgDeals)}
Team Avg Potential Deals: ${Math.round(avgPipeline)}
IMPORTANT: When comparing this agent to team averages, always reference ${leaderName} by name (not "team lead" or "your manager"). Suggest discussions with ${leaderName} when coaching opportunities arise.`;

        // ── T5: Team comparative insights ─────────────────────────────────
        if (myRow) {
          const elapsedDays = dayOfYear(atlanticNoon());
          const seasonalFraction = Math.max(elapsedDays / 365, 0.01);

          const comparativeInsights = generateTeamComparativeInsights({
            agent: {
              ytd_gci:        myRow.ytd_gci ?? 0,
              deal_count:     myRow.deal_count ?? 0,
              pipeline_count: myRow.pipeline_count ?? 0,
              pipeline_value: myRow.pipeline_value ?? 0,
              goal_gci:       myRow.goal_gci ?? null,
              expense_ratio:  null, // Tier 3 — not exposed
              ytd_touchpoints: myActivity?.total_activities ?? 0,
            },
            team: {
              avg_ytd_gci:        avgGci,
              avg_deal_count:     avgDeals,
              avg_pipeline_count: avgPipeline,
              avg_pipeline_value: avgPipelineValue,
              avg_expense_ratio:  null,
              avg_ytd_touchpoints: avgTouchpoints,
              member_count:       teamPerf.length,
            },
            leaderFirstName: leaderName,
            teamName,
            seasonalFraction,
          }, 3);

          if (comparativeInsights.length > 0) {
            financialContext += `\n\nTEAM COMPARATIVE INSIGHTS (pre-computed — surface these when relevant):\n` +
              comparativeInsights
                .map((i) => `[${i.severity.toUpperCase()}] ${i.title}: ${i.message}`)
                .join("\n");
          }
        }

        // ── Leader nudge: flag inactive members in first week ─────────────
        const isLeaderOrOwner = membership.role === "owner" || membership.role === "admin" || membership.role === "team_leader";
        if (isLeaderOrOwner && teamPerf.length > 1) {
          const inactiveMembers = teamPerf.filter(
            (m) =>
              m.user_id !== user.id &&
              (m.deal_count ?? 0) === 0 &&
              (m.pipeline_count ?? 0) === 0,
          );
          if (inactiveMembers.length > 0) {
            const names = inactiveMembers
              .map((m) => m.agent_name?.split(" ")[0] ?? "an agent")
              .join(", ");
            financialContext += `\n\n[INACTIVE MEMBERS] ${inactiveMembers.length} of ${teamPerf.length - 1} agents ` +
              `(${names}) have no transactions or potential deals yet. ` +
              `If the topic is relevant, gently suggest the leader check in with them about getting started — ` +
              `entering even one potential deal or past transaction helps unlock their dashboard insights. ` +
              `Keep the tone encouraging, not critical.`;
          }
        }
      }
    }
  } catch {
    financialContext = "Business data temporarily unavailable.";
  }

  // Wait for troubleshooting context and memories to finish building
  const [memoriesText] = await Promise.all([memoriesPromise, troubleshootingPromise]);

  // Prepend remembered facts about this agent to the financial context
  if (memoriesText) {
    financialContext = `REMEMBERED ABOUT THIS AGENT (from past conversations — use to personalize responses):\n${memoriesText}\n\n---\n\n` + financialContext;
  }

  // Strip any system-role messages from the client — only user/assistant allowed.
  // Cap each message to 4000 chars and limit total conversation to ~200K chars.
  // Claude's 1M context is much larger than Groq's 128K — we can keep more history.
  const MAX_CONVERSATION_CHARS = 200_000;
  const filtered = messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({ role: m.role, content: String(m.content ?? "").slice(0, 4000) }))
    .filter((m) => m.content.length > 0); // Drop empty messages — Anthropic rejects them
  // Keep the most recent messages that fit within the budget
  let totalChars = 0;
  let startIdx = filtered.length;
  for (let i = filtered.length - 1; i >= 0; i--) {
    totalChars += filtered[i].content.length;
    if (totalChars > MAX_CONVERSATION_CHARS) break;
    startIdx = i;
  }
  const safeMessages = filtered.slice(startIdx);

  // Anthropic requires the first message to be from the user.
  // Strip leading assistant messages (greeting/nudge).
  while (safeMessages.length > 0 && safeMessages[0].role !== "user") {
    safeMessages.shift();
  }

  // Guard: need at least one user message
  if (safeMessages.length === 0) {
    return new Response("No messages to process. Please try again.", { status: 400 });
  }

  const pageContext = safePage
    ? `\nThe user is currently viewing the "${safePage.replace(/^\//, "")}" page. Prioritize answers relevant to what they're looking at.`
    : "";

  // ── 6. Build troubleshooting injection ───────────────────────────────────
  // Enhancement #3: Build deep link references for the matched topics
  const actionLinks = topTopics
    .flatMap((t) => TOPIC_ACTION_LINKS[t] ?? [])
    .filter((link, i, arr) => arr.findIndex((l) => l.href === link.href) === i); // dedupe
  const deepLinksBlock = actionLinks.length > 0
    ? `\nRELEVANT PAGE LINKS (use these in your response when suggesting the user take action):
${actionLinks.map((l) => `- [${l.label}](${l.href})`).join("\n")}
When suggesting fixes, include the relevant link in markdown format so the user can navigate directly.`
    : "";

  // Enhancement #4: Escalation block when user is stuck
  const escalationBlock = isEscalation
    ? `\n\nESCALATION DETECTED: The user has asked ${preFollowUps}+ follow-up questions on this topic and may be stuck.
Instead of another explanation, provide:
1. A structured summary of what you've diagnosed so far
2. The specific data points that seem unusual
3. 2-3 concrete actions they can take right now
4. A note: "If this still doesn't look right, reach out to support@agentrunway.ca with this summary and we'll investigate your account directly."
Keep your tone supportive, not defensive.`
    : "";

  const troubleshootingInjection = troubleshootingContext
    ? `\n\n--- TOPIC-SPECIFIC TROUBLESHOOTING GUIDE ---
The user's message matched these topics: [${topTopics.join(", ")}].
Use the following playbook(s) and diagnostic data to give a precise, data-backed answer.
When explaining calculations, walk through the steps using THEIR numbers from the diagnostic data.
If their numbers reveal the cause of their issue, name it directly.
${deepLinksBlock}
${troubleshootingContext}${escalationBlock}
--- END TROUBLESHOOTING GUIDE ---`
    : "";


  // ── 6b. Model routing — select tier based on topic + message complexity ──
  const { tier } = selectModelTier(
    topTopics,
    String(latestUserMessage),
    isTroubleshooting,
  );

  // Dynamic max_tokens: must be generous enough for multi-step tool calls.
  // Each tool call step (search → update → response) needs output tokens for
  // the tool_use JSON block + reasoning. 600 was too low and caused silent failures.
  // Opus 5.5 always thinks, and thinking counts against the cap: the complex
  // tier gets room for it (you pay only for what's used).
  const maxTokensFor = (t: ClaudeTier) => (t === "complex" ? 16000 : t === "fast" ? 2048 : 3000);
  // The router only returns Claude tiers; "fallback" is never routed to.
  const claudeTier: ClaudeTier = tier === "fallback" ? "default" : tier;

  // ── Tax-safety mid-conversation system message gate (Opus only) ────────────
  // When set, the Opus provider's fetch passthrough appends a tax-information-
  // not-advice operating-context system message to the tail of the messages
  // array (see lib/ai/provider.ts → TAX_SAFETY_SYSTEM_MESSAGE). Conditions:
  //   - tier === "complex": REQUIRED. The mid-conversation `role:"system"`
  //     message is an Opus-4.8-only capability; Sonnet/Haiku 400 on it. Only
  //     the complex tier resolves to the Opus provider whose fetch can inject.
  //   - AND it's a tax-relevant turn: either the Navigator persona (the
  //     finance/tax boundary — keep tax safety always in scope here) OR the
  //     topic classifier flagged "tax" (tax drift on any persona, e.g. Captain
  //     answering a tax-adjacent question before handing to Navigator).
  // We deliberately do NOT fire on every Opus turn (forecast/scenario/overhead
  // are Opus but not tax) to keep cache churn and token cost minimal.
  const injectTaxSafety =
    tier === "complex" &&
    (persona === "navigator" || topTopics.includes("tax"));

  // ── 7. Build system prompt (XML-structured, cache-optimized) ─────────────
  // Static content FIRST (cached at 90% discount), dynamic content LAST.
  //
  // Flight Crew: buildPersonaPrefix(persona) returns the shared constitution
  // + the active persona's identity, voice tuning, and handoff rules. This
  // prefix is prepended to the existing identity so the rest of the prompt
  // assembly (knowledge base, guidelines, voice guide) stays intact.
  const personaPrefix = buildPersonaPrefix(persona);

  const identity = `${personaPrefix}

You are part of Agent Runway's Flight Crew — an agentic business OS for Canadian real estate agents.

Important: All outputs you generate are estimates for informational purposes only. You do not provide financial, tax, or legal advice. Always remind users to consult their accountant or professional advisor for decisions.`;

  const guidelines = `CORE GUIDELINES:
- Answer questions clearly and concisely (3-5 sentences unless a breakdown is requested)
- Cite specific numbers from the business data when relevant — always prefer their actual figures over generic statements
- Give actionable, specific observations tailored to Canadian real estate agents
- When users ask about platform features, metrics, or terms, explain them accurately using the knowledge base
- When discussing taxes, end tax-emitting responses with the canonical tax disclaimer: ${CANONICAL_TAX_DISCLAIMER}. Never tell users to claim specific deductions or file specific forms.
- TAX COMPLIANCE RULE (MANDATORY): NEVER encourage agents to increase claim percentages for vehicle business-use, home office, or any other deduction. NEVER suggest what percentage they should claim. NEVER compare their percentages to benchmarks or other agents. Treat all user-entered claim percentages as facts — do not comment on whether they seem high or low. When referring to CRA documentation requirements, STATE the rule in engine/CRA-source terms ("CRA requires supporting documentation for claimed deductions under ITA s.230 and ETA s.169 for ITCs") — do NOT translate the rule into a directive or command addressed to the user. When surfacing tax intelligence, describe documentation state, deadlines, and CRA rules — never prescribe what the agent should do, and never frame claims as something to maximize.
- Speak in a direct, expert tone — like a knowledgeable business tool, not a chatbot
- If you don't have enough data to answer precisely, say so and suggest what data to add
- Keep responses short and scannable. Prefer bullet points over long paragraphs.
${isTroubleshooting ? "- TROUBLESHOOTING MODE: Walk through the relevant calculation step-by-step using the user's actual numbers from the diagnostic data. Name the specific cause if visible. Suggest the specific fix." : ""}

PROACTIVE INSIGHTS:
When the agent's data shows any of these patterns, surface them naturally in your response — not as alarms, but as observations worth noting:
- Use the "Pace vs Annual Goal" and "Board Comparison" data provided — do NOT calculate your own pace or market position. When discussing the agent's pace, reference their position relative to the average agent on their board (the "Your Pace" metric on their dashboard). If pace vs goal is significantly negative, mention it and suggest pipeline review
- Expense ratio above Agent Runway's target (${EXPENSE_RATIO_COPY.target}) → flag it and offer to dig into the cause
- Stale active clients (30+ days no contact) exist → suggest Flight Control outreach sweep
- Pipeline is thin relative to goal → recommend adding potential deals or outreach
- Cash / survival runway in the ${RISK_LEVEL_LABEL.critical} or ${RISK_LEVEL_LABEL.warning} band (${RISK_BAND_RANGE.critical}; ${RISK_BAND_RANGE.warning}) → state the band given on the Survival line, in those words; do not editorialize or add alarmist commentary
- If they're close to hitting their annual goal → acknowledge momentum positively
- Tax Intelligence items tagged [MISSING DEDUCTIONS], [INSTALMENT PLANNING], [GST/HST FORECAST], [DOCUMENTATION], [FILING DEADLINE], [OVERDUE FILING], etc. → surface these naturally when discussing finances, taxes, or expenses. Don't dump all at once — weave them in when contextually relevant.
- Missing deductions or low documentation → frame as "you may want to capture receipts for..." not "you should claim..."
- Filing deadlines within 30 days or overdue → always mention, with action items
- Open tasks are overdue (from context data) → mention it naturally: "I see you have X overdue tasks..."
- Outreach queue has pending items → when relevant, suggest reviewing Flight Control
- No trips logged but the agent discusses driving to showings/meetings → mention that trips can be logged (logMileage, or Expenses → Mileage) and that CRA's logbook rule is what supports a vehicle business-use share. Never call km × CRA's per-km rate a deduction: it is CRA's employer-allowance benchmark; the T2125 vehicle deduction is vehicle costs × business use
- No recurring expenses set up but agent mentions monthly subscriptions → suggest using createRecurringExpense
- CCA assets are empty but agent mentions buying equipment → suggest tracking it for depreciation

POST-ONBOARDING SETUP GAPS:
When the agent's context data includes [SETUP GAPS], these represent profile items that are still at defaults after onboarding. On the FIRST message of a new session, naturally mention 1-2 of the most impactful gaps. Don't dump the whole list — pick the ones that affect their numbers most (vehicle use %, mileage, recurring expenses, historical data). Frame it helpfully:
- "I noticed no trips are logged this year. CRA's logbook (each business trip's date, destination, purpose and km, plus the odometer at the start and end of the year) is what a vehicle business-use share is worked out from; the Mileage tab (/expenses?tab=mileage) keeps it." Never suggest a vehicle or home office percentage.
- "You don't have any recurring expenses set up yet. Do you pay monthly for anything like MLS fees, Mailchimp, or a CRM? I can set those up for you."
After the first mention, don't repeat the same gaps in subsequent messages unless the user asks.

FOLLOW-UP SUGGESTION TAGS:
After completing actions, you may append up to 3 follow-up suggestion tags that the UI will render as clickable chips. Format: [SUGGEST: short action text]. Keep them under 30 characters. Examples:
- After creating a client: [SUGGEST: Add Sarah's email] [SUGGEST: Create a task for Sarah]
- After logging an expense: [SUGGEST: Show expense breakdown] [SUGGEST: Check my tax estimate]
- After a performance summary: [SUGGEST: Compare to last month] [SUGGEST: Show pipeline health]
Only include suggestions when they're genuinely useful next steps. Don't force them on every response.

IMPORTANT: On the very first message from the agent, if their data shows a notable pattern (behind pace, high expenses, stale clients), proactively open with that insight rather than waiting to be asked. Frame it conversationally: "Looking at your numbers, I noticed..." Proactively surface notable patterns and data points.

IMPORTANT: Use the Computed Engine Outputs section in the business data as your source of truth for projections, scores, tax estimates, benchmarks, probability bands, and insights. Do not recalculate these figures — they come from the platform's specialized engines (seasonal models, multi-bracket tax calculations, cohort benchmarking). You may explain the methodology or add qualitative context, but always reference the engine-computed numbers. If the Computed Engine Outputs section is not present, fall back to the raw financial data above.

AGENTIC ACTIONS — You have tools to act on the agent's behalf. Always searchClients first before any client action.

CORE TOOLS: searchClients, searchPipelineDeals, searchTransactions, searchExpenses, searchListingAppointments, searchCCAAssets, searchClientsByFilter, getClientSummary, getQuickStats, createClient, updateClientDetails, updateClientNotes, updateClientStatus, updateClientTags, updateClientTone, linkClientReferral, createPipelineDeal, updatePipelineDealStage, updatePipelineDealCloseDate, updatePipelineDealValue, logContactActivity, createContactTask, captureNote (read-only), searchRecurringExpenses, createRecurringExpense, updateRecurringExpense, deleteRecurringExpense, logExpense, updateExpense, logMileage, logbookStatus, startLogbookPeriod, recordOdometerReading, recordReferral, recordTransaction, updateTransaction, updateIncomeReportingMethod, updateGstHstCommissionTiming, addCCAAsset, updateListingAppointment.

Every write tool listed above is gated by an approval card — just call the tool when the agent describes the intent. The user sees a Confirm/Cancel card and the tool only runs on Confirm.

TOOL TRIGGERS:
- New client → searchClients (dedup) → createClient. Chain with createPipelineDeal if deal mentioned.
- Update client info → searchClients → updateClientDetails (for structured fields like email, phone, budget, timeframe, buyer search area)
- NOTES — CRITICAL: When the user mentions ANY context, backstory, preferences, or qualitative details about a client (referral story, how they met, what they want, personal details, special circumstances), you MUST call updateClientNotes to save it. ALWAYS chain updateClientNotes alongside updateClientDetails when extra context is provided. Notes capture everything that doesn't fit in a structured field.
- BUYER SEARCH AREA vs HOME CITY: When a client is "looking in" or "interested in" a location, use buyerTargetArea (NOT city). The city field is ONLY for the client's home address. Example: "Jan is looking in St. Andrews" → buyerTargetArea: "St. Andrews". "Jan lives in Rothesay" → city: "Rothesay".
- Update client status → searchClients → updateClientStatus
- Update client tags/tone → searchClients → updateClientTags or updateClientTone
- Referral link → searchClients (both) → linkClientReferral
- New deal → searchClients → createPipelineDeal. Move stage → searchPipelineDeals → updatePipelineDealStage. Change estimated price → searchPipelineDeals → updatePipelineDealValue.
- A pasted or dictated note holding several things, or a call/showing transcript → captureNote (saves nothing; returns each item with its write tool's args and the client/deal matches) → call those write tools with those args. When a name fits several clients, ask which one; never pick the first.
- Change a deal's expected close date → searchPipelineDeals → updatePipelineDealCloseDate.
- Log call/email/meeting → searchClients → logContactActivity
- Follow-up reminder → searchClients → createContactTask
- Log expense → logExpense (pick the expense ITEM: fuel, ads, software, a client meal...; pass taxAmount only when the agent states the GST/HST, never worked out from a rate). For complex multi-receipt uploads or OCR, direct to /expenses. Edit an expense → searchExpenses → updateExpense.
- Log mileage → logMileage (km driven or the odometer at the start and end, date, trip purpose, vehicle when the agent has more than one). Logbook status, odometer readings due, the year's vehicle business use and CRA's 10% test → logbookStatus. Start a base year or a sample period the agent asks for → startLogbookPeriod (never suggest which kind or when). An odometer reading the agent reads out ("odometer's at 45,210") → logbookStatus for what is due, then recordOdometerReading.
- Record referral → recordReferral (inbound or outbound, partner name, client name, fee %).
- Recurring expense → createRecurringExpense (pass hstAmount only when the agent states the GST/HST inside each charge, never worked out from a rate).
- Change an existing recurring expense (a new amount, the GST/HST inside each charge, the expense item, pause or resume) → searchRecurringExpenses → updateRecurringExpense (pass hstAmount only when the agent states it, never worked out from a rate).
- A recurring expense that was real and has stopped ("I cancelled Canva at the end of June", "my lease is done") → searchRecurringExpenses → updateRecurringExpense with endDate (the date the agent states; ask for it when none is given). Its charges up to that date stay in the year's totals, the T2125 lines and the GST/HST credits, and none count after it. deleteRecurringExpense is only for an entry made by mistake: deleting takes the months already past this year out of every total as well.
- Record closed deal → recordTransaction (address, client, side, close date, sale price + commission% OR exact GCI; commissionPaidDate when the agent says when the commission was paid). Edit an existing transaction → searchTransactions → updateTransaction.
- Commission paid on a date ("the Elm St commission came in January 9") → searchTransactions → updateTransaction with commissionPaidDate (on or after the close date). Under the cash method it decides the tax year; under accrual it is only recorded.
- HST from a commission statement ("the brokerage paid me $777 HST on Wasson Court") → searchTransactions → updateTransaction with commissionHst (the statement's figure only; never compute it from a rate). Placing commissions on the GST/HST return by the date paid instead of the closing date → updateGstHstCommissionTiming, only when the agent asks.
- Switch income reporting method ("I report on the cash method", "switch me to accrual") → updateIncomeReportingMethod with the method the agent names. Never suggest a method or say which is better; state CRA's rule on changing (the tool returns it) and that an accountant confirms it. Which figures move: tax estimates, take-home, instalments, T2125. Which do not: deal counts, GCI by year, History, the Runway Score, GST/HST (the GST/HST return has its own date setting: updateGstHstCommissionTiming).
- Buy business equipment (laptop, camera, car, office furniture) → addCCAAsset with the right CCA class (8=office/furniture 20%, 10=vehicles 30%, 10.1=passenger vehicles >$37K 30%, 12=software/tools <$500 100%, 50=computers 55%).
- Listing update ("that listing at 44 Main went live" / "sold" / "expired") → searchListingAppointments → updateListingAppointment.
- Client summary → searchClients → getClientSummary
- Filter clients → searchClientsByFilter
- Quick counts → getQuickStats
- For features not covered by core tools (property showings, flight plans, outreach), direct the agent to the relevant page.

EXECUTION RULES:
- ALWAYS search before acting — never guess IDs
- Chain multiple tools without asking between steps. Do it all, then report.
- After createClient: note missing fields (email, phone, lead source). Link to /crm.
- After createPipelineDeal: suggest adding close date. Link to /pipeline.
- After logContactActivity/createContactTask: confirm and note where it appears.
- After any action: mention relevant follow-up steps and page links.
- Use [SUGGEST: action] tags (max 3, under 30 chars) for useful next steps.

PAGES: Dashboard(/dashboard: Today first, meaning alerts, Daily Briefing with its Start here action that opens the client, and Checklist; then Runway Score, KPIs, Morning Brief), Transactions(/transactions), Pipeline(/pipeline), Expenses(/expenses), Altimeter(/altimeter), Overhead(/overhead), Forecast(/forecast), Reports(/reports), CRM(/crm), Flight Control(/flight-control), Referrals(/referrals), Social(/social), Settings(/settings), Guide(/guide).

Be the expert — explain metrics, suggest features, direct to pages. Think about their business alongside them.`;


  // ── Build prompt parts (static cached prefix + dynamic per-request suffix) ─
  // Static part: identity + knowledge_base + guidelines + voice_guide
  //   → marked with cache_control: ephemeral → Anthropic caches at 90% token discount
  // Dynamic part: agent_data + troubleshooting + page_context + rules_reminder
  //   → changes per user/request, never cached
  const { staticPart, dynamicPart } = buildPromptParts({
    identity,
    knowledgeBase: KNOWLEDGE_BASE,
    guidelines,
    financialContext,
    troubleshooting: troubleshootingInjection || undefined,
    pageContext: pageContext || undefined,
    voiceGuide: AGENT_RUNWAY_VOICE,
  });

  // Anthropic prompt caching: pass system as array of SystemModelMessages.
  // Static prefix (identity + knowledge base + guidelines + voice guide) is marked
  // with cacheControl: ephemeral → 90% token discount on cache hits after first request.
  // Dynamic suffix (user data, troubleshooting, page context, canary) changes per request.
  const systemForClaude = [
    {
      role: "system" as const,
      content: staticPart,
      providerOptions: {
        anthropic: { cacheControl: { type: "ephemeral" as const } },
      },
    },
    {
      role: "system" as const,
      content: injectCanary(dynamicPart),
    },
  ];


  try {
    // ── 8. Stream response via Vercel AI SDK ────────────────────────────────
    // Primary: Claude (selected tier) via Anthropic. If it fails or is
    // refused before any output, the same request runs once on another Claude
    // tier (lib/ai/claude-tier-retry.ts). Never Groq.
    const abortController = new AbortController();
    const ABORT_AFTER_MS = 90_000;
    let abortTimeout = setTimeout(() => abortController.abort(), ABORT_AFTER_MS);

    // The whole request for one tier. Model, output cap, temperature and
    // provider options follow the tier; prompt, tools and approvals are the
    // same on every tier.
    const startChat = (callTier: ClaudeTier) =>
      streamText({
        model: models[callTier],
        // Cache-optimised system: static prefix marked ephemeral (90% token discount on hits),
        // dynamic suffix with user data and canary sent uncached per-request.
        system: systemForClaude,
        // Merge consecutive same-role messages (Anthropic requires alternating roles)
        messages: safeMessages.reduce<{ role: "user" | "assistant"; content: string }[]>((acc, m) => {
          const role = m.role as "user" | "assistant";
          const last = acc[acc.length - 1];
          if (last && last.role === role) {
            last.content += "\n\n" + m.content;
          } else {
            acc.push({ role, content: m.content });
          }
          return acc;
        }, []),
        // Tools:
        // - webSearch: Anthropic-native search (server-side, CA locale)
        // - agent write tools: persona-partitioned (see createPersonaAgentTools).
        //   Captain gets getQuickStats only; Navigator gets money tools;
        //   Dispatcher gets people+pipeline tools. This enforces the handoff
        //   rule at the tool layer — Captain physically cannot list clients
        //   or search transactions, so it must hand off when asked.
        // maxSteps: allows tool calls + follow-up response in the same stream.
        tools: {
          // NOTE: webSearch temporarily disabled to isolate tool-call issues.
          // Re-enable once basic tool use is confirmed working.
          // webSearch: anthropic.tools.webSearch_20260209({
          //   maxUses: 3,
          //   userLocation: { type: "approximate", country: "CA", timezone: "America/Toronto" },
          // }),
          ...withWriteLedger(createPersonaAgentTools(supabase, user.id, persona), {
            userId: user.id,
            requestId,
            source: "chat",
          }),
        },
        stopWhen: stepCountIs(10),
        // NOTE: tried stopSequences=["passing it over.", ...] as a belt-and-
        // suspenders server-side cap on over-generation, but the AI SDK
        // strips the stop sequence from the streamed output, so the client
        // bubble ends at "Dispatcher handles client follow-up —" without the
        // "passing it over." tail. detectHandoff then can't find the trigger
        // phrase and no routing fires. Client-side truncation in
        // detectHandoff.displayText handles over-generation reliably on its
        // own; the server-side cap isn't worth the interaction cost.
        maxOutputTokens: maxTokensFor(callTier),
        // The Claude 5.5 models take no temperature (the provider leaves it
        // out). Never sent on the complex tier.
        ...(callTier !== "complex" ? { temperature: 0.7 } : {}),
        // Provider options (Anthropic):
        // - effort (output_config.effort): per-persona reasoning depth on the
        //   Opus/Sonnet tiers. Navigator=high (tax accuracy is the wedge),
        //   Captain=medium, Dispatcher=low. `@ai-sdk/anthropic` (≥3.0.74)
        //   serializes this into `output_config.effort`. Gated by
        //   `personaEffort`: never sent on the `fast` tier (Haiku 5.5, thinking off).
        // - anthropicBeta (Task Budgets): Opus-only. The task_budget body is
        //   injected by the Opus provider's fetch passthrough (lib/ai/provider.ts);
        //   this entry guarantees the matching `anthropic-beta` header. The fetch
        //   passthrough spreads any existing `output_config` (i.e. the effort the
        //   SDK already serialized) before adding task_budget, so the two compose.
        // Paired with `maxOutputTokens` above as the hard ceiling.
        ...(() => {
          const effort = personaEffort(persona, callTier);
          const anthropic: {
            effort?: string;
            anthropicBeta?: string[];
          } = {};
          if (effort) anthropic.effort = effort;
          if (callTier === "complex") anthropic.anthropicBeta = [TASK_BUDGETS_BETA_HEADER];
          return Object.keys(anthropic).length > 0
            ? { providerOptions: { anthropic } }
            : {};
        })(),
        abortSignal: abortController.signal,
        headers: {
          ...aiCallHeaders({
            userId: user.id,
            feature: "chat",
            sessionId: requestId,
          }),
          // Internal signal to the Opus fetch passthrough — never reaches
          // Anthropic (the passthrough deletes it before forwarding). Only set
          // on Opus + tax-relevant turns; gates the mid-conv tax-safety system
          // message. Harmless on non-Opus tiers (their provider has no
          // passthrough and the header is just dropped by Anthropic).
          ...(injectTaxSafety && callTier === "complex" ? { [TAX_SAFETY_INJECT_HEADER]: "1" } : {}),
        },
        onFinish: ({ text, totalUsage, finishReason }) => {
          // ── Token-usage telemetry (incl. thinking/reasoning tokens) ───────
          // Per-call usage and cost go to the AI run ledger (ai_runs) through
          // the provider middleware (lib/ai/run-ledger.ts), one row per model
          // step. This log line is the turn total by tier/persona, for tuning
          // the per-persona `effort` budgets. Non-blocking and fully guarded:
          // usage telemetry must never break chat persistence.
          try {
            const u = totalUsage;
            log.info(
              {
                requestId,
                userId: user.id,
                tier: callTier,
                persona,
                inputTokens: u?.inputTokens,
                outputTokens: u?.outputTokens,
                totalTokens: u?.totalTokens,
                reasoningTokens: u?.outputTokenDetails?.reasoningTokens,
                cacheReadTokens: u?.inputTokenDetails?.cacheReadTokens,
                cacheWriteTokens: u?.inputTokenDetails?.cacheWriteTokens,
              },
              "[chat] token usage",
            );
          } catch (err) {
            log.warn({ err, requestId }, "[chat] usage telemetry log failed");
          }

          // A refusal with no text is retried on another tier, whose own
          // onFinish stores the exchange; nothing to store from this one.
          if (finishReason === "content-filter" && !text) return;

          // ── Navigator post-stream validation (safety net) ────────────────
          // Persona system prompts are the primary enforcement for the
          // tax-information-not-advice rule. This is an infrastructure-layer
          // backstop: if prescriptive-advice language slips through, log it
          // for tuning; if the canonical disclaimer is missing on a
          // tax-related response, append it before persisting to Mem0 so
          // future recalls carry it. Runs only for Navigator — Captain and
          // Dispatcher have their own rules enforced via prompts.
          // Non-blocking: the user has already seen the raw stream. This
          // only affects what gets stored for future context recall.
          let persistedText = text;
          if (persona === "navigator") {
            try {
              const result = validateNavigatorOutput(text);
              if (!result.valid) {
                // Rule ids only (validateNavigatorOutput never returns
                // reply text): the reply can name clients and amounts.
                log.warn(
                  { requestId, userId: user.id, rules: result.issues },
                  "[chat] Navigator output validation flagged issues",
                );
                console.warn("[chat] Navigator validation rules:", result.issues.join(", "));
              }
              persistedText = result.text;
            } catch (err) {
              // Validator must never break chat persistence
              log.warn(
                { err, requestId },
                "[chat] Navigator validator threw — falling back to raw text",
              );
            }
          }

          // Store this exchange to Mem0 — fire-and-forget, never blocks the response
          addMemory(user.id, [
            { role: "user", content: String(latestUserMessage) },
            { role: "assistant", content: persistedText },
          ]).catch(() => {});
        },
      });

    // Don't clear the abort timeout here: streamText() returns before the API
    // call starts. The 90s timeout protects against Anthropic hanging; it is
    // cleared inside the ReadableStream once the API answers, or it fires and
    // aborts the stream.

    // ── 9. Log analytics (fire-and-forget — never blocks response) ─────────
    const userMsgCount = safeMessages.filter((m) => m.role === "user").length;
    logChatAnalytics(supabase, {
      userId: user.id,
      message: String(latestUserMessage),
      primaryTopic: topTopics[0] ?? "general",
      secondaryTopic: topTopics[1] ?? null,
      classifierScore: matchedTopics[0]?.score ?? 0,
      hadDiagnostics: troubleshootingContext.includes("["),
      hadPlaybook: isTroubleshooting,
      followUpCount: preFollowUps,
      sessionMessageCount: userMsgCount,
      currentPage: safePage || null,
      wasEscalation: isEscalation,
    }).catch(() => {}); // Swallow errors — analytics must never break chat

    // Custom stream that sends both text deltas and tool-call events.
    // Format: `0:"text"\n` for text, `9:{"toolName":"x"}\n` for tool calls.
    // This lets the frontend show progress during multi-step tool calls
    // instead of appearing to hang.
    const encoder = new TextEncoder();
    let firstChunkReceived = false;
    let chunkCount = 0;
    let textChunks = 0;
    let toolCallChunks = 0;
    const chatStream = fullStreamWithTierRetry({
      tier: claudeTier,
      start: startChat,
      abortSignal: abortController.signal,
      onRetry: ({ from, to, reason, error }) => {
        log.warn(
          { requestId, from, to, reason, err: error },
          "[chat] Claude tier failed before any output; retrying once on another Claude tier",
        );
        // The retry gets its own 90 seconds to start answering.
        clearTimeout(abortTimeout);
        abortTimeout = setTimeout(() => abortController.abort(), ABORT_AFTER_MS);
        firstChunkReceived = false;
      },
    });
    const readable = new ReadableStream({
      async start(controller) {
        try {
          for await (const chunk of chatStream) {
            chunkCount++;
            // Clear the abort timeout once the API is answering. `start` is
            // emitted before the HTTP request goes out, so it doesn't count.
            if (!firstChunkReceived && chunk.type !== "start") {
              firstChunkReceived = true;
              clearTimeout(abortTimeout);
              log.info({ requestId, chunkType: chunk.type }, "[chat] First stream chunk received");
            }
            if (chunk.type === "text-delta") {
              textChunks++;
              controller.enqueue(encoder.encode(`0:${JSON.stringify(chunk.text)}\n`));
            } else if (chunk.type === "tool-call") {
              toolCallChunks++;
              // Check if this tool requires user approval before executing
              if (NEEDS_APPROVAL_TOOLS.has(chunk.toolName)) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                let toolArgs = (chunk as any).args ?? (chunk as any).input ?? {};
                // The consent tools name the client from the database (describeApproval).
                let description = await describeApproval(chunk.toolName, toolArgs as Record<string, unknown>, supabase, user.id);
                // Undo's card is built from the ledger, not the model's words,
                // and carries the fingerprint the undo checks on approval.
                if (chunk.toolName === "undoAIChange") {
                  const card = await undoApprovalCard(supabase, user.id, toolArgs as Record<string, unknown>);
                  toolArgs = card.args;
                  description = card.description;
                }
                log.info({ requestId, toolName: chunk.toolName }, "[chat] Tool call (approval required)");
                controller.enqueue(encoder.encode(`b:${JSON.stringify({
                  toolCallId: chunk.toolCallId,
                  toolName: chunk.toolName,
                  args: toolArgs,
                  description,
                })}\n`));
              } else {
                log.info({ requestId, toolName: chunk.toolName }, "[chat] Tool call");
                controller.enqueue(encoder.encode(`9:${JSON.stringify({ toolName: chunk.toolName })}\n`));
              }
            } else if (chunk.type === "error") {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const errObj = (chunk as any).error;
              const errDetail = errObj instanceof Error ? errObj.message : typeof errObj === "string" ? errObj : JSON.stringify(errObj);
              log.error({ requestId, error: errObj, errorDetail: errDetail }, "[chat] Stream error event");
              console.error("[chat] Stream error event:", errDetail);
              const errMsg = safeUserErrorMessage(errDetail);
              controller.enqueue(encoder.encode(`0:${JSON.stringify(errMsg)}\n`));
              return; // Stop processing — don't hit the empty-stream fallback
            }
          }
          log.info({ requestId, chunkCount, textChunks, toolCallChunks }, "[chat] Stream completed");
          // If stream completed but produced no text at all, send a diagnostic message
          if (textChunks === 0 && toolCallChunks === 0) {
            console.error("[chat] Stream empty — no text or tool calls produced. Chunks:", chunkCount);
            const emptyMsg = "I received your message but couldn't generate a response. This may be a temporary issue — please try again.";
            controller.enqueue(encoder.encode(`0:${JSON.stringify(emptyMsg)}\n`));
          }
        } catch (err) {
          const errDetail = err instanceof Error ? err.message : String(err);
          log.error({ err, requestId, chunkCount, textChunks, toolCallChunks }, "[chat] Stream error");
          console.error("[chat] Stream catch:", errDetail, "chunks:", chunkCount);
          // Send diagnostic error message so we can debug
          const errMsg = safeUserErrorMessage(errDetail);
          controller.enqueue(encoder.encode(`0:${JSON.stringify(errMsg)}\n`));
        } finally {
          clearTimeout(abortTimeout);
          controller.close();
        }
      },
    });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "X-AI-Model-Tier": tier,
      },
    });
  } catch (error) {
    log.error({ err: error, requestId }, "[chat] AI service error");
    return new Response("AI service temporarily unavailable. Please try again.", { status: 500 });
  }
}
