/**
 * GET /api/cron/weekly-digest
 *
 * Vercel Cron — runs every Monday at 12:00 UTC (8 AM ET).
 * Sends a weekly business digest email to Professional-tier subscribers via Resend.
 *
 * Schedule: "0 12 * * 1" (see vercel.json)
 * Protected by CRON_SECRET Bearer token.
 */

import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeHeartbeat } from "@/lib/cron/heartbeat";
import { resend, FROM_ADDRESS } from "@/lib/resend";
import { weeklyDigestEmail, type WeeklyDigestData } from "@/lib/emails/weekly-digest";
import {
  computeGCI,
  computeWeightedGCI,
  activePipelineDeals,
  type Transaction,
  type PipelineDeal,
  type UserSettings,
} from "@/lib/types/database";
import { buildUnsubscribeUrl } from "@/lib/email-tokens";
import { seasonalFractionElapsed, paceVsGoalPercent, projectedYearEndGCI, computeListingWeightedGCI } from "@agent-runway/core/engines/projection-engine";
import { buildHealthReport } from "@agent-runway/core/engines/health-report";
import { compute as computeRunwayScore } from "@agent-runway/core/engines/runway-score-engine";
import { compare as benchmarkCompare } from "@agent-runway/core/engines/benchmark-engine";
import { survivalResult } from "@agent-runway/core/engines/survival-engine";
import { computeEffectiveCashForSurvival, computePipelineMonthlyIncome } from "@agent-runway/core/engines/effective-cash";
import { toPlanDeals } from "@agent-runway/core/engines/real-compensation-engine";
import { loadCapYearCarryOver } from "@/lib/cap-year-carry-over";
import { projectedYearEndTransactions } from "@agent-runway/core/engines/projection-engine";
import { aggregateReceiptTotals, expenseTaxContext } from "@agent-runway/core/engines/expense-totals-engine";
import { ytdExpenseTotals } from "@agent-runway/core/engines/t2125-expenses-engine";
import { atlanticNoon } from "@agent-runway/core/lib/local-date";
import { loadVehicleLogbook } from "@/lib/vehicle-logbook/load";
import type { RecurringExpense } from "@/lib/types/database";
import { generateText } from "ai";
import { models, aiCallHeaders } from "@/lib/ai/provider";

export const maxDuration = 300; // 5 minutes max

// ── Auth ─────────────────────────────────────────────────────────────────────

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = req.headers.get("authorization");
  return auth === `Bearer ${secret}`;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function weekLabel(): string {
  const now = new Date();
  const end = new Date(now);
  end.setDate(end.getDate() - 1); // Yesterday (Sunday)
  const start = new Date(end);
  start.setDate(start.getDate() - 6); // Last Monday

  const fmt = (d: Date) =>
    d.toLocaleDateString("en-CA", { month: "short", day: "numeric" });
  return `${fmt(start)} – ${fmt(end)}, ${end.getFullYear()}`;
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = createAdminClient();

  if (!resend) {
    await writeHeartbeat("cron:weekly-digest", "error", "Resend not configured", admin);
    return NextResponse.json(
      { error: "Resend not configured" },
      { status: 503 }
    );
  }

  const now = new Date();
  // Atlantic calendar for this year / this month (local-date.ts). The cron
  // fires Monday 12:00 UTC, when UTC and Atlantic share a day, but a manual
  // run after 8 pm Atlantic would otherwise total the wrong year or month.
  const today = atlanticNoon(now);
  const year = today.getFullYear();
  const sevenDaysAgo = new Date(now);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  const sevenDaysAgoISO = sevenDaysAgo.toISOString().slice(0, 10);
  const monthStart = `${year}-${String(today.getMonth() + 1).padStart(2, "0")}-01`;

  // Find all professional-tier users (active or trialing).
  // Select * so we have every field computeEffectiveCashForSurvival needs
  // (split_preset, tx fee config, HST flags, is_incorporated, compensation_method, etc.)
  // — required for Survival/Runway Score parity with dashboard + chat.
  const userSelectCols = "*";

  const { data: tierUsers, error: usersErr } = await admin
    .from("user_settings")
    .select(userSelectCols)
    .in("subscription_tier", ["professional", "team"])
    .in("subscription_status", ["active", "trialing"]);

  if (usersErr) {
    await writeHeartbeat("cron:weekly-digest", "error", `user list: ${usersErr.message}`, admin);
    return NextResponse.json({
      sent: 0,
      error: usersErr.message,
    });
  }

  // Also include members of beta orgs (is_beta = true) or orgs with active subscriptions
  const { data: betaOrgMembers } = await admin
    .from("organization_members")
    .select("user_id, organizations!inner(is_beta, subscription_status)")
    .eq("status", "active");

  const betaUserIds = new Set(
    (betaOrgMembers ?? [])
      .filter((m: Record<string, unknown>) => {
        const org = m.organizations as Record<string, unknown> | null;
        return (
          org?.is_beta === true ||
          org?.subscription_status === "active" ||
          org?.subscription_status === "trialing"
        );
      })
      .map((m: Record<string, unknown>) => m.user_id as string),
  );

  // Fetch settings for beta org members not already in tierUsers
  const tierUserIds = new Set((tierUsers ?? []).map((u) => u.user_id));
  const missingBetaIds = [...betaUserIds].filter((id) => !tierUserIds.has(id));

  let betaUsers: typeof tierUsers = [];
  if (missingBetaIds.length > 0) {
    const { data: extraUsers } = await admin
      .from("user_settings")
      .select(userSelectCols)
      .in("user_id", missingBetaIds);
    betaUsers = extraUsers ?? [];
  }

  const proUsers = [...(tierUsers ?? []), ...betaUsers];

  if (!proUsers.length) {
    await writeHeartbeat("cron:weekly-digest", "ok", "no subscribers", admin);
    return NextResponse.json({
      sent: 0,
      error: "No professional subscribers found",
    });
  }

  let sent = 0;
  let errors = 0;

  for (const user of proUsers) {
    try {
      // Get user email from auth
      const { data: authUser } = await admin.auth.admin.getUserById(user.user_id);
      const email = authUser?.user?.email;
      if (!email) continue;

      // Check if user has explicitly opted IN to the weekly digest.
      // CASL compliance: never send unless user has given express consent.
      const { data: prefs } = await admin
        .from("notification_preferences")
        .select("weekly_digest_enabled")
        .eq("user_id", user.user_id)
        .maybeSingle();

      // Only send if user has explicitly opted in (row exists AND enabled)
      if (!prefs || prefs.weekly_digest_enabled !== true) continue;

      // Fetch closed transactions for this year (the dashboard's rows)
      const { data: txRows } = await admin
        .from("transactions")
        .select("id, date, sale_price, commission_pct, team_split_pct, gci_override, status, commission_hst")
        .eq("user_id", user.user_id)
        .eq("status", "closed")
        .gte("date", `${year}-01-01`)
        .order("date", { ascending: false })
        .limit(10000);

      const transactions = (txRows ?? []) as Transaction[];
      // A REAL agent's closed deals before January 1 in the anniversary year
      // that contains it: the plan waterfall's cap carries across January 1
      // (the dashboard's carry-over). No query otherwise.
      const carryOverTx = await loadCapYearCarryOver(admin, user.user_id, user as UserSettings, year);

      // Deals closed in last 7 days
      const recentDeals = transactions.filter(
        (tx) => tx.date >= sevenDaysAgoISO
      );

      // YTD GCI (using the same computeGCI helper the dashboard uses)
      const ytdGCI = transactions.reduce(
        (sum, tx) => sum + computeGCI(tx),
        0
      );

      // Pipeline deals
      const { data: pipelineRows } = await admin
        .from("pipeline_deals")
        .select("estimated_price, estimated_commission_pct, probability_override, stage")
        .eq("user_id", user.user_id)
        .limit(1000);

      const pipeline = activePipelineDeals((pipelineRows ?? []) as PipelineDeal[]);
      const pipelineWeightedGCI = pipeline.reduce(
        (sum, d) => sum + computeWeightedGCI(d),
        0
      );

      // Active listing appointments — same scheduled/active set the dashboard
      // reads. Listing-weighted GCI is added to the projection input so the
      // email digest's projected GCI matches the dashboard for listing-heavy
      // agents. See memory/findings/dashboard_metric_divergence_fix_2026-06-26.md.
      const { data: listingRows } = await admin
        .from("listing_appointments")
        .select("estimated_list_price, estimated_commission_pct, status")
        .eq("user_id", user.user_id)
        .in("status", ["scheduled", "active"])
        .limit(1000);
      const listingWeightedGCI = computeListingWeightedGCI(
        (listingRows ?? []) as { estimated_list_price: number | null; estimated_commission_pct: number | null; status: string }[],
      );

      // Outreach ready count
      const { count: outreachReady } = await admin
        .from("outreach_queue")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.user_id)
        .in("status", ["ready", "draft"]);

      // Upcoming tasks due in next 7 days
      const nextWeek = new Date(now);
      nextWeek.setDate(nextWeek.getDate() + 7);
      const { count: upcomingTaskCount } = await admin
        .from("contact_tasks")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.user_id)
        .is("completed_at", null)
        .lte("due_date", nextWeek.toISOString().slice(0, 10));

      // Monthly expenses (receipt_expenses for current month). Expense totals
      // are net of the GST/HST a registrant claims back as ITCs
      // (expense-totals-engine), same as the dashboard.
      // The vehicle share: the logbook's when it covers the year, else declared.
      const taxCtx = expenseTaxContext(user, await loadVehicleLogbook(admin, user.user_id, today.getFullYear()));
      const { data: monthlyReceipts } = await admin
        .from("receipt_expenses")
        .select("category_key, total_amount, tax_amount")
        .eq("user_id", user.user_id)
        .gte("expense_date", monthStart);

      const monthlyExpenses = aggregateReceiptTotals(monthlyReceipts, taxCtx).total;

      // ── Seasonal weights (agent-specific > national > flat) ──────────
      // Fetch annual history for agent-specific quarter_gci weights
      const { data: historyRows } = await admin
        .from("history_items")
        .select("year, quarter_gci")
        .eq("user_id", user.user_id)
        .order("year", { ascending: false })
        .limit(100);

      const historyItems = historyRows ?? [];

      // Compute agent-specific seasonal weights (same logic as dashboard)
      const agentSeasonalWeights = (() => {
        const withData = historyItems.filter((h: { quarter_gci: number[] }) =>
          (h.quarter_gci as number[]).some((v) => (v ?? 0) > 0),
        );
        if (withData.length < 2) return null;
        const avgQ = [0, 1, 2, 3].map((q) =>
          withData.reduce((sum: number, h: { quarter_gci: number[] }) =>
            sum + ((h.quarter_gci as number[])[q] ?? 0), 0,
          ) / withData.length,
        );
        const total = avgQ.reduce((a, b) => a + b, 0);
        return total > 0 ? avgQ.map((v) => v / total) : null;
      })();

      const seasonalWeights: number[] =
        agentSeasonalWeights ??
        (user.use_national_seasonality
          ? ((user.national_quarter_pcts as number[] | null) ?? [0.25, 0.25, 0.25, 0.25])
          : [0.25, 0.25, 0.25, 0.25]);

      // ── Canonical pace, score, and grade ─────────────────────────────
      const goalGCI = user.goal_gci ?? 0;
      const fraction = seasonalFractionElapsed(seasonalWeights);
      const paceVsGoalPct =
        goalGCI > 0 && fraction > 0
          ? Math.round(paceVsGoalPercent(goalGCI, ytdGCI, fraction) + 100)
          : 0;

      // Year-to-date expenses and the monthly figure for the health report:
      // the dashboard's rows through the dashboard's one engine call
      // (ytdExpenseTotals, t2125-expenses-engine), so the digest's Runway
      // Score, survival months, tax projection and expense ratio agree with
      // it. Receipts, the per-item monthly figures (with their item keys) and
      // the Recurring Expenses list; nothing here combines them.
      const { data: expenseItemRows } = await admin
        .from("expense_items")
        .select("key, monthly_recurring")
        .eq("user_id", user.user_id)
        .limit(10000);
      const receiptYTDQuery = await admin
        .from("receipt_expenses")
        .select("category_key, total_amount, tax_amount")
        .eq("user_id", user.user_id)
        .gte("expense_date", `${year}-01-01`)
        .limit(10000);
      const { data: recurringExpRows } = await admin
        .from("recurring_expenses")
        .select("*")
        .eq("user_id", user.user_id)
        .eq("is_active", true)
        .limit(10000);
      // `expensesRemaining`: still to come this year. With expensesYTD, the
      // dashboard's annualExpenses.
      const { expensesYTD, monthlyRecurring, expensesRemaining } = ytdExpenseTotals({
        receipts: receiptYTDQuery.data,
        recurring: (recurringExpRows ?? []) as RecurringExpense[],
        expenseItems: expenseItemRows,
        ctx: taxCtx,
        now: today,
      });

      // Health report (canonical 3 sub-scores: pace, pipeline, expenses)
      const healthReport = buildHealthReport(
        ytdGCI, goalGCI, fraction, pipelineWeightedGCI, expensesYTD,
      );

      // Benchmark percentile
      // Projection input is pipeline + listing weighted GCI (matches dashboard).
      // Survival's pipelineMonthlyEst below stays pipeline-only, also matching.
      const projectedGCI = projectedYearEndGCI(ytdGCI, pipelineWeightedGCI + listingWeightedGCI, fraction, goalGCI);
      const benchmark = benchmarkCompare(projectedGCI, user.experience_years ?? null);

      // Survival months — cash input MUST be cashPosition.effectiveCash (not
      // raw cash_reserve) to match dashboard + chat. The weekly digest emails
      // the Runway Score to every professional subscriber, so a wrong number
      // here is the loudest possible version of the 2026-04-17 incident.
      // See memory/feedback_data_consistency_protocol.md.
      // Pipeline monthly income via canonical helper (D-1, Audit 1 2026-04-22).
      const pipelineMonthlyEst = computePipelineMonthlyIncome(pipelineWeightedGCI, fraction);
      const projectedDealCount = projectedYearEndTransactions(
        transactions.length, pipeline.length, fraction,
      );
      const { cashPosition: digestCashPosition } = computeEffectiveCashForSurvival({
        settings: user as UserSettings,
        ytdGCI,
        // The dashboard's planDeals: the cap year's carry-over + the deals ytdGCI sums.
        transactions: toPlanDeals(carryOverTx, transactions),
        expensesYTD,
        expensesRemaining,
        projectedGCI,
        projectedDealCount,
        fraction,
        now: today,
      });
      const survival = survivalResult(
        user.monthly_brokerage_fee ?? 0,
        monthlyRecurring,
        digestCashPosition.effectiveCash,
        pipelineMonthlyEst,
      );

      // Canonical 5-component Runway Score (35% pace + 30% pipeline + 15% expenses + 5% benchmark + 15% survival)
      const runwayResult = computeRunwayScore(
        healthReport,
        benchmark.percentile,
        survival.months,
      );

      // ── AI Insight — 2-sentence data-backed observation for this agent ──
      let aiInsight: string | undefined;
      try {
        const firstName = user.display_name?.split(" ")[0] ?? "there";
        const paceStatus = paceVsGoalPct >= 100 ? "ahead of pace" : paceVsGoalPct >= 85 ? "on pace" : "behind pace";
        const { text } = await generateText({
          model: models.fast,
          headers: aiCallHeaders({ userId: user.user_id, feature: "weekly-digest" }),
          system: `You are a concise business coach for a Canadian real estate agent. Write exactly 2 sentences. Be specific with numbers. No fluff. No greetings. No sign-off. Use Canadian spelling.`,
          prompt: `Generate a 2-sentence personalized business insight for ${firstName} based on their weekly data:
- Runway Score: ${runwayResult.score}/100 — ${runwayResult.stateLabel}
- YTD GCI: $${Math.round(ytdGCI).toLocaleString()} of $${Math.round(goalGCI).toLocaleString()} goal (${paceStatus})
- Pipeline: ${pipeline.length} active deals worth $${Math.round(pipelineWeightedGCI).toLocaleString()} weighted
- Deals closed this week: ${recentDeals.length}
- Outreach items ready: ${outreachReady ?? 0}
- Tasks due this week: ${upcomingTaskCount ?? 0}

Focus on the most actionable observation — what should they prioritize or watch closely this week? Be direct.`,
        });
        aiInsight = text.trim();
      } catch {
        // Non-critical — digest sends without insight if generation fails
      }

      // Build digest data
      const digestData: WeeklyDigestData = {
        firstName: user.display_name?.split(" ")[0] ?? null,
        weekLabel: weekLabel(),
        ytdGCI,
        goalGCI,
        paceVsGoalPct,
        dealsClosedThisWeek: recentDeals.length,
        ytdDealsClosed: transactions.length,
        pipelineValue: pipelineWeightedGCI,
        pipelineCount: pipeline.length,
        outreachReady: outreachReady ?? 0,
        upcomingTaskCount: upcomingTaskCount ?? 0,
        monthlyExpenses,
        runwayGrade: runwayResult.grade,
        runwayStateLabel: runwayResult.stateLabel,
        runwayScore: runwayResult.score,
        aiInsight,
        dashboardUrl: "https://agentrunway.ca/dashboard",
        unsubscribeUrl: buildUnsubscribeUrl(user.user_id, "weekly-digest"),
      };

      const { subject, html, text, unsubscribeUrl } = weeklyDigestEmail(digestData);

      await resend.emails.send({
        from: FROM_ADDRESS,
        to: email,
        subject,
        html,
        text,
        headers: {
          ...(unsubscribeUrl
            ? {
                "List-Unsubscribe": `<${unsubscribeUrl}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              }
            : {}),
        },
      });

      sent++;
    } catch (e) {
      errors++;
      console.error(`[weekly-digest] Error for user ${user.user_id}:`, e);
    }
  }

  await writeHeartbeat("cron:weekly-digest", errors > 0 ? "error" : "ok", `${sent} sent, ${errors} errors`, admin);
  return NextResponse.json({
    sent,
    errors,
    totalProUsers: proUsers.length,
  });
}
