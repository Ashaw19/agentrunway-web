/**
 * Flight Crew Write Tools
 *
 * Gives the Flight Crew the ability to act on behalf of the user —
 * creating and updating records across the Agent Runway data model.
 *
 * Architecture:
 * - createAgentTools(supabase, userId) returns all tool definitions
 * - Each tool validates inputs, writes to Supabase, and returns a
 *   natural-language result string the AI surfaces in its response
 * - Write tools use needsApproval: true for human-in-the-loop gating —
 *   the AI surfaces a confirmation card and waits for user approval
 *   before executing. See NEEDS_APPROVAL_TOOLS set below.
 * - All tools gracefully return error strings (never throw) so a tool
 *   failure never crashes the stream
 *
 * Tool categories:
 *   Search (read-only)  — searchClients, searchClientsByFilter, searchPipelineDeals,
 *                         searchContactTasks, searchExpenses, searchOutreachQueue,
 *                         searchTransactions, searchActivities, searchMileageLogs,
 *                         searchReferrals, searchCCAAssets, searchFlightPlans,
 *                         logbookStatus,
 *                         searchListingAppointments, searchPropertyShowings,
 *                         searchRecurringExpenses, searchArchivedClients,
 *                         getClientSummary, getUpcomingAgenda,
 *                         getExpenseBreakdown, getPerformanceSummary,
 *                         comparePerformance, getQuickStats, getAIActivity
 *   Create              — createClient, createPipelineDeal, createContactTask,
 *                         createRecurringExpense, addPropertyShowing,
 *                         addListingAppointment, createFlightPlan
 *   Update              — updateReferral, updateCCAAsset, updateMileage,
 *                         updatePropertyShowing
 *   Capture             — captureNote (a pasted note → proposed writes in the
 *                         argument shapes of the write tools below; saves nothing)
 *   Autonomous          — updatePipelineDealProbability,
 *                         updatePipelineDealDetails, updateGCIGoal,
 *                         updateUserSettings, archiveClient, unarchiveClient,
 *                         linkClientRelationship, removePipelineDeal,
 *                         completeContactTask, updateContactTask,
 *                         skipOutreachItem, manageFlightPlan
 *                         (none currently exposed via createCoreAgentTools)
 *   Needs-approval      — createClient, updateClientDetails, updateClientNotes,
 *                         updateClientStatus, updateClientTags, updateClientTone, sortPeople,
 *                         linkClientReferral, createPipelineDeal,
 *                         updatePipelineDealStage, updatePipelineDealCloseDate,
 *                         logContactActivity,
 *                         createContactTask, createRecurringExpense,
 *                         updateRecurringExpense, deleteRecurringExpense,
 *                         logExpense, logMileage, startLogbookPeriod,
 *                         recordOdometerReading,
 *                         updateExpense, recordReferral, recordTransaction,
 *                         updateTransaction, updateIncomeReportingMethod,
 *                         updateGstHstCommissionTiming,
 *                         updatePipelineDealValue,
 *                         addCCAAsset, updateListingAppointment,
 *                         deleteExpense, deleteMileage, deleteTransaction,
 *                         deleteCCAAsset, deleteReferral,
 *                         deleteListingAppointment, deletePropertyShowing,
 *                         deleteContactActivity, deleteContactTask,
 *                         recordConsent, withdrawConsent, undoAIChange,
 *                         confirmImportLines, matchReceiptToLine,
 *                         skipSuggestedClient, snoozeSuggestedClient,
 *                         stopSuggestingClient
 *   CASL consent (read) — listConsentLapsing
 *   Next up             — getNextUp (read: today's handful, the phone
 *                         dashboard's payload); skipSuggestedClient,
 *                         snoozeSuggestedClient, stopSuggestingClient
 *                         (approval: Skip, Later and Stop on a suggestion)
 *   Statement imports   — listImportReviewLines, draftLineCategories,
 *                         explainImportLine (read); matchReceiptToLine,
 *                         confirmImportLines (approval). In
 *                         lib/ai/statement-import-tools.ts.
 *
 * The record writes (logContactActivity, createContactTask, the two deal
 * updates, logMileage, logExpense, createClient, recordTransaction) save
 * through core record-writers, the same writers the iPhone and web voice
 * capture and the MCP server use. The tools add their own replies.
 *
 * AI activity: every persona has getAIActivity and undoAIChange, because
 * "what did you change?" and "undo that" can follow any persona's write.
 * The writes these tools make are recorded in ai_run_writes by the route
 * (withWriteLedger + ledgerFetch, lib/ai/write-ledger.ts), not here.
 */

import { labelPeople } from "@/lib/crm/people-groups";
import { ACQUAINTANCE, matchNames } from "@agent-runway/core/lib/people-groups";
import { normalizeExpectedClose, quarterLabel } from "@agent-runway/core/lib/close-quarter";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { OutreachOpportunityType, NewsletterTemplateType } from "@agent-runway/core/types/database";
import { validateCommissionHst, validateCommissionPaidDate } from "@agent-runway/core/validation/input-guards";
import {
  GST_HST_COMMISSION_TIMING_RULE,
  GST_HST_COMMISSION_TIMING_SETTING,
  INCOME_REPORTING_METHOD_RULES,
  INCOME_REPORTING_METHOD_SETTING,
  gstHstCommissionTimingHint,
  incomeReportingMethodHint,
} from "@agent-runway/core/tax-copy";
import { gstHstCommissionTiming } from "@agent-runway/core/engines/commission-hst-engine";
import { ACTIVE_PIPELINE_STAGES, computeGCI } from "@agent-runway/core/types/database";
import {
  aggregateReceiptTotals,
  expenseTaxContext,
  type ExpenseTaxContext,
} from "@agent-runway/core/engines/expense-totals-engine";
import { incomeGoalCurrentYear, saveIncomeGoal } from "@/lib/income-goals";
import {
  draftOutreachForClient as draftOutreachForClientService,
  draftListingDescription as draftListingDescriptionService,
  draftNewsletter as draftNewsletterService,
  draftSocialPost as draftSocialPostService,
  type SocialPostTemplate,
} from "@/lib/ai/draft-services";
import { type DraftTextResult, MAX_TEXT_DRAFTS_PER_REQUEST, draftTextForClient } from "@/lib/ai/draft-text";
import { TEXT_PURPOSES } from "@/lib/outreach-prompts";
import { goLiveDateFor } from "@agent-runway/core/lib/listing-go-live";
import { APP_TIME_ZONE, addDaysISO, atlanticDayStart, atlanticISODate, atlanticNoon, atlanticYear, daysBetweenISO } from "@agent-runway/core/lib/local-date";
import { ccaForYear, firstYearTreatment } from "@agent-runway/core/engines/cca-first-year";
import { ccaFirstYearNote } from "@agent-runway/core/tax-copy";
import { CCA_CLASSES } from "@agent-runway/core/types/database";
import { recurringHasEnded } from "@agent-runway/core/engines/recurring-expense-engine";
import {
  CASL_IMPLIED_CONSENT_MONTHS,
  CASL_INQUIRY_CONSENT_MONTHS,
  CONSENT_LAPSED_CALL_DAYS,
  CONSENT_LAPSING_WARNING_DAYS,
  CONSENT_METHODS,
  CONSENT_METHOD_LABELS,
  consentStateLabel,
  consentStatus,
  formatConsentDay,
} from "@agent-runway/core/engines/casl-consent-engine";
import { atlanticConsentClock } from "@agent-runway/core/lib/consent-ledger";
import { recordClientConsent, withdrawClientConsent } from "@agent-runway/core/lib/consent-writes";
import { consentInputsFor, fetchConsentLedger } from "@/lib/crm/outreach-consent";
import { readClientConsent } from "@/lib/crm/consent-gate";
import {
  allowanceRateFigure,
  defaultVehicleId,
  logbookDateLabel,
  vehicleBusinessUseFor,
} from "@agent-runway/core/engines/vehicle-logbook-engine";
import { loadLogbookRows } from "@agent-runway/core/lib/vehicle-logbook-rows";
import {
  recordOdometerReading as recordOdometerReadingWrite,
  startLogbookPeriod as startLogbookPeriodWrite,
} from "@agent-runway/core/lib/vehicle-logbook-writes";
import {
  ALLOWANCE_RATE_NOTE,
  CANONICAL_TAX_DISCLAIMER_SHORT,
  CRA_MOTOR_VEHICLE_SOURCES,
  SIMPLIFIED_LOGBOOK_FORMULA,
  SIMPLIFIED_LOGBOOK_RANGE_RULE,
  SIMPLIFIED_LOGBOOK_RULE,
} from "@agent-runway/core/tax-copy";
import { loadVehicleLogbook } from "@/lib/vehicle-logbook/load";
import { contactedInsteadOfDraft, skipQueuedDraft, type QueuedDraft } from "@agent-runway/core/lib/queued-drafts";
import { hasClosedDeal } from "@/lib/crm/contactable-records";
import {
  writeClient,
  writeClientToHangar,
  writeContactActivity,
  writeContactTask,
  writeDealCloseDate,
  writeDealStage,
  writeExpense,
  writeMileage,
  updateMileage as updateMileageWrite,
  writeSuggestionHold,
  writeSuggestionSkip,
  writeTransaction,
} from "@agent-runway/core/lib/record-writers";
import {
  LATER_TONIGHT_HOUR,
  LATER_TOMORROW_HOUR,
  laterChoices,
  laterUntil,
  stopUntil,
  type LaterChoice,
} from "@agent-runway/core/lib/suggestion-dismissals";
import { DEAL_DEADLINE_DAYS, HANDFUL_TARGET, NEW_LEAD_HOURS } from "@agent-runway/core/lib/next-up/rules";
import type { HandfulItem, NextUpPayload } from "@agent-runway/core/lib/next-up/types";
import { buildNextUpPayload } from "@/lib/crm/next-up-payload";
import { CaptureParseError } from "@agent-runway/core/lib/capture/parse";
import { MAX_TRANSCRIPT_CHARS, proposeCapture } from "@/lib/voice/capture";
import { formatCaptureForChat } from "@/lib/voice/capture-chat";
import {
  aiActivityPeriodLabel,
  aiActivityReport,
  aiActivitySince,
  countAIFailures,
  loadAIActivity,
} from "@agent-runway/core/lib/ai-activity-load";
import { undoAIAction } from "@agent-runway/core/lib/ai-undo";
import { UNDO_FINGERPRINT_ARG } from "@/lib/ai/undo-approval";
import {
  RECEIPT_CATEGORY_GROUPS,
  RECEIPT_CATEGORY_KEYS,
  receiptCategoryFullLabel,
} from "@/lib/types/receipt";
import {
  STATEMENT_IMPORT_APPROVAL_DESCRIPTIONS,
  STATEMENT_IMPORT_APPROVAL_TOOLS,
  createStatementImportTools,
} from "@/lib/ai/statement-import-tools";
import { createAssistantTools, describeContactTrust } from "@/lib/ai/assistant-tools";
import { createPeopleTools } from "@/lib/ai/people-tools";
import { createOfferTools } from "@/lib/ai/offer-tools";
import { createDriveTools } from "@/lib/ai/drive-tools";
import { unsureWrite } from "@/lib/ai/tool-failure";

/**
 * The instants bounding the Atlantic days `first` to `last` (YYYY-MM-DD), for
 * filtering a timestamptz column: `.gte(col, from).lt(col, to)`. Postgres
 * reads a bare `${day}T00:00:00` as UTC, so "Oct 9" lost its last three
 * hours and took the evening of Oct 8.
 */
function atlanticDays(first: string, last: string): { from: string; to: string } {
  return {
    from: atlanticDayStart(first).toISOString(),
    to:   atlanticDayStart(addDaysISO(last, 1)).toISOString(),
  };
}

// ── Approval Gate ──────────────────────────────────────────────────────────
// Tools in this set require explicit user confirmation before executing.
// The Flight Crew will surface a confirmation card and wait for approval.
// Read-only tools (search*, get*) execute automatically — no gate needed.
export const NEEDS_APPROVAL_TOOLS = new Set([
  // Who may move a closing date by email (lib/ai/assistant-tools.ts)
  "answerContactTrust",
  // Client mutations
  "createClient",
  "updateClientDetails",
  "updateClientNotes",
  "updateClientStatus",
  "updateClientTags",
  "updateClientTone",
  "sortPeople",
  "linkClientReferral",
  // Pipeline mutations
  "createPipelineDeal",
  "updatePipelineDealStage",
  "updatePipelineDealCloseDate",
  // Activity & task mutations
  "logContactActivity",
  "createContactTask",
  "deleteContactActivity",
  "deleteContactTask",
  // Expense mutations
  "createRecurringExpense",
  "updateRecurringExpense",
  "deleteRecurringExpense",
  "logExpense",
  "logMileage",
  "answerDrive",
  // Vehicle logbook (CRA's simplified method)
  "startLogbookPeriod",
  "recordOdometerReading",
  "updateExpense",
  "deleteExpense",
  "deleteMileage",
  // Referral mutations
  "recordReferral",
  "deleteReferral",
  // Transaction mutations
  "recordTransaction",
  "updateTransaction",
  "deleteTransaction",
  // Tax settings
  "updateIncomeReportingMethod",
  "updateGstHstCommissionTiming",
  // Pipeline value mutations
  "updatePipelineDealValue",
  // CCA / tax assets
  "addCCAAsset",
  "deleteCCAAsset",
  // Listings & showings
  "updateListingAppointment",
  "deleteListingAppointment",
  "deletePropertyShowing",
  // Offers, listing showings and price changes (lib/ai/offer-tools.ts)
  "logOffer",
  "updateOffer",
  "deleteOffer",
  "logListingShowing",
  "logListingPriceChange",
  // CASL consent ledger (00183): only the agent records consent
  "recordConsent",
  "withdrawConsent",
  // Next up (phone dashboard): Skip, Later and Stop on a suggested client
  "skipSuggestedClient",
  "snoozeSuggestedClient",
  "stopSuggestingClient",
  // AI activity
  "undoAIChange",
  // Statement imports (Expenses → Imports)
  ...STATEMENT_IMPORT_APPROVAL_TOOLS,
]);

// Human-readable descriptions for approval cards
export const APPROVAL_DESCRIPTIONS: Record<string, (args: Record<string, unknown>) => string> = {
  // Client
  createClient: (args) =>
    `Add new client: ${args.name}${args.side ? ` (${args.side})` : ""}`,
  updateClientDetails: (args) =>
    `Update ${args.clientName ?? "client"}'s profile details`,
  updateClientNotes: (args) =>
    `Add note to ${args.clientName ?? "client"}: "${String(args.note ?? args.notes ?? "").slice(0, 60)}"`,
  updateClientStatus: (args) =>
    `Move ${args.clientName ?? "client"} to ${args.status}`,
  updateClientTags: (args) =>
    `${args.action === "remove" ? "Remove" : "Add"} tag "${args.tag}" ${args.action === "remove" ? "from" : "to"} ${args.clientName ?? "client"}`,
  updateClientTone: (args) =>
    `Set ${args.clientName ?? "client"}'s tone to ${args.tone}`,
  sortPeople: (args) => {
    const names = Array.isArray(args.names) ? args.names.map(String) : [];
    const as = args.group === "none" ? "Take the family or friend label off" : `Mark as ${args.group === "family" ? "family" : args.group === "friend" ? "friends" : "clients"}`;
    return `${as}: ${names.join(", ")}`;
  },
  linkClientReferral: (args) =>
    `Link referral: ${args.referrerName ?? "referrer"} → ${args.referredName ?? "referred"}`,
  // Pipeline
  createPipelineDeal: (args) =>
    `Add potential deal: ${args.address ?? "new property"}${args.clientName ? ` for ${args.clientName}` : ""}`,
  updatePipelineDealStage: (args) =>
    `Move ${args.dealDescription ?? "deal"} to ${args.stage}${args.address ? ` (${args.address})` : ""}`,
  updatePipelineDealCloseDate: (args) =>
    `Set ${args.dealDescription ?? "the deal"}'s expected close date to ${args.closeDate}`,
  // Activity & tasks
  logContactActivity: (args) =>
    `Log ${args.type} with ${args.clientName}: "${String(args.description).slice(0, 80)}"`,
  createContactTask: (args) =>
    `Add to Checklist${args.clientName ? ` (${args.clientName})` : ""}: "${args.title}", due ${args.dueDate}`,
  // Expenses
  createRecurringExpense: (args) => {
    const item = typeof args.categoryKey === "string" ? receiptCategoryFullLabel(args.categoryKey) : null;
    const tax = typeof args.hstAmount === "number" && args.hstAmount > 0 ? `including $${args.hstAmount.toFixed(2)} GST/HST` : null;
    const detail = [item, tax].filter(Boolean).join(", ");
    return `Add recurring expense: ${args.name ?? args.vendor ?? args.description ?? "expense"}, $${args.amount}/mo${detail ? ` (${detail})` : ""}`;
  },
  updateRecurringExpense: (args) => {
    const changes: string[] = [];
    if (args.name) changes.push(`name → ${args.name}`);
    if (args.amount !== undefined) changes.push(`amount → $${Number(args.amount).toLocaleString()}`);
    if (typeof args.hstAmount === "number") changes.push(`GST/HST per charge → ${args.hstAmount > 0 ? `$${args.hstAmount.toFixed(2)}` : "none"}`);
    if (typeof args.categoryKey === "string") changes.push(`category → ${receiptCategoryFullLabel(args.categoryKey)}`);
    if (args.isActive !== undefined) changes.push(args.isActive ? "resume" : "pause");
    if (typeof args.endDate === "string") changes.push(`end date → ${args.endDate} (charges up to that date keep counting)`);
    if (args.endDate === null) changes.push("end date removed");
    if (args.notes !== undefined) changes.push("notes");
    return `Update recurring expense${args.expenseName ? ` ${args.expenseName}` : ""}: ${changes.length ? changes.join(", ") : "(details)"}`;
  },
  deleteRecurringExpense: (args) =>
    `Delete recurring expense: ${args.expenseName ?? args.vendor ?? args.description ?? args.expenseId ?? "expense"}. It comes out of every expense total, the months already past this year included.`,
  logExpense: (args) => {
    const item = typeof args.categoryKey === "string" ? receiptCategoryFullLabel(args.categoryKey) : null;
    const tax = typeof args.taxAmount === "number" ? `including $${args.taxAmount.toFixed(2)} GST/HST` : null;
    const detail = [item, tax].filter(Boolean).join(", ");
    return `Log $${Number(args.amount).toLocaleString()} expense at ${args.vendor} on ${args.expenseDate}${detail ? ` (${detail})` : ""}`;
  },
  logMileage: (args) => {
    const odo = typeof args.odometerStart === "number" && typeof args.odometerEnd === "number"
      ? ` (odometer ${args.odometerStart} to ${args.odometerEnd})`
      : "";
    const km = typeof args.km === "number" ? `${args.km} km` : "a trip";
    const vehicle = typeof args.vehicleName === "string" && args.vehicleName ? ` in ${args.vehicleName}` : "";
    return `Log ${km}${odo}${vehicle} on ${args.tripDate}: "${String(args.description ?? "").slice(0, 60)}"`;
  },
  answerDrive: (args) => {
    if (args.answer === "personal") return "Mark this drive personal. It stays out of the mileage log and its places are removed.";
    if (args.answer === "not_my_car") return "Mark this drive as not your car. It stays out of the mileage log and its places are removed.";
    return `Log this drive as a business trip: "${String(args.description || args.purpose || "").slice(0, 80)}"`;
  },
  startLogbookPeriod: (args) => {
    const kind = args.kind === "sample" ? "3-month sample period" : "12-month base year";
    const odo = typeof args.odometerStart === "number" ? `, odometer ${args.odometerStart} km at the start` : "";
    const vehicle = typeof args.vehicleName === "string" && args.vehicleName ? ` for ${args.vehicleName}` : "";
    return `Start a ${kind}${vehicle} from ${args.startDate}${odo}`;
  },
  recordOdometerReading: (args) => {
    const what = args.kind === "period_start" ? "the start of a logbook period"
      : args.kind === "period_end" ? "the end of a logbook period"
      : `the end of ${args.date ?? "the month"}`;
    return `Record odometer ${args.km} km at ${what}${typeof args.vehicleName === "string" && args.vehicleName ? ` (${args.vehicleName})` : ""}`;
  },
  updateExpense: (args) => {
    const changes: string[] = [];
    if (args.vendor) changes.push(`vendor → ${args.vendor}`);
    if (args.totalAmount !== undefined) changes.push(`amount → $${Number(args.totalAmount).toLocaleString()}`);
    if (typeof args.taxAmount === "number") changes.push(`GST/HST → $${args.taxAmount.toFixed(2)}`);
    if (typeof args.categoryKey === "string") changes.push(`category → ${receiptCategoryFullLabel(args.categoryKey)}`);
    if (args.expenseDate) changes.push(`date → ${args.expenseDate}`);
    if (args.notes !== undefined) changes.push("notes");
    return `Update expense: ${changes.length ? changes.join(", ") : "(details)"}`;
  },
  // Referrals
  recordReferral: (args) =>
    `Log ${args.direction} referral: ${args.clientName} ${args.direction === "inbound" ? "from" : "to"} ${args.partnerName}`,
  // Transactions
  recordTransaction: (args) => {
    const price = args.salePrice ? ` at $${Number(args.salePrice).toLocaleString()}` : "";
    const gci = args.gciOverride ? ` (GCI $${Number(args.gciOverride).toLocaleString()})` : "";
    const paid = typeof args.commissionPaidDate === "string" ? `, commission paid ${args.commissionPaidDate}` : "";
    return `Record transaction: ${args.address} — ${args.clientName} (${args.side}) closed ${args.closeDate}${paid}${price}${gci}`;
  },
  updateTransaction: (args) => {
    const changes: string[] = [];
    if (args.address) changes.push(`address → ${args.address}`);
    if (args.salePrice !== undefined) changes.push(`sale → $${Number(args.salePrice).toLocaleString()}`);
    if (args.commissionPct !== undefined) changes.push(`commission → ${args.commissionPct}%`);
    if (args.gciOverride !== undefined) changes.push(`GCI → $${Number(args.gciOverride).toLocaleString()}`);
    if (args.closeDate) changes.push(`close → ${args.closeDate}`);
    if (typeof args.commissionPaidDate === "string") changes.push(`commission paid → ${args.commissionPaidDate}`);
    if (args.commissionPaidDate === null) changes.push("commission paid date cleared");
    if (typeof args.commissionHst === "number") changes.push(`GST/HST paid (from the statement) → $${Number(args.commissionHst).toFixed(2)}`);
    if (args.commissionHst === null) changes.push("GST/HST paid cleared");
    if (args.notes !== undefined) changes.push("notes");
    return `Update transaction ${args.transactionDescription ?? ""}: ${changes.length ? changes.join(", ") : "(details)"}`.trim();
  },
  // Tax settings
  updateGstHstCommissionTiming: (args) =>
    `GST/HST return: place each commission by ${args.timing === "paid" ? GST_HST_COMMISSION_TIMING_SETTING.options.paid.toLowerCase() : GST_HST_COMMISSION_TIMING_SETTING.options.closing.toLowerCase()}. Only the GST/HST return card on Expenses follows it.`,
  updateIncomeReportingMethod: (args) =>
    `Set income reporting method to ${args.method === "cash" ? INCOME_REPORTING_METHOD_SETTING.options.cash : INCOME_REPORTING_METHOD_SETTING.options.accrual}. Tax estimates, take-home, instalments and the T2125 view follow it; deal counts, GCI by year and the Runway Score do not.`,
  // Pipeline value
  updatePipelineDealValue: (args) =>
    `Update ${args.dealDescription} estimated price → $${Number(args.estimatedPrice).toLocaleString()}`,
  // CCA assets
  addCCAAsset: (args) =>
    `Add CCA asset: "${args.description}" Class ${args.ccaClass} @ ${args.classRate}% — $${Number(args.cost).toLocaleString()}`,
  // Listings
  updateListingAppointment: (args) => {
    const changes: string[] = [];
    if (args.status) changes.push(`status → ${args.status}`);
    if (args.actualListPrice !== undefined) changes.push(`list $${Number(args.actualListPrice).toLocaleString()}`);
    if (args.actualSalePrice !== undefined) changes.push(`sold $${Number(args.actualSalePrice).toLocaleString()}`);
    if (args.expectedCloseDate) changes.push(`close ${args.expectedCloseDate}`);
    if (args.goLiveDate) changes.push(`on the market ${args.goLiveDate}`);
    if (args.notes !== undefined) changes.push("notes");
    return `Update listing: ${changes.length ? changes.join(", ") : "(details)"}`;
  },
  // Deletes: AI activity can undo one for 30 days, unless other records linked
  // to it when it was deleted (their links were nulled or cascaded, so the
  // write ledger marks it irreversible).
  deleteExpense: (args) =>
    `Delete expense: ${args.expenseDescription ?? args.expenseId}. AI activity can undo it for 30 days if nothing else links to it`,
  deleteMileage: (args) =>
    `Delete mileage entry: ${args.tripDescription ?? args.mileageId}. AI activity can undo it for 30 days if nothing else links to it`,
  deleteTransaction: (args) =>
    `Delete transaction: ${args.transactionDescription ?? args.transactionId} — will adjust YTD GCI and pace`,
  deleteCCAAsset: (args) =>
    `Remove CCA asset: "${args.assetDescription ?? args.assetId}" from depreciation schedule`,
  deleteReferral: (args) =>
    `Delete referral: ${args.referralDescription ?? args.referralId}. AI activity can undo it for 30 days if nothing else links to it`,
  deleteListingAppointment: (args) =>
    `Delete listing appointment: ${args.appointmentDescription ?? args.appointmentId}`,
  deletePropertyShowing: (args) =>
    `Delete property showing: ${args.showingDescription ?? args.showingId}`,
  deleteContactActivity: (args) =>
    `Delete activity: ${args.activityDescription ?? args.activityId}`,
  deleteContactTask: (args) =>
    `Delete task: "${args.taskTitle ?? args.taskId}"`,
  // CASL consent ledger
  recordConsent: (args) =>
    `Record ${args.basis === "implied_inquiry" ? "an inquiry (implied consent, 6 months)" : "express consent"} for ${args.clientName ?? "client"} (${consentChannelsText(args.channels)}): ${consentMethodText(args.method)}, ${args.date}${args.wording ? `, "${String(args.wording).slice(0, 60)}"` : ""}`,
  withdrawConsent: (args) =>
    `Record that ${args.clientName ?? "client"} asked to stop (${consentChannelsText(args.channels)}): ${consentMethodText(args.method)}, ${args.date}. Agent Runway stops drafting to them there and skips drafts already waiting.`,
  // Next up (phone dashboard): the name is read from the database (describeApproval).
  skipSuggestedClient: (args) =>
    `Skip ${suggestionClientName(args)} this time. They come back at their next reason to reach out.`,
  snoozeSuggestedClient: (args) => {
    const now = new Date();
    const until = isLaterChoice(args.until) ? atlanticTimeInWords(laterUntil(args.until, now), now) : "later";
    return `Hide ${suggestionClientName(args)} from suggestions until ${until}.`;
  },
  stopSuggestingClient: (args) => {
    if (args.duration === "hangar") return `Move ${suggestionClientName(args)} to the Hangar.`;
    const span = args.duration === "3_months" ? "3 months" : args.duration === "6_months" ? "6 months" : "a while";
    return `No suggestions for ${suggestionClientName(args)} for ${span}.`;
  },
  // AI activity
  // Never the model's words: the chat route replaces this with a card built
  // from the ledger (lib/ai/undo-approval.ts). This is only the fallback.
  undoAIChange: () => "Undo a change Flight Crew made",
  // Never the model's words: describeApproval names the person from the database.
  answerContactTrust: (a) =>
    a.trust === true ? "Let this person update closing dates from their emails" : "Keep this person's emailed closing-date changes as notes only",
  // People I work with (lib/ai/people-tools.ts)
  savePerson: (a) =>
    a.id
      ? `Update ${a.name ?? "this person"} in People I work with`
      : `Add ${a.name ?? "someone"} to People I work with${a.role === "co_op_agent" ? " as a realtor" : ""}${a.company ? ` (${a.company})` : ""}`,
  addPersonToDeal: (a) =>
    `Put this person on the deal${a.agentSide === "listing" ? " as the listing agent" : a.agentSide === "buyer" ? " as the buyer's agent" : ""}`,
  // Offers (lib/ai/offer-tools.ts). The card names the client and the offer
  // from the database (describeApproval), never the model's words.
  logOffer: (a) => {
    const where = typeof a.propertyAddress === "string" && a.propertyAddress ? ` on ${a.propertyAddress}` : "";
    const price = typeof a.offerPrice === "number" ? ` at $${a.offerPrice.toLocaleString("en-CA")}` : "";
    const who = a.clientName ? ` for ${a.clientName}` : "";
    const result = typeof a.result === "string" && a.result !== "pending" ? `, ${a.result}` : "";
    return a.side === "listing"
      ? `Record an offer received${where}${price}${who}${result}`
      : `Record a buyer's offer${where}${price}${who}${result}`;
  },
  updateOffer: (a) => {
    const changes: string[] = [];
    if (typeof a.result === "string") changes.push(`result → ${a.result}`);
    if (typeof a.lostReason === "string") changes.push(`reason it lost → ${a.lostReason.replace(/_/g, " ")}`);
    if (typeof a.winningPrice === "number") changes.push(`winning price → $${a.winningPrice.toLocaleString("en-CA")}`);
    if (typeof a.collapsedOn === "string") {
      const on = typeof a.collapseCondition === "string" ? ` on ${a.collapseCondition.replace(/_/g, " ")}` : "";
      changes.push(`fell through ${a.collapsedOn}${on}`);
    }
    if (typeof a.offerPrice === "number") changes.push(`offer price → $${a.offerPrice.toLocaleString("en-CA")}`);
    const shown = ["offerId", "address", "result", "lostReason", "winningPrice", "collapsedOn", "collapseCondition", "offerPrice"];
    if (Object.keys(a).some((k) => !shown.includes(k) && a[k] !== undefined)) changes.push("other details");
    return `Update the offer${a.address ? ` on ${a.address}` : ""}${changes.length ? `: ${changes.join(", ")}` : ""}`;
  },
  deleteOffer: (a) => `Delete the offer${a.address ? ` on ${a.address}` : ""}`,
  logListingShowing: (a) =>
    `Record a showing of ${a.clientName ? `${a.clientName}'s` : "the"} listing on ${a.showingDate}${a.interest ? ` (${a.interest} interest)` : ""}`,
  logListingPriceChange: (a) =>
    `Record ${a.clientName ? `${a.clientName}'s` : "the"} listing price change to $${Number(a.newPrice).toLocaleString("en-CA")} on ${a.changedOn}`,
  // Statement imports
  ...STATEMENT_IMPORT_APPROVAL_DESCRIPTIONS,
};

/** Tools whose approval card names the client from the database, not the model's text. */
const APPROVAL_NAMES_FROM_DB = new Set([
  "recordConsent",
  "withdrawConsent",
  "skipSuggestedClient",
  "snoozeSuggestedClient",
  "stopSuggestingClient",
  "logOffer",
  "logListingShowing",
  "logListingPriceChange",
]);

/**
 * The approval card's text for a tool call. For the consent tools the client
 * name is read from the database for the clientId that will be written,
 * never the name the model typed, so the agent can't approve consent for the
 * wrong person by mistake. An id that isn't the agent's client says so.
 */
export async function describeApproval(
  toolName: string,
  args: Record<string, unknown>,
  supabase: SupabaseClient,
  userId: string,
): Promise<string> {
  const fn = APPROVAL_DESCRIPTIONS[toolName];
  if (!fn) return `Execute ${toolName}`;
  if (toolName === "answerContactTrust") {
    return describeContactTrust(userId, typeof args.contactId === "string" ? args.contactId : "", args.trust === true);
  }
  if (toolName === "updateOffer" || toolName === "deleteOffer") {
    // The offer's own address, read for the offerId that will be changed.
    const offerId = typeof args.offerId === "string" ? args.offerId : "";
    const { data } = offerId
      ? await supabase.from("offers").select("property_address").eq("id", offerId).eq("user_id", userId).maybeSingle()
      : { data: null };
    const address = (data?.property_address as string | null | undefined)?.trim();
    if (!address) return "This offer isn't in your records. Approving will change nothing.";
    return fn({ ...args, address });
  }
  if (!APPROVAL_NAMES_FROM_DB.has(toolName)) return fn(args);
  const clientId = typeof args.clientId === "string" ? args.clientId : "";
  const { data } = clientId
    ? await supabase.from("clients").select("name").eq("id", clientId).eq("user_id", userId).maybeSingle()
    : { data: null };
  const name = (data?.name as string | null | undefined)?.trim();
  if (!name) return "This client isn't in your CRM. Approving will save nothing.";
  return fn({ ...args, clientName: name });
}

function consentChannelsText(v: unknown): string {
  const list = Array.isArray(v) ? v : [];
  return list.map((c) => (c === "sms" ? "texts" : "email")).join(" and ") || "email";
}

function consentMethodText(v: unknown): string {
  return typeof v === "string" && v in CONSENT_METHOD_LABELS
    ? CONSENT_METHOD_LABELS[v as keyof typeof CONSENT_METHOD_LABELS].toLowerCase()
    : String(v ?? "");
}

// ── Next up (phone dashboard, 2026-10-19) ───────────────────────────────────

const LATER_CHOICES = ["in_an_hour", "tonight", "tomorrow"] as const satisfies readonly LaterChoice[];
const STOP_CHOICES = ["3_months", "6_months", "hangar"] as const;

function isLaterChoice(v: unknown): v is LaterChoice {
  return typeof v === "string" && (LATER_CHOICES as readonly string[]).includes(v);
}

/** The client's name on an approval card: describeApproval puts the one on file in clientName. */
function suggestionClientName(args: Record<string, unknown>): string {
  return typeof args.clientName === "string" && args.clientName.trim() ? args.clientName.trim() : "this client";
}

/**
 * "7:00 p.m. today", "8:00 a.m. tomorrow" or "9:00 a.m. on Oct. 21": an
 * instant (a Later's end) on the Atlantic clock, the zone the hold was
 * worked out in. Never used for a calendar-day date.
 */
function atlanticTimeInWords(at: Date, now: Date): string {
  if (Number.isNaN(at.getTime())) return "later";
  const time = at.toLocaleTimeString("en-CA", { timeZone: APP_TIME_ZONE, hour: "numeric", minute: "2-digit" });
  const day = atlanticISODate(at);
  const today = atlanticISODate(now);
  if (day === today) return `${time} today`;
  if (day === addDaysISO(today, 1)) return `${time} tomorrow`;
  return `${time} on ${at.toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE, month: "short", day: "numeric" })}`;
}

/**
 * How the phone's card offers to reach the client: its text status (CASL
 * checked when the payload was built) and whether there is a number to call.
 */
function nextUpChannel(h: HandfulItem): string {
  const t = h.text;
  if (t.status === "ready") return "text: drafted and waiting in the iPhone app (call works too)";
  if (t.status === "draftable") return "text or call";
  if (t.status === "call_only") return h.phone ? `call only: ${t.reason}` : `no phone number on file, and no text: ${t.reason}`;
  return h.phone ? "call only: the number on file can't take a text" : "no phone number on file";
}

/**
 * getNextUp's answer: the payload the phone and the MCP server read, in the
 * shape the chat relays (the MCP server's get_next_up returns the same one).
 */
function nextUpForChat(p: NextUpPayload, now: Date) {
  return {
    day:        p.day,
    done_today: Math.min(p.done_today, p.target),
    target:     p.target,
    handful:    p.handful.map((h) => ({
      client:  { id: h.client_id, name: h.client_name },
      reason:  h.label,
      why_now: h.why_now,
      channel: nextUpChannel(h),
    })),
    family_and_friends: (p.check_ins ?? []).map((h) => ({
      client:  { id: h.client_id, name: h.client_name },
      group:   h.label,
      why_now: h.why_now,
      channel: nextUpChannel(h),
    })),
    on_later:   p.snoozed.map((s) => ({
      client: { id: s.client_id, name: s.client_name },
      until:  atlanticTimeInWords(new Date(s.until), now),
    })),
    urgent:     p.urgent,
  };
}

/** The agent's client for a Skip, Later or Stop (RLS and user_id), or why not. */
async function readClientForSuggestion(
  supabase: SupabaseClient,
  userId: string,
  clientId: string,
): Promise<{ ok: true; name: string; archived: boolean } | { ok: false; message: string }> {
  const { data, error } = await supabase
    .from("clients")
    .select("id, name, archived_at")
    .eq("id", clientId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return { ok: false, message: "Couldn't read the client right now. Try again in a moment." };
  if (!data) return { ok: false, message: "That client isn't in your CRM." };
  const row = data as { name?: string | null; archived_at?: string | null };
  return { ok: true, name: row.name?.trim() || "This client", archived: !!row.archived_at };
}

const hangarRefusal = (name: string) => `${name} is in the Hangar, so they aren't suggested.`;

// ── Types ────────────────────────────────────────────────────────────────────

/** Most names sortPeople takes at once. */
const MAX_NAMES_PER_SORT = 60;

const CLIENT_STATUSES = ["boarding", "scheduled", "in_flight", "cruising"] as const;
const ACTIVITY_TYPES = ["call", "email", "text", "showing", "meeting", "offer", "note"] as const;
const PIPELINE_STAGES = ["lead", "showing", "offer", "conditional", "firm", "closed"] as const;
// `category_key` on a receipt or a recurring expense is an expense ITEM key
// (vehicle_fuel, meals_client, ...): the Expenses rows, the T2125 lines and
// the GST34 ITC limits all look the expense up by it. The list is the receipt
// form's, never a second one written here. Until 2026-10-13 these tools had
// their own eight "category" keys that matched no item, so what they logged
// sat in no Expenses row and on no T2125 line (regression test:
// lib/ai/__tests__/expense-tool-category-keys.test.ts).
const EXPENSE_ITEM_KEYS = RECEIPT_CATEGORY_KEYS;
// Bills for the agent's own home (Home Office expense category, migration
// 00174). Logged in full; expense-totals-engine counts the home office share.
const HOME_OFFICE_KEY_HINT =
  "For a bill for the agent's OWN HOME (power, heat, water, home internet, home insurance, home repairs, property tax, mortgage interest, rent, condo fees) use the matching home_* key and the FULL bill amount: only the agent's home office share of it counts as a business expense.";
/** "Vehicle: vehicle_fuel (Fuel / Gas), ...; Marketing: ..." for the tool descriptions. */
const EXPENSE_ITEM_KEY_GUIDE =
  "categoryKey is the expense ITEM, the same list as the receipt form. Items by category. " +
  RECEIPT_CATEGORY_GROUPS
    .map((g) => `${g.group}: ${g.items.map((i) => `${i.key} (${i.label})`).join(", ")}`)
    .join("; ") +
  ". Pick the closest item; other_misc only when nothing fits. A meal or coffee is meals_client (with a client or prospect) or meals_team, and tickets or an event are ent_client or ent_events: CRA's 50% limit follows those keys, so never file a meal under other_misc. Parking for business is vehicle_parking (CRA lets it be deducted in full, not by the vehicle business-use share); car washes are vehicle_service. Legal fees are prof_accounting. Business insurance (E&O, liability) is prof_eo; insurance on the vehicle is vehicle_insurance, except an extra premium or rider the agent says is for business use, which is vehicle_business_insurance (deducted in full too). There is no travel item: flights and hotels are other_misc unless the agent names another item. " +
  HOME_OFFICE_KEY_HINT;
/** GST/HST is recorded as stated. The app never infers it from a rate (expense-totals-engine). */
const EXPENSE_TAX_AMOUNT_HINT =
  "GST/HST on the receipt in dollars, already part of the total. Pass it ONLY when the agent states it or reads it off the receipt. Never calculate it from a rate or a province, and leave it out when it isn't stated.";
/**
 * The same rule for a recurring expense (`hst_included` / `hst_amount`). The
 * web form fills the amount in from the province rate when "includes HST" is
 * ticked with no amount typed; these tools never do.
 */
const RECURRING_HST_AMOUNT_HINT =
  "GST/HST inside each charge in dollars, already part of the amount. Pass it ONLY when the agent states it or reads it off the bill. Never calculate it from a rate or a province, and leave it out when it isn't stated.";
/** A real calendar day written YYYY-MM-DD ("2026-02-30" is not one). */
function isCalendarDate(iso: string): boolean {
  const d = new Date(`${iso}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}
const TRANSACTION_SIDES = ["buyer", "seller", "both"] as const;
const ARCHIVE_REASONS = ["deceased", "moved_away", "do_not_contact", "other"] as const;

// ── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create all Flight Crew tools bound to the authenticated Supabase client.
 * Pass the result directly to streamText({ tools: createAgentTools(...) }).
 */
export function createAgentTools(supabase: SupabaseClient, userId: string): ToolSet {
  // Expense totals are net of the GST/HST a registrant claims back as ITCs
  // (expense-totals-engine), same as the dashboard. One settings read per
  // tool set, shared by every tool that totals receipts.
  // The vehicle share in it is the logbook's when it covers the year
  // (vehicle-logbook-engine), the declared setting otherwise.
  let expenseTaxCtxPromise: Promise<ExpenseTaxContext> | null = null;
  const getExpenseTaxCtx = (): Promise<ExpenseTaxContext> =>
    (expenseTaxCtxPromise ??= (async () => {
      const [{ data }, logbook] = await Promise.all([
        supabase
          .from("user_settings")
          .select("gst_hst_registered, vehicle_business_use_pct, home_office_business_use_pct")
          .eq("user_id", userId)
          .maybeSingle(),
        loadVehicleLogbook(supabase, userId, atlanticYear()),
      ]);
      return expenseTaxContext(data, logbook);
    })());
  /** The agent's vehicle whose name matches, or the default vehicle; null when the agent has none. */
  const resolveVehicle = async (name: string | undefined): Promise<{ id: string; name: string } | { error: string } | null> => {
    const { data, error } = await supabase
      .from("vehicles")
      .select("id, name, is_active, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: true });
    if (error) return null; // before migration 00184, or a failed read: the trip counts for the default vehicle
    const vehicles = (data ?? []) as { id: string; name: string; is_active: boolean; created_at: string }[];
    if (name && name.trim()) {
      const wanted = name.trim().toLowerCase();
      const match = vehicles.find((v) => v.name.toLowerCase() === wanted) ?? vehicles.find((v) => v.name.toLowerCase().includes(wanted));
      if (!match) return { error: `No vehicle named "${name}". The agent's vehicles: ${vehicles.map((v) => v.name).join(", ") || "none yet"}.` };
      return { id: match.id, name: match.name };
    }
    const id = defaultVehicleId(vehicles);
    const v = vehicles.find((x) => x.id === id);
    return v ? { id: v.id, name: v.name } : null;
  };
  /** Appended to a receipt total so the basis is stated, never implied. */
  const expenseBasisNote = (ctx: ExpenseTaxContext) =>
    ctx.gstHstRegistered ? " (net of GST/HST claimed as input tax credits)" : "";
  /** Said whenever a total includes Home Office bills, which count at a share. */
  const homeOfficeBasisNote = (ctx: ExpenseTaxContext) =>
    ctx.homeOfficeBusinessUsePct > 0
      ? ` Home Office bills count at the agent's ${Math.round(ctx.homeOfficeBusinessUsePct * 1000) / 10}% home office share, not in full.`
      : " Home Office bills count for $0 until the agent sets a home office % (Expenses page, Home Office category).";

  return {

    // ── SEARCH: Find clients by name ─────────────────────────────────────────
    searchClients: tool({
      description: "Search for clients by name to find their ID before taking action. Always search first when the user mentions a client by name. Returns matching clients with their ID, name, and current flight status.",
      inputSchema: z.object({
        query: z.string().describe("The client name or partial name to search for"),
      }),
      execute: async ({ query }) => {
        try {
          const { data, error } = await supabase
            .from("clients")
            .select("id, name, status, last_contact_at")
            .eq("user_id", userId)
            .is("archived_at", null)
            .ilike("name", `%${query}%`)
            .limit(5);

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return `No clients found matching "${query}". Ask the user to confirm the name.`;

          return data.map((c: { id: string; name: string; status: string; last_contact_at: string | null }) =>
            `${c.name} (ID: ${c.id}, Status: ${c.status}, Last contact: ${c.last_contact_at ? new Date(c.last_contact_at).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE }) : "never"})`
          ).join("\n");
        } catch {
          return "Client search temporarily unavailable.";
        }
      },
    }),

    // ── SEARCH: Find potential deals ───────────────────────────────────────────
    searchPipelineDeals: tool({
      description: "Search for potential deals by address or client name to find their ID before taking action. Always search first when the user mentions a specific potential deal.",
      inputSchema: z.object({
        query: z.string().describe("The property address or client name to search for"),
      }),
      execute: async ({ query }) => {
        try {
          const { data, error } = await supabase
            .from("pipeline_deals")
            .select("id, address, client_name, stage, estimated_price, expected_close_date")
            .eq("user_id", userId)
            .or(`address.ilike.%${query}%,client_name.ilike.%${query}%`)
            .limit(5);

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return `No potential deals found matching "${query}". Ask the user to confirm the address or client name.`;

          return data.map((d: { id: string; address: string; client_name: string; stage: string; estimated_price: number; expected_close_date: string | null }) =>
            `${d.address} — ${d.client_name} (ID: ${d.id}, Stage: ${d.stage}, Price: $${Number(d.estimated_price).toLocaleString()}, Close: ${d.expected_close_date ?? "not set"})`
          ).join("\n");
        } catch {
          return "Potential deal search temporarily unavailable.";
        }
      },
    }),

    // ── CREATE CLIENT ─────────────────────────────────────────────────────────
    createClient: tool({
      description: "Create a new client in the CRM. Use this when the agent mentions a new person they're working with who doesn't exist yet. Always searchClients first to avoid duplicates. Returns the new client's UUID so you can chain it into createPipelineDeal if needed.",
      inputSchema: z.object({
        name: z.string().describe("Full name of the client (e.g. 'John Smith')"),
        email: z.string().optional().describe("Client email address"),
        phone: z.string().optional().describe("Client phone number"),
        city: z.string().optional().describe("Client's HOME city/address — NOT their buyer search area"),
        buyerTargetArea: z.string().optional().describe("Where the buyer is LOOKING to purchase (city, neighbourhood, or region)"),
        status: z.enum(CLIENT_STATUSES).default("boarding").describe("Initial flight status — defaults to 'boarding' (active lead)"),
        propertyInterest: z.number().optional().describe("Budget (buyer) or expected listing price (seller) in dollars"),
        propertyInterestType: z.enum(["budget", "listing"]).optional().describe("Whether the amount is a buyer budget or seller listing price"),
        side: z.enum(["buyer", "seller"]).optional().describe("Whether this client is a buyer or seller — helps set defaults"),
        timeframe: z.enum(["asap", "1_3_months", "3_6_months", "6_12_months", "12_plus", "unknown"]).optional().describe("Buying/selling timeframe"),
        notes: z.string().optional().describe("Any initial notes about the client"),
        leadSource: z.enum(["referral", "sphere", "open_house", "online", "sign_call", "cold_call", "door_knock", "social_media", "repeat", "other"]).optional().describe("How this client came to the agent"),
      }),
      needsApproval: true,
      execute: async ({ name, email, phone, city, buyerTargetArea, status, propertyInterest, propertyInterestType, side, timeframe, notes, leadSource }) => {
        try {
          // Core writer (record-writers): caps the name at the clients.name
          // limit, writes name_search the way the CRM does (toNameSearch) and
          // never adds a name already on file.
          const out = await writeClient(supabase, userId, {
            name, email, phone, city, buyerTargetArea, status, propertyInterest, propertyInterestType, side, timeframe, notes, leadSource,
          });
          if (out.duplicateOf?.archived) {
            return `A client named "${out.duplicateOf.name}" is in the Hangar (archived, ID: ${out.duplicateOf.id}). No new client created. Tell the agent; unarchiveClient restores them if they're active again, and follow-up actions can use that ID.`;
          }
          if (out.duplicateOf) {
            return `A client named "${out.duplicateOf.name}" already exists (ID: ${out.duplicateOf.id}). No new client created. Use their existing ID for any follow-up actions.`;
          }
          if (!out.ok) return `Failed to create client: ${out.message}`;
          const data = { id: out.id };

          const details: string[] = [];
          if (city) details.push(city);
          if (side) details.push(side);
          if (propertyInterest) details.push(`$${propertyInterest.toLocaleString()}`);

          // Build follow-up: identify what important fields are still missing
          const missing: string[] = [];
          if (!email) missing.push("email");
          if (!phone) missing.push("phone");
          if (!city) missing.push("city");
          if (!leadSource) missing.push("lead source");
          if (!timeframe) missing.push("timeframe");
          if (propertyInterest === undefined) missing.push(side === "seller" ? "listing price" : "budget");

          let result = `✓ New client created — ${name.trim()}${details.length ? ` (${details.join(", ")})` : ""}, status: ${status ?? "boarding"}. Client ID: ${data.id}`;

          if (missing.length > 0) {
            result += `\n\nMISSING_FIELDS: ${missing.join(", ")}. Direct the agent to /crm to find ${name.trim()}'s profile and fill in the details.`;
          }

          return result;
        } catch {
          return unsureWrite("create the client");
        }
      },
    }),

    // ── CREATE PIPELINE DEAL ──────────────────────────────────────────────────
    createPipelineDeal: tool({
      description: "Create a new potential deal (active or prospective listing/purchase). Use this when the agent mentions a new property they're working on. If the client already exists, pass their clientId to link it. Always searchClients first if a client name is mentioned.",
      inputSchema: z.object({
        address: z.string().describe("Property address (e.g. '44 Main Street, Saint John')"),
        clientName: z.string().describe("Client name associated with this deal"),
        clientId: z.string().uuid().optional().describe("UUID of the linked CRM client (from searchClients or createClient). Pass this to link the deal to the client record."),
        side: z.enum(TRANSACTION_SIDES).describe("Agent side: buyer, seller, or both"),
        estimatedPrice: z.number().min(0).describe("Expected sale/list price in dollars"),
        commissionPct: z.number().min(0).max(10).optional().describe("Commission rate as a percentage (e.g. 2.5 for 2.5%). Defaults to 2.5%"),
        stage: z.enum(PIPELINE_STAGES).default("lead").describe("Initial pipeline stage — defaults to 'lead'"),
        expectedCloseDate: z.string().optional().describe('Before the deal is firm nobody knows the day, so give the quarter, e.g. "Q2 2027" (saved as the quarter\'s last day); once firm, the exact YYYY-MM-DD closing date.'),
        notes: z.string().optional().describe("Any notes about this deal"),
      }),
      needsApproval: true,
      execute: async ({ address, clientName, clientId, side, estimatedPrice, commissionPct, stage, expectedCloseDate, notes }) => {
        try {
          const commissionDecimal = commissionPct ? commissionPct / 100 : 0.025;

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const record: Record<string, any> = {
            user_id: userId,
            address,
            client_name: clientName,
            side,
            estimated_price: estimatedPrice,
            estimated_commission_pct: commissionDecimal,
            original_estimated_price: estimatedPrice,
            stage: stage ?? "lead",
            notes: notes ?? "",
          };

          if (clientId) record.client_id = clientId;
          if (expectedCloseDate) {
            const close = normalizeExpectedClose(expectedCloseDate);
            if (!close) return `Couldn't read the expected close "${expectedCloseDate}". Give a quarter like "Q2 2027", or a YYYY-MM-DD date once the deal is firm.`;
            record.expected_close_date = close;
          }

          const { data, error } = await supabase
            .from("pipeline_deals")
            .insert(record)
            .select("id")
            .single();

          if (error) return `Failed to create potential deal: ${error.message}`;

          const gci = estimatedPrice * commissionDecimal;

          // Build follow-up: identify what's missing
          const missing: string[] = [];
          if (!expectedCloseDate) missing.push("expected close date");
          if (!clientId) missing.push("linked CRM client");
          if (!notes) missing.push("deal notes");

          let result = `✓ Potential deal created — ${address} (${clientName}, ${side} side), $${estimatedPrice.toLocaleString()} list price, ~$${gci.toLocaleString()} GCI, stage: ${stage ?? "lead"}. ID: ${data.id}`;

          if (missing.length > 0) {
            result += `\n\nMISSING_FIELDS: ${missing.join(", ")}. Direct the agent to /pipeline to fill in remaining details.`;
          }

          return result;
        } catch {
          return unsureWrite("create the potential deal");
        }
      },
    }),

    // ── LOG CONTACT ACTIVITY ─────────────────────────────────────────────────
    logContactActivity: tool({
      description: "Log a contact activity (call, email, text, showing, meeting, offer, or note) for a client. Any type except note also updates the client's last contact date (a note is an internal memo, not contact, so it doesn't). Use this whenever the agent mentions they contacted, met, or interacted with a client, and pick the type that matches how they reached them; use note only for a memo when nobody was contacted.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        type: z.enum(ACTIVITY_TYPES).describe("Type of activity. 'note' = internal memo, doesn't count as contact"),
        description: z.string().describe("Brief description of the activity"),
        activityDate: z.string().optional().describe("ISO date string (YYYY-MM-DD) — defaults to today if not provided"),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, type, description, activityDate }) => {
        try {
          // Core writer (record-writers): checks the client is the agent's,
          // dates a past day at noon UTC, and marks what Flight Crew remembers
          // about the client out of date. The contact_activities trigger
          // moves last_contact_at; the client's stage never changes (00189).
          const out = await writeContactActivity(supabase, userId, { clientId, clientName, type, description, activityDate }, atlanticISODate());
          if (!out.ok) return `Failed to log activity: ${out.message}`;
          return type === "note"
            ? `✓ Note saved on ${clientName}'s profile for ${out.day}. A note isn't contact, so their last contact date is unchanged.`
            : `✓ Logged ${type} with ${clientName} on ${out.day}. Last contact date updated.`;
        } catch {
          return unsureWrite("log the activity");
        }
      },
    }),

    // ── UPDATE CLIENT STATUS (FLIGHT STATUS) ─────────────────────────────────
    updateClientStatus: tool({
      description: "Update a client's flight status. Valid statuses: boarding (active lead, not yet under contract), scheduled (future intent — plans to act later, REQUIRES scheduledFor or scheduledPhrase), in_flight (under contract / transaction in progress), cruising (past client or long-term nurture).",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        status: z.enum(CLIENT_STATUSES).describe("New flight status"),
        scheduledFor: z.string().optional().describe("REQUIRED when status='scheduled': ISO date (YYYY-MM-DD) the client plans to act. Set this OR scheduledPhrase."),
        scheduledPhrase: z.string().optional().describe("Vague timing phrase like 'after the holidays' or 'spring 2026'. Use when an exact date isn't known. Required (with scheduledFor as alternative) when status='scheduled'."),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, status, scheduledFor, scheduledPhrase }) => {
        try {
          // Scheduled stage requires future-intent context; otherwise it becomes a data-dead end
          // (no detection engine has anything to surface).
          if (status === "scheduled" && !scheduledFor && !scheduledPhrase) {
            return "Cannot move to Scheduled without a target date. Please provide either scheduledFor (YYYY-MM-DD) or scheduledPhrase (e.g. 'spring 2026').";
          }

          const updates: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
          if (scheduledFor !== undefined) updates.scheduled_for = scheduledFor;
          if (scheduledPhrase !== undefined) updates.scheduled_phrase = scheduledPhrase;
          // Moving OUT of Scheduled — clear the future-intent fields so they don't linger as stale data.
          if (status !== "scheduled") {
            updates.scheduled_for = null;
            updates.scheduled_phrase = null;
          }

          const { error } = await supabase
            .from("clients")
            .update(updates)
            .eq("id", clientId)
            .eq("user_id", userId);

          if (error) return `Failed to update status: ${error.message}`;

          const statusLabels: Record<string, string> = {
            boarding: "Boarding (active lead)",
            scheduled: "Scheduled (future intent)",
            in_flight: "In-Flight (under contract)",
            cruising: "Cruising (past client / nurture)",
          };

          const timingNote =
            status === "scheduled" && (scheduledFor || scheduledPhrase)
              ? ` (target: ${scheduledFor ?? scheduledPhrase})`
              : "";

          return `✓ ${clientName}'s status updated to ${statusLabels[status] ?? status}${timingNote}.`;
        } catch {
          return unsureWrite("update the client status");
        }
      },
    }),

    // ── UPDATE CLIENT NOTES ───────────────────────────────────────────────────
    updateClientNotes: tool({
      description: "Add a note to a client's notes log. Each call creates a new timestamped note entry visible in the client's Notes section.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        note: z.string().describe("The note text to add"),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, note }) => {
        try {
          const { error } = await supabase
            .from("client_notes")
            .insert({
              user_id: userId,
              client_id: clientId,
              content: note,
            });

          if (error) return `Failed to add note: ${error.message}`;

          // Also touch the client's updated_at so it shows as recently modified
          await supabase
            .from("clients")
            .update({ updated_at: new Date().toISOString() })
            .eq("id", clientId)
            .eq("user_id", userId);

          return `✓ Note added to ${clientName}'s profile.`;
        } catch {
          return unsureWrite("add the client note");
        }
      },
    }),

    // ── UPDATE CLIENT DETAILS ─────────────────────────────────────────────────
    updateClientDetails: tool({
      description: "Update a client's key details such as budget, property interest, timeframe, preferred contact method, or financing details. Only pass the fields that need updating.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        birthdate: z.string().optional().describe("Client birthday in YYYY-MM-DD format — triggers birthday outreach in Flight Control"),
        leadSource: z.enum(["referral", "sphere", "open_house", "online", "sign_call", "cold_call", "door_knock", "social_media", "repeat", "other"]).optional().describe("How this client was sourced"),
        provinceRegion: z.string().optional().describe("Client's province or region"),
        scheduledFor: z.string().optional().describe("Future date when client plans to act (YYYY-MM-DD)"),
        scheduledPhrase: z.string().optional().describe("Vague timing phrase like 'after the holidays' or 'spring 2026'"),
        secondaryEmail: z.string().optional().describe("Secondary email address"),
        secondaryPhone: z.string().optional().describe("Secondary phone number"),
        propertyInterest: z.number().optional().describe("Budget (buyer) or expected listing price (seller) in dollars"),
        propertyInterestType: z.enum(["budget", "listing"]).optional().describe("Whether the amount is a buyer budget or seller listing price"),
        timeframe: z.enum(["asap", "1_3_months", "3_6_months", "6_12_months", "12_plus", "unknown"]).optional().describe("Buying/selling timeframe"),
        preferredContact: z.enum(["phone", "email", "text"]).optional().describe("Preferred contact method"),
        buyerPreApproved: z.boolean().optional().describe("Whether buyer is pre-approved for financing"),
        buyerPreApprovalAmount: z.number().optional().describe("Pre-approval amount in dollars"),
        buyerFinancingType: z.enum(["mortgage", "cash", "bridge", "unknown"]).optional().describe("Buyer financing type"),
        buyerTargetCloseDate: z.string().optional().describe("Target close date in YYYY-MM-DD format"),
        city: z.string().optional().describe("Client's HOME city/address — NOT their buyer search area. Only use for where the client lives."),
        buyerTargetArea: z.string().optional().describe("Where the buyer is LOOKING to purchase (city, neighbourhood, or region). Use this instead of 'city' for search areas."),
        email: z.string().optional().describe("Client email address"),
        phone: z.string().optional().describe("Client phone number"),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, ...fields }) => {
        try {
          // Build update object from only the provided fields
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const updates: Record<string, any> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (fields.birthdate !== undefined) { updates.birthdate = fields.birthdate; changed.push(`birthday → ${fields.birthdate}`); }
          if (fields.leadSource !== undefined) { updates.lead_source = fields.leadSource; changed.push(`lead source → ${fields.leadSource}`); }
          if (fields.provinceRegion !== undefined) { updates.province_region = fields.provinceRegion; changed.push(`province/region → ${fields.provinceRegion}`); }
          if (fields.scheduledFor !== undefined) { updates.scheduled_for = fields.scheduledFor; changed.push(`scheduled for → ${fields.scheduledFor}`); }
          if (fields.scheduledPhrase !== undefined) { updates.scheduled_phrase = fields.scheduledPhrase; changed.push(`timing → "${fields.scheduledPhrase}"`); }
          if (fields.secondaryEmail !== undefined) { updates.secondary_email = fields.secondaryEmail; changed.push(`secondary email → ${fields.secondaryEmail}`); }
          if (fields.secondaryPhone !== undefined) { updates.secondary_phone = fields.secondaryPhone; changed.push(`secondary phone → ${fields.secondaryPhone}`); }
          if (fields.propertyInterest !== undefined) { updates.property_interest = fields.propertyInterest; changed.push(`budget/price → $${fields.propertyInterest.toLocaleString()}`); }
          if (fields.propertyInterestType !== undefined) { updates.property_interest_type = fields.propertyInterestType; changed.push(`interest type → ${fields.propertyInterestType}`); }
          if (fields.timeframe !== undefined) { updates.timeframe = fields.timeframe; changed.push(`timeframe → ${fields.timeframe.replace(/_/g, " ")}`); }
          if (fields.preferredContact !== undefined) { updates.preferred_contact = fields.preferredContact; changed.push(`preferred contact → ${fields.preferredContact}`); }
          if (fields.buyerPreApproved !== undefined) { updates.buyer_pre_approved = fields.buyerPreApproved; changed.push(`pre-approved → ${fields.buyerPreApproved ? "yes" : "no"}`); }
          if (fields.buyerPreApprovalAmount !== undefined) { updates.buyer_pre_approval_amount = fields.buyerPreApprovalAmount; changed.push(`pre-approval amount → $${fields.buyerPreApprovalAmount.toLocaleString()}`); }
          if (fields.buyerFinancingType !== undefined) { updates.buyer_financing_type = fields.buyerFinancingType; changed.push(`financing → ${fields.buyerFinancingType}`); }
          if (fields.buyerTargetCloseDate !== undefined) { updates.buyer_target_close_date = fields.buyerTargetCloseDate; changed.push(`target close → ${fields.buyerTargetCloseDate}`); }
          if (fields.city !== undefined) { updates.city = fields.city; changed.push(`home city → ${fields.city}`); }
          if (fields.buyerTargetArea !== undefined) { updates.buyer_target_area = fields.buyerTargetArea; changed.push(`buyer search area → ${fields.buyerTargetArea}`); }
          if (fields.email !== undefined) { updates.email = fields.email; changed.push(`email → ${fields.email}`); }
          if (fields.phone !== undefined) { updates.phone = fields.phone; changed.push(`phone → ${fields.phone}`); }

          if (changed.length === 0) return "No fields to update were provided.";

          const { error } = await supabase
            .from("clients")
            .update(updates)
            .eq("id", clientId)
            .eq("user_id", userId);

          if (error) return `Failed to update client: ${error.message}`;

          return `✓ ${clientName}'s profile updated: ${changed.join(", ")}.`;
        } catch {
          return unsureWrite("update the client details");
        }
      },
    }),

    // ── UPDATE PIPELINE DEAL STAGE ────────────────────────────────────────────
    updatePipelineDealStage: tool({
      description: "Update the stage of a potential deal. Stages: lead → showing → offer → conditional → firm → closed.",
      inputSchema: z.object({
        dealId: z.string().uuid().describe("The deal UUID from searchPipelineDeals"),
        dealDescription: z.string().describe("Brief deal description for confirmation (e.g. '123 Elm St — Johnson')"),
        stage: z.enum(PIPELINE_STAGES).describe("New pipeline stage"),
      }),
      needsApproval: true,
      execute: async ({ dealId, dealDescription, stage }) => {
        try {
          const out = await writeDealStage(supabase, userId, { dealId, dealDescription, stage });
          if (!out.ok) return `Failed to update deal stage: ${out.message}`;

          return `✓ ${dealDescription} moved to ${stage} stage.`;
        } catch {
          return unsureWrite("update the potential deal stage");
        }
      },
    }),

    // ── UPDATE PIPELINE DEAL PROBABILITY ─────────────────────────────────────
    updatePipelineDealProbability: tool({
      description: "Set a custom probability override on a potential deal (0–100%). This overrides the default stage-based probability in the weighted pipeline calculation.",
      inputSchema: z.object({
        dealId: z.string().uuid().describe("The deal UUID from searchPipelineDeals"),
        dealDescription: z.string().describe("Brief deal description for confirmation"),
        probabilityPct: z.number().min(0).max(100).describe("Probability as a percentage, e.g. 65 for 65%"),
      }),
      execute: async ({ dealId, dealDescription, probabilityPct }) => {
        try {
          const probabilityOverride = probabilityPct / 100;
          const { error } = await supabase
            .from("pipeline_deals")
            .update({ probability_override: probabilityOverride, updated_at: new Date().toISOString() })
            .eq("id", dealId)
            .eq("user_id", userId);

          if (error) return `Failed to update probability: ${error.message}`;

          return `✓ ${dealDescription} probability set to ${probabilityPct}%.`;
        } catch {
          return unsureWrite("update the deal probability");
        }
      },
    }),

    // ── UPDATE PIPELINE DEAL CLOSE DATE ──────────────────────────────────────
    updatePipelineDealCloseDate: tool({
      description: "Update the expected close date on a potential deal.",
      inputSchema: z.object({
        dealId: z.string().uuid().describe("The deal UUID from searchPipelineDeals"),
        dealDescription: z.string().describe("Brief deal description for confirmation"),
        closeDate: z.string().describe('New expected close. Before the deal is firm nobody knows the day, so give the quarter, e.g. "Q2 2027" (saved as the quarter\'s last day); once firm, the exact YYYY-MM-DD closing date.'),
      }),
      needsApproval: true,
      execute: async ({ dealId, dealDescription, closeDate }) => {
        try {
          const out = await writeDealCloseDate(supabase, userId, { dealId, dealDescription, closeDate });
          if (!out.ok) return `Failed to update close date: ${out.message}`;

          return `✓ ${dealDescription} expected close date updated to ${closeDate}.`;
        } catch {
          return unsureWrite("update the deal close date");
        }
      },
    }),

    // ── UPDATE GCI GOAL ───────────────────────────────────────────────────────
    updateGCIGoal: tool({
      description: "Set the agent's GCI (income) goal for a calendar year. Goals are per year: pass `year` when the agent names one (\"next year\", \"2027\"); omit it for this year. A goal of 0 means no goal that year (e.g. \"this year is a write-off\"). Use only when the agent explicitly sets or revises a goal.",
      inputSchema: z.object({
        goalGCI: z.number().min(0).describe("GCI goal in dollars for that year; 0 = no goal that year"),
        year: z.number().int().optional().describe("Calendar year the goal applies to; omit for this year"),
      }),
      execute: async ({ goalGCI, year }) => {
        try {
          const thisYear = incomeGoalCurrentYear();
          const target = year ?? thisYear;
          if (target < thisYear || target > thisYear + 5) {
            return `Goals can be set for ${thisYear} through ${thisYear + 5}.`;
          }
          const { ok } = await saveIncomeGoal(supabase, userId, target, goalGCI);
          if (!ok) return "The GCI goal was not saved.";

          const amount = goalGCI > 0 ? `$${goalGCI.toLocaleString("en-CA")}` : "no goal";
          return target === thisYear
            ? `✓ ${target} GCI goal set to ${amount}. Pace and projection metrics reflect it now.`
            : `✓ ${target} GCI goal set to ${amount}. It takes over on January 1, ${target}; this year's pace metrics are unchanged.`;
        } catch {
          return unsureWrite("update the GCI goal");
        }
      },
    }),

    // ── ARCHIVE CLIENT ────────────────────────────────────────────────────────
    archiveClient: tool({
      description: "Archive a client, removing them from active views. This is reversible. Only do this when the agent explicitly asks to archive or remove a client. Always confirm with the agent before calling this tool.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        reason: z.enum(ARCHIVE_REASONS).describe("Reason for archiving"),
      }),
      execute: async ({ clientId, clientName, reason }) => {
        try {
          const { error } = await supabase
            .from("clients")
            .update({
              archived_at: new Date().toISOString(),
              archive_reason: reason,
              updated_at: new Date().toISOString(),
            })
            .eq("id", clientId)
            .eq("user_id", userId);

          if (error) return `Failed to archive client: ${error.message}`;

          return `✓ ${clientName} has been archived (reason: ${reason.replace(/_/g, " ")}). You can restore them from the CRM if needed.`;
        } catch {
          return unsureWrite("archive the client");
        }
      },
    }),

    // ── LOG EXPENSE (confirm required) ────────────────────────────────────────
    logExpense: tool({
      description: `Log a one-time business expense. ${EXPENSE_ITEM_KEY_GUIDE}`,
      inputSchema: z.object({
        vendor: z.string().describe("Business or vendor name (e.g. 'Shell', 'Facebook Ads', 'Rogers')"),
        amount: z.number().positive().describe("Total paid in dollars, GST/HST included"),
        taxAmount: z.number().min(0).optional().describe(EXPENSE_TAX_AMOUNT_HINT),
        categoryKey: z.enum(EXPENSE_ITEM_KEYS).describe("Expense item key"),
        expenseDate: z.string().describe("Expense date in YYYY-MM-DD format"),
        notes: z.string().optional().describe("Optional notes about the expense"),
      }),
      needsApproval: true,
      execute: async ({ vendor, amount, taxAmount, categoryKey, expenseDate, notes }) => {
        if (taxAmount !== undefined && taxAmount > amount) {
          return `GST/HST of $${taxAmount.toFixed(2)} is more than the $${amount.toFixed(2)} total, so nothing was logged. Confirm the two amounts with the agent.`;
        }

        try {
          // Core writer (record-writers): GST/HST only as stated. With none
          // stated no ITC is counted on this expense; tax is never inferred
          // from a rate.
          const out = await writeExpense(supabase, userId, { vendor, amount, taxAmount, categoryKey, expenseDate, notes });
          if (!out.ok) return `Failed to log expense: ${out.message}`;
        } catch {
          return unsureWrite("log the expense");
        }

        // The expense is saved: nothing below may report a failure, or the
        // model logs it a second time.
        const taxNote = taxAmount !== undefined ? `, including $${taxAmount.toFixed(2)} GST/HST` : "";
        const isHomeBill = categoryKey.startsWith("home_");
        const taxCtx = taxAmount === undefined || isHomeBill
          ? await getExpenseTaxCtx().catch(() => null)
          : null;
        const itcNote = taxAmount === undefined && taxCtx?.gstHstRegistered
          ? " No GST/HST amount was given, so none is recorded and no input tax credit is counted on this expense. If the receipt shows GST/HST, the agent can give the amount here or add it on the Expenses page."
          : "";
        const homeNote = isHomeBill && taxCtx ? homeOfficeBasisNote(taxCtx) : "";
        return `✓ $${amount.toLocaleString()} expense logged — ${vendor} (${receiptCategoryFullLabel(categoryKey)}) on ${expenseDate}${taxNote}.${itcNote}${homeNote}`;
      },
    }),

    // ── RECORD CLOSED TRANSACTION (confirm required) ──────────────────────────
    recordTransaction: tool({
      description: "Record a closed real estate transaction. Gated by the approval card — just call the tool when the agent describes a deal they closed. Use gciOverride to enter the exact commission received; otherwise set salePrice and commissionPct and it will be calculated automatically. Set commissionPaidDate when the agent says when the commission was paid (it decides the tax year for an agent on the cash method).",
      inputSchema: z.object({
        address: z.string().describe("Property address"),
        clientName: z.string().describe("Client name"),
        side: z.enum(TRANSACTION_SIDES).describe("Agent side: buyer, seller, or both"),
        closeDate: z.string().describe("Close date in YYYY-MM-DD format"),
        commissionPaidDate: z.string().optional().describe("Date the commission was received, YYYY-MM-DD, on or after the close date. Optional; leave out if unknown."),
        salePrice: z.number().positive().optional().describe("Property sale price in dollars"),
        commissionPct: z.number().min(0).max(10).optional().describe("Commission rate as a percentage, e.g. 2.5 for 2.5%"),
        gciOverride: z.number().positive().optional().describe("Exact GCI received in dollars — use this instead of salePrice + commissionPct when you know the final commission amount"),
        notes: z.string().optional().describe("Optional transaction notes"),
      }),
      needsApproval: true,
      execute: async ({ address, clientName, side, closeDate, commissionPaidDate, salePrice, commissionPct, gciOverride, notes }) => {
        // Calculate GCI for the success message
        let previewGCI: number | null = null;
        if (gciOverride) {
          previewGCI = gciOverride;
        } else if (salePrice && commissionPct) {
          previewGCI = salePrice * (commissionPct / 100);
        }

        try {
          if (!salePrice && !gciOverride) {
            return "Please provide either the sale price + commission rate, or the exact GCI amount.";
          }
          const paidCheck = validateCommissionPaidDate(closeDate, commissionPaidDate);
          if (!paidCheck.valid) return `Not recorded: ${paidCheck.errors.join("; ")}.`;

          const out = await writeTransaction(supabase, userId, {
            address, clientName, side, closeDate, commissionPaidDate, salePrice, commissionPct, gciOverride, notes,
          });
          if (!out.ok) return `Failed to record transaction: ${out.message}`;

          const gciStr = previewGCI ? ` GCI: $${previewGCI.toLocaleString()}.` : ".";
          const paidStr = commissionPaidDate ? ` Commission paid ${commissionPaidDate}.` : "";
          return `✓ Transaction recorded — ${address} (${clientName}, ${side}) closed ${closeDate}.${gciStr}${paidStr} Your YTD metrics will update on next page refresh.`;
        } catch {
          return unsureWrite("record the transaction");
        }
      },
    }),

    // ── UNARCHIVE CLIENT ───────────────────────────────────────────────────────
    unarchiveClient: tool({
      description: "Restore an archived client back to active status. Use when the agent wants to bring someone back from the archive/Hangar.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID"),
        clientName: z.string().describe("Client name for confirmation message"),
      }),
      execute: async ({ clientId, clientName }) => {
        try {
          const { error } = await supabase
            .from("clients")
            .update({
              archived_at: null,
              archive_reason: null,
              status: "cruising",
              updated_at: new Date().toISOString(),
            })
            .eq("id", clientId)
            .eq("user_id", userId);

          if (error) return `Failed to restore client: ${error.message}`;

          return `✓ ${clientName} has been restored from the archive with status Cruising. You can update their status if needed.`;
        } catch {
          return unsureWrite("restore the client");
        }
      },
    }),

    // ── REMOVE PIPELINE DEAL ─────────────────────────────────────────────────
    removePipelineDeal: tool({
      description: "Delete a potential deal that fell through or was entered by mistake. This permanently removes the potential deal. Always confirm with the agent before calling this tool.",
      inputSchema: z.object({
        dealId: z.string().uuid().describe("The deal UUID from searchPipelineDeals"),
        dealDescription: z.string().describe("Brief description for confirmation (e.g. '44 Main St — John Smith')"),
      }),
      execute: async ({ dealId, dealDescription }) => {
        try {
          const { error } = await supabase
            .from("pipeline_deals")
            .delete()
            .eq("id", dealId)
            .eq("user_id", userId);

          if (error) return `Failed to remove deal: ${error.message}`;

          return `✓ Potential deal removed — ${dealDescription}. This will no longer appear in your pipeline or forecasts.`;
        } catch {
          return unsureWrite("remove the potential deal");
        }
      },
    }),

    // ── UPDATE PIPELINE DEAL DETAILS ─────────────────────────────────────────
    updatePipelineDealDetails: tool({
      description: "Update multiple fields on a potential deal at once — address, client name, side, commission rate, or notes. Only pass the fields that need updating. For stage, probability, close date, or estimated price, use the dedicated tools instead.",
      inputSchema: z.object({
        dealId: z.string().uuid().describe("The deal UUID from searchPipelineDeals"),
        dealDescription: z.string().describe("Brief deal description for confirmation"),
        address: z.string().optional().describe("New property address"),
        clientName: z.string().optional().describe("New client name"),
        clientId: z.string().uuid().optional().describe("Link or relink to a CRM client by their UUID"),
        side: z.enum(TRANSACTION_SIDES).optional().describe("New agent side: buyer, seller, or both"),
        commissionPct: z.number().min(0).max(10).optional().describe("New commission rate as percentage (e.g. 2.5 for 2.5%)"),
        notes: z.string().optional().describe("New deal notes (replaces existing)"),
      }),
      execute: async ({ dealId, dealDescription, ...fields }) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const updates: Record<string, any> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (fields.address !== undefined) { updates.address = fields.address; changed.push(`address → ${fields.address}`); }
          if (fields.clientName !== undefined) { updates.client_name = fields.clientName; changed.push(`client → ${fields.clientName}`); }
          if (fields.clientId !== undefined) { updates.client_id = fields.clientId; changed.push("linked to CRM client"); }
          if (fields.side !== undefined) { updates.side = fields.side; changed.push(`side → ${fields.side}`); }
          if (fields.commissionPct !== undefined) { updates.estimated_commission_pct = fields.commissionPct / 100; changed.push(`commission → ${fields.commissionPct}%`); }
          if (fields.notes !== undefined) { updates.notes = fields.notes; changed.push("notes updated"); }

          if (changed.length === 0) return "No fields to update were provided.";

          const { error } = await supabase
            .from("pipeline_deals")
            .update(updates)
            .eq("id", dealId)
            .eq("user_id", userId);

          if (error) return `Failed to update deal: ${error.message}`;

          return `✓ ${dealDescription} updated: ${changed.join(", ")}.`;
        } catch {
          return unsureWrite("update the potential deal");
        }
      },
    }),

    // ── LINK CLIENT REFERRAL ───────────────────────────────────────────────────
    linkClientReferral: tool({
      description: "Create a referral relationship between two clients. Use this when the agent says 'X was referred by Y' or 'Y referred X to me'. Always search for both clients first to get their IDs. The referrer is the person who made the referral; the referred is the person who became a client because of it.",
      inputSchema: z.object({
        referrerId: z.string().uuid().describe("The UUID of the client who MADE the referral (the referrer)"),
        referrerName: z.string().describe("Name of the referring client"),
        referredId: z.string().uuid().describe("The UUID of the client who WAS REFERRED (the new client)"),
        referredName: z.string().describe("Name of the referred client"),
      }),
      needsApproval: true,
      execute: async ({ referrerId, referrerName, referredId, referredName }) => {
        try {
          // Check for existing relationship to avoid duplicates
          const { data: existing } = await supabase
            .from("client_relationships")
            .select("id")
            .eq("user_id", userId)
            .or(
              `and(client_id_a.eq.${referrerId},client_id_b.eq.${referredId}),and(client_id_a.eq.${referredId},client_id_b.eq.${referrerId})`,
            )
            .limit(1);

          if (existing && existing.length > 0) {
            return `${referrerName} and ${referredName} already have a relationship linked. No changes made.`;
          }

          // Store directionally: A = referrer, B = referred
          const { error } = await supabase
            .from("client_relationships")
            .insert({
              user_id: userId,
              client_id_a: referrerId,
              client_id_b: referredId,
              relationship_type: "referrer",
            });

          if (error) return `Failed to link referral: ${error.message}`;

          return `✓ Referral linked — ${referrerName} referred ${referredName} to you. This will show on both client profiles.`;
        } catch {
          return unsureWrite("link the referral");
        }
      },
    }),

    // ── UPDATE PIPELINE DEAL VALUE (confirm required) ─────────────────────────
    updatePipelineDealValue: tool({
      description: "Update the estimated sale price of a potential deal. Gated by the approval card — just call the tool when the agent describes a price change.",
      inputSchema: z.object({
        dealId: z.string().uuid().describe("The deal UUID from searchPipelineDeals"),
        dealDescription: z.string().describe("Brief deal description for the approval card"),
        estimatedPrice: z.number().positive().describe("New estimated sale price in dollars"),
      }),
      needsApproval: true,
      execute: async ({ dealId, dealDescription, estimatedPrice }) => {
        try {
          const { error } = await supabase
            .from("pipeline_deals")
            .update({ estimated_price: estimatedPrice, updated_at: new Date().toISOString() })
            .eq("id", dealId)
            .eq("user_id", userId);

          if (error) return `Failed to update deal value: ${error.message}`;

          return `✓ ${dealDescription} estimated price updated to $${estimatedPrice.toLocaleString()}.`;
        } catch {
          return unsureWrite("update the potential deal value");
        }
      },
    }),

    // ── CREATE CONTACT TASK ─────────────────────────────────────────────────
    createContactTask: tool({
      description: "Add an item to the agent's Checklist (/checklist): a follow-up with a client ('remind me to call X next week', 'I need to follow up with X about Y') or a general to-do with no client ('email the insurance broker Friday'). Items show on the Checklist page, the client's profile and the dashboard, with a due date and priority. For a client, look up clientId with searchClients first. For 'contact X' items use the title 'Contact <name>'.",
      inputSchema: z.object({
        clientId: z.string().uuid().optional().describe("The client UUID from searchClients. Omit for a general to-do."),
        clientName: z.string().optional().describe("Client name for the confirmation message. Omit for a general to-do."),
        title: z.string().describe("Task title (e.g. 'Follow up on pre-approval', 'Send listing docs')"),
        dueDate: z.string().describe("Due date in YYYY-MM-DD format"),
        priority: z.enum(["low", "normal", "high"]).default("normal").describe("Task priority"),
        notes: z.string().optional().describe("Additional task notes"),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, title, dueDate, priority, notes }) => {
        try {
          const out = await writeContactTask(supabase, userId, { clientId, clientName, title, dueDate, priority: priority ?? "normal", notes });
          if (!out.ok) return `Failed to create task: ${out.message}`;

          const priorityLabel = priority === "high" ? " (⚡ high priority)" : priority === "low" ? " (low priority)" : "";
          return clientId
            ? `✓ Added to your Checklist for ${clientName ?? "this client"}: "${title}", due ${dueDate}${priorityLabel}. It's on /checklist and their CRM profile.`
            : `✓ Added to your Checklist: "${title}", due ${dueDate}${priorityLabel}. It's on /checklist.`;
        } catch {
          return unsureWrite("create the task");
        }
      },
    }),

    // ── CAPTURE NOTE (read-only: proposes, saves nothing) ────────────────────
    // The same pipeline as the iPhone and web voice buttons (lib/voice/capture.ts):
    // the note is read by the extraction model, names are matched to the
    // agent's clients and deals, dates resolved in Atlantic time, and each
    // item comes back in its write tool's argument shape. The model then
    // calls those write tools; each shows the agent an approval card.
    captureNote: tool({
      description: "Turn a note the agent pastes or dictates (after a call or a showing; a transcript from Apple's call recording or Notes) into proposed writes: activities on the right client, Checklist follow-ups with dates, deal stage or close-date changes, trips, expenses, new clients. Saves NOTHING. It returns each item with the exact args for its write tool (logContactActivity, createContactTask, updatePipelineDealStage, updatePipelineDealCloseDate, createClient; Navigator: logMileage, logExpense, recordTransaction). Call those tools next with those args so the agent approves each one. When a name matches several clients it lists them: ask the agent, never pick the first. Use it for a note with more than one thing in it, or any pasted transcript.",
      inputSchema: z.object({
        transcript: z.string().min(1).max(MAX_TRANSCRIPT_CHARS).describe("The note or transcript, exactly as the agent gave it"),
        clientId: z.string().uuid().optional().describe("Only when the agent says the note is about one client you already found with searchClients"),
      }),
      execute: async ({ transcript, clientId }) => {
        try {
          const proposal = await proposeCapture(supabase, userId, transcript, {
            context: clientId ? { clientId } : undefined,
            feature: "flight-crew-capture-note",
          });
          return formatCaptureForChat(proposal);
        } catch (err) {
          if (err instanceof CaptureParseError) return "Couldn't read that note. Ask the agent to send it again, or log the items one at a time.";
          return "Note capture is unavailable right now. Log the items one at a time with the write tools.";
        }
      },
    }),

    // ── COMPLETE CONTACT TASK ────────────────────────────────────────────────
    completeContactTask: tool({
      description: "Tick off a Checklist item (a contact task). Use when the agent says they've done something that matches an open item, or asks to check one off. If they reached a client (called, texted, emailed, met), log it on the client's profile with logContactActivity first, then call this with reachedVia set. If they tried but couldn't reach them, don't tick it off: log a note with logContactActivity and move the item with updateContactTask instead.",
      inputSchema: z.object({
        taskId: z.string().uuid().describe("The task UUID"),
        taskTitle: z.string().describe("Task title for confirmation message"),
        reachedVia: z.enum(["call", "text", "email", "meeting"]).optional().describe("How they reached the client, when the item was a contact. Omit for anything else."),
      }),
      execute: async ({ taskId, taskTitle, reachedVia }) => {
        try {
          const { error } = await supabase
            .from("contact_tasks")
            .update({ completed_at: new Date().toISOString(), completed_via: reachedVia ?? "done", updated_at: new Date().toISOString() })
            .eq("id", taskId)
            .eq("user_id", userId);

          if (error) return `Failed to complete task: ${error.message}`;

          return `✓ Ticked off your Checklist: "${taskTitle}".`;
        } catch {
          return unsureWrite("complete the task");
        }
      },
    }),

    // ── SEARCH CONTACT TASKS ─────────────────────────────────────────────────
    searchContactTasks: tool({
      description: "Search the agent's Checklist (open contact tasks), optionally for one client. Use this to find item IDs before ticking them off, or to show the agent what's on their list.",
      inputSchema: z.object({
        clientId: z.string().uuid().optional().describe("Filter tasks for a specific client"),
        includeCompleted: z.boolean().default(false).describe("Include completed tasks (default: only open)"),
      }),
      execute: async ({ clientId, includeCompleted }) => {
        try {
          let query = supabase
            .from("contact_tasks")
            .select("id, title, due_date, priority, notes, completed_at, client_id")
            .eq("user_id", userId)
            .order("due_date", { ascending: true })
            .limit(10);

          if (clientId) query = query.eq("client_id", clientId);
          if (!includeCompleted) query = query.is("completed_at", null);

          const { data, error } = await query;

          if (error) return `Task search failed: ${error.message}`;
          if (!data || data.length === 0) return clientId ? "No open tasks for this client." : "No open tasks found. Nice work!";

          return data.map((t: { id: string; title: string; due_date: string; priority: string; notes: string | null; completed_at: string | null }) => {
            const status = t.completed_at ? "✓ done" : `due ${t.due_date}`;
            const pri = t.priority === "high" ? " ⚡" : "";
            return `${t.title}${pri} — ${status} (ID: ${t.id})`;
          }).join("\n");
        } catch {
          return "Task search temporarily unavailable.";
        }
      },
    }),

    // ── LOG MILEAGE ──────────────────────────────────────────────────────────
    logMileage: tool({
      description:
        "Log a business trip in the agent's mileage log (CRA's logbook lists each business trip's date, destination, purpose and km). " +
        "Give km, or the odometer at the start and end of the trip (km are then worked out). With more than one vehicle, name it (vehicleName); otherwise the trip counts for the default vehicle. " +
        "Use this when the agent mentions driving to a showing, listing or client meeting. Logging a trip creates no deduction figure: km × CRA's per-km rate is an employer-allowance benchmark, and the T2125 vehicle deduction is vehicle costs × business use. Gated by the approval card.",
      inputSchema: z.object({
        tripDate: z.string().describe("Trip date in YYYY-MM-DD format — defaults to today"),
        km: z.number().positive().optional().describe("Kilometres driven (one way or round trip, as the agent says). Optional when odometerStart and odometerEnd are given."),
        odometerStart: z.number().nonnegative().optional().describe("Odometer at the start of the trip, in km"),
        odometerEnd: z.number().nonnegative().optional().describe("Odometer at the end of the trip, in km"),
        description: z.string().describe("Where and why (e.g. 'Showing at 44 Main St', 'Client meeting with John Smith')"),
        purpose: z.string().optional().describe("Short purpose, e.g. 'Client showing', 'Open house', 'Board / MLS office'. Defaults to the description."),
        fromLocation: z.string().optional().describe("Starting point (e.g. 'Home office', '100 King St')"),
        toLocation: z.string().optional().describe("Destination (e.g. '44 Main Street, Saint John')"),
        vehicleName: z.string().optional().describe("Which vehicle, by name, when the agent has more than one"),
      }),
      needsApproval: true,
      execute: async ({ tripDate, km, odometerStart, odometerEnd, description, purpose, fromLocation, toLocation, vehicleName }) => {
        try {
          // Core writer (record-writers, the one the voice capture and the
          // phone replay use): km from the odometer when only the readings
          // are given, the vehicle checked as the agent's own.
          const vehicle = await resolveVehicle(vehicleName);
          if (vehicle && "error" in vehicle) return vehicle.error;
          const out = await writeMileage(supabase, userId, {
            tripDate,
            km: km ?? 0,
            description,
            fromLocation,
            toLocation,
            purpose,
            odometerStart,
            odometerEnd,
            vehicleId: vehicle?.id,
          });
          if (!out.ok) return `Failed to log mileage: ${out.message}`;
          // No dollar figure: km × CRA's per-km rate is an employer-allowance benchmark, not a deduction.
          return `✓ ${out.message.replace(/\.$/, "")} for "${description}"${vehicle ? ` (${vehicle.name})` : ""}. View all trips at /expenses?tab=mileage.`;
        } catch {
          return unsureWrite("log the mileage");
        }
      },
    }),

    // ── VEHICLE LOGBOOK: status ──────────────────────────────────────────────
    logbookStatus: tool({
      description:
        "The agent's CRA vehicle logbook: vehicles, base-year and sample periods with progress (\"Base year: 4 of 12 months logged\"), odometer readings due, and the year's vehicle business-use share with how it was worked out (full logbook, CRA's simplified method with its 10% test, or the declared Settings %). " +
        "Use when the agent asks about their logbook, vehicle business use, what odometer readings are due, or how the vehicle % on their T2125 was worked out. Information only.",
      inputSchema: z.object({
        year: z.number().int().optional().describe("Tax year (default: this year)"),
      }),
      execute: async ({ year }) => {
        try {
          const y = year ?? atlanticYear();
          const [{ data: settings }, rows] = await Promise.all([
            supabase.from("user_settings").select("gst_hst_registered, vehicle_business_use_pct, home_office_business_use_pct").eq("user_id", userId).maybeSingle(),
            loadLogbookRows(supabase, userId, y),
          ]);
          const use = vehicleBusinessUseFor(settings, rows, y, atlanticISODate());
          const pct = (p: number) => `${Math.round(p * 1000) / 10}%`;
          const lines: string[] = [];
          lines.push(`Vehicle business use for ${y}: ${use.label}.`);
          if (use.method === "declared") lines.push(`Declared setting: ${pct(use.declaredPct)} (Settings). The logbook gives a figure for a year once a base year running January to December of that year, or a sample period in that year after a finished base year, is complete.`);
          if (use.tenPercentTest) {
            const t = use.tenPercentTest;
            lines.push(`CRA's formula: ${SIMPLIFIED_LOGBOOK_FORMULA}. Here: (${pct(t.samplePct)} ÷ ${pct(t.baseSamePeriodPct)}) × ${pct(t.baseAnnualPct)} = ${pct(t.calculatedPct)}; CRA's range for this base year is ${pct(Math.max(0, t.lowerPct))} to ${pct(Math.min(1, t.upperPct))}, so it is ${t.passed ? "inside" : "outside"} the range.`);
          }
          if (rows.vehicles.length === 0) lines.push("Vehicles: none yet (starting a logbook period adds \"My vehicle\"; trips logged so far count for it).");
          else lines.push(`Vehicles: ${rows.vehicles.map((v) => `${v.name}${v.is_active ? "" : " (inactive)"}`).join(", ")}.`);
          if (use.vehicles.length > 1) {
            for (const v of use.vehicles) lines.push(`- ${v.vehicleName}: ${v.pct != null ? `${pct(v.pct)} (${v.method})` : `no figure (${v.reason})`}`);
          }
          if (use.progress.length) lines.push(`Logbook periods: ${use.progress.map((p) => p.label).join("; ")}.`);
          else lines.push("Logbook periods: none.");
          if (use.readingsDue.length) {
            lines.push("Odometer readings due:");
            for (const d of use.readingsDue) lines.push(`- ${d.label} (${d.vehicleName}; kind ${d.kind}, period ${d.periodId}${d.kind === "month_end" ? `, date ${d.date}` : ""})`);
          }
          for (const n of use.notes) lines.push(`Note: ${n}`);
          lines.push(`CRA's rule: ${SIMPLIFIED_LOGBOOK_RULE} ${SIMPLIFIED_LOGBOOK_RANGE_RULE} Source: ${CRA_MOTOR_VEHICLE_SOURCES.records.url}`);
          lines.push(CANONICAL_TAX_DISCLAIMER_SHORT);
          return lines.join("\n");
        } catch (err) {
          console.error("[tool/logbookStatus] error:", err);
          return "The logbook could not be read right now.";
        }
      },
    }),

    // ── VEHICLE LOGBOOK: start a period ──────────────────────────────────────
    startLogbookPeriod: tool({
      description:
        "Start a CRA logbook period the agent asks for: a 12-month base year (kind 'base') or a later 3-month sample period (kind 'sample'), from the 1st of a month, optionally with the odometer at the start. " +
        "Per CRA, a full logbook for one complete year establishes a base year, and a three-month sample in a later year is compared with the same months of it. Never suggest which kind or when to start; act on the agent's request only. Gated by the approval card.",
      inputSchema: z.object({
        kind: z.enum(["base", "sample"]).describe("'base' = 12-month base year; 'sample' = 3-month sample period after a base year"),
        startDate: z.string().describe("First day of the period, YYYY-MM-DD, on the 1st of a month (e.g. 2026-11-01)"),
        odometerStart: z.number().nonnegative().optional().describe("Odometer as the period begins, in km, when the agent gives it"),
        vehicleName: z.string().optional().describe("Which vehicle, by name, when the agent has more than one"),
      }),
      needsApproval: true,
      execute: async ({ kind, startDate, odometerStart, vehicleName }) => {
        try {
          const vehicle = await resolveVehicle(vehicleName);
          if (vehicle && "error" in vehicle) return vehicle.error;
          const r = await startLogbookPeriodWrite(supabase, userId, {
            vehicleId: vehicle?.id ?? null,
            kind,
            startDate,
            odometerStart: odometerStart ?? null,
          });
          if (!r.ok) return `The logbook period was not started: ${r.error}`;
          const p = r.value;
          return `✓ ${p.kind === "base" ? "Base year" : "Sample period"} started: ${logbookDateLabel(p.start_date)} to ${logbookDateLabel(p.end_date)}${vehicle ? ` (${vehicle.name})` : ""}.` +
            (p.odometer_start == null ? " The odometer at the start is not recorded yet." : "") +
            " Readings and progress: /expenses?tab=mileage.";
        } catch {
          return unsureWrite("start the logbook period");
        }
      },
    }),

    // ── VEHICLE LOGBOOK: an odometer reading ─────────────────────────────────
    recordOdometerReading: tool({
      description:
        "Record an odometer reading the agent reads out, for a reading logbookStatus lists as due: a logbook period's start ('period_start') or end ('period_end'), or a base year's month end ('month_end', with the date). Call logbookStatus first for the period id and date. Gated by the approval card.",
      inputSchema: z.object({
        kind: z.enum(["period_start", "month_end", "period_end"]),
        km: z.number().nonnegative().describe("The odometer reading, in km"),
        periodId: z.string().uuid().optional().describe("The logbook period (period_start / period_end), from logbookStatus"),
        date: z.string().optional().describe("month_end only: the last day of the month, YYYY-MM-DD"),
        vehicleName: z.string().optional().describe("Which vehicle, by name, when the agent has more than one"),
      }),
      needsApproval: true,
      execute: async ({ kind, km, periodId, date, vehicleName }) => {
        try {
          let vehicleId: string | null = null;
          if (periodId) {
            const { data } = await supabase.from("vehicle_logbook_periods").select("vehicle_id").eq("id", periodId).eq("user_id", userId).maybeSingle();
            vehicleId = (data as { vehicle_id: string } | null)?.vehicle_id ?? null;
          }
          if (!vehicleId) {
            const vehicle = await resolveVehicle(vehicleName);
            if (vehicle && "error" in vehicle) return vehicle.error;
            vehicleId = vehicle?.id ?? null;
          }
          if (!vehicleId) return "There is no vehicle to record a reading for. A logbook period has to be started first (startLogbookPeriod).";
          const r = await recordOdometerReadingWrite(supabase, userId, { kind, vehicleId, periodId: periodId ?? null, date: date ?? null, km });
          if (!r.ok) return `The reading was not saved: ${r.error}`;
          return `✓ Odometer ${km} km recorded.`;
        } catch {
          return unsureWrite("save the odometer reading");
        }
      },
    }),

    // ── UPDATE CLIENT TAGS ───────────────────────────────────────────────────
    updateClientTags: tool({
      description: "Add or remove tags on a client's profile. Tags help organize clients (e.g. 'VIP', 'Investor', 'First-Time Buyer', 'Referral Source'). Use mode 'add' to add tags or 'remove' to remove them.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        tags: z.array(z.string()).describe("Array of tag strings to add or remove"),
        mode: z.enum(["add", "remove"]).describe("'add' adds new tags, 'remove' removes specified tags"),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, tags, mode }) => {
        try {
          // Fetch existing tags
          const { data: existing } = await supabase
            .from("clients")
            .select("tags")
            .eq("id", clientId)
            .eq("user_id", userId)
            .single();

          const currentTags: string[] = existing?.tags ?? [];

          let newTags: string[];
          if (mode === "add") {
            const tagSet = new Set([...currentTags, ...tags]);
            newTags = Array.from(tagSet);
          } else {
            const removeSet = new Set(tags.map(t => t.toLowerCase()));
            newTags = currentTags.filter(t => !removeSet.has(t.toLowerCase()));
          }

          const { error } = await supabase
            .from("clients")
            .update({ tags: newTags, updated_at: new Date().toISOString() })
            .eq("id", clientId)
            .eq("user_id", userId);

          if (error) return `Failed to update tags: ${error.message}`;

          const action = mode === "add" ? "added to" : "removed from";
          return `✓ Tags ${action} ${clientName}: ${tags.join(", ")}. Current tags: ${newTags.length > 0 ? newTags.join(", ") : "none"}.`;
        } catch {
          return unsureWrite("update the client tags");
        }
      },
    }),

    // ── UPDATE USER SETTINGS ─────────────────────────────────────────────────
    updateUserSettings: tool({
      description: "Update the agent's business settings. Use this when the agent mentions changing their commission split, province, brokerage, or other settings. Only pass the fields that need updating.",
      inputSchema: z.object({
        commissionSplit: z.enum(["p70_30", "p75_25", "p80_20", "p85_15", "p90_10", "p95_5", "p100_0"]).optional().describe("Commission split preset (e.g. p80_20 = 80% agent / 20% brokerage)"),
        brokerageName: z.string().optional().describe("Brokerage/office name"),
        province: z.enum(["AB", "BC", "MB", "NB", "NL", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT"]).optional().describe("Agent's province code"),
        goalGCI: z.number().positive().optional().describe("This calendar year's GCI goal in dollars. For a different year, use updateGCIGoal with `year`."),
        goalTransactions: z.number().positive().optional().describe("Annual transaction count goal"),
        cashReserve: z.number().min(0).optional().describe("Manual cash reserve amount in dollars"),
        monthlyBrokerageFee: z.number().min(0).optional().describe("Monthly desk/brokerage fee in dollars"),
      }),
      execute: async ({ commissionSplit, brokerageName, province, goalGCI, goalTransactions, cashReserve, monthlyBrokerageFee }) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const updates: Record<string, any> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (commissionSplit) {
            // REAL-plan gate: a static preset is meaningless under the REAL
            // waterfall and silently changing it would only affect pre-join
            // legacy deals — confusing. Direct the user to Settings instead.
            const { data: planRow } = await supabase
              .from("user_settings")
              .select("comp_plan")
              .eq("user_id", userId)
              .maybeSingle();
            if (planRow?.comp_plan === "real") {
              return "This account is on the REAL Brokerage plan, so the commission split is managed in Settings → Commission & Brokerage (cap tier, pre/post-cap splits, and fees) rather than as a single preset. No changes were made.";
            }
            updates.split_preset = commissionSplit; changed.push(`commission split → ${commissionSplit.replace("p", "").replace("_", "/")}`);
          }
          if (brokerageName) { updates.brokerage_name = brokerageName; changed.push(`brokerage → ${brokerageName}`); }
          if (province) { updates.province = province; changed.push(`province → ${province}`); }
          if (goalGCI !== undefined) { updates.goal_gci = goalGCI; changed.push(`GCI goal → $${goalGCI.toLocaleString()}`); }
          if (goalTransactions !== undefined) { updates.goal_transactions = goalTransactions; changed.push(`transaction goal → ${goalTransactions}`); }
          if (cashReserve !== undefined) { updates.cash_reserve = cashReserve; changed.push(`cash reserve → $${cashReserve.toLocaleString()}`); }
          if (monthlyBrokerageFee !== undefined) { updates.monthly_brokerage_fee = monthlyBrokerageFee; changed.push(`brokerage fee → $${monthlyBrokerageFee.toLocaleString()}/mo`); }

          if (changed.length === 0) return "No settings to update were provided.";

          const { error } = await supabase
            .from("user_settings")
            .update(updates)
            .eq("user_id", userId);

          if (error) return `Failed to update settings: ${error.message}`;

          return `✓ Settings updated: ${changed.join(", ")}. Your dashboard and projections will reflect these changes on refresh.`;
        } catch {
          return unsureWrite("update the settings");
        }
      },
    }),

    // ── GET CLIENT SUMMARY (read-only power tool) ─────────────────────────
    getClientSummary: tool({
      description: "Get a comprehensive summary of a client — their profile details, recent activities, open tasks, potential deals, relationships, and deal history. Use this when the agent says 'tell me about [name]' or 'what do we know about [name]'. Always searchClients first to get the ID.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for the summary header"),
      }),
      execute: async ({ clientId, clientName }) => {
        try {
          // Parallel queries for all client data
          const [clientRes, activitiesRes, tasksRes, dealsRes, relationshipsRes, transactionsRes] = await Promise.all([
            supabase.from("clients").select("name, status, email, phone, city, buyer_target_area, tags, notes, lead_source, timeframe, property_interest, property_interest_type, preferred_contact, buyer_pre_approved, buyer_pre_approval_amount, last_contact_at, created_at").eq("id", clientId).eq("user_id", userId).single(),
            supabase.from("contact_activities").select("type, description, activity_date").eq("client_id", clientId).eq("user_id", userId).order("activity_date", { ascending: false }).limit(5),
            supabase.from("contact_tasks").select("title, due_date, priority, completed_at").eq("client_id", clientId).eq("user_id", userId).is("completed_at", null).order("due_date", { ascending: true }).limit(5),
            supabase.from("pipeline_deals").select("address, stage, estimated_price, expected_close_date, side").eq("client_id", clientId).eq("user_id", userId).limit(5),
            supabase.from("client_relationships").select("client_id_a, client_id_b, relationship_type").eq("user_id", userId).or(`client_id_a.eq.${clientId},client_id_b.eq.${clientId}`).limit(5),
            supabase.from("transactions").select("address, date, sale_price, gci_override, side").eq("user_id", userId).ilike("client_name", `%${clientName}%`).limit(5),
          ]);

          const c = clientRes.data;
          if (!c) return `Could not find client data for ${clientName}.`;

          const parts: string[] = [];

          // Profile
          parts.push(`── ${clientName} ──`);
          parts.push(`Status: ${c.status} | Since: ${new Date(c.created_at).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE })}`);
          if (c.email) parts.push(`Email: ${c.email}`);
          if (c.phone) parts.push(`Phone: ${c.phone}`);
          if (c.city) parts.push(`Home City: ${c.city}`);
          if (c.buyer_target_area) parts.push(`Search Area: ${c.buyer_target_area}`);
          if (c.lead_source) parts.push(`Lead Source: ${c.lead_source}`);
          if (c.tags?.length) parts.push(`Tags: ${c.tags.join(", ")}`);
          if (c.property_interest) parts.push(`${c.property_interest_type === "listing" ? "Listing Price" : "Budget"}: $${Number(c.property_interest).toLocaleString()}`);
          if (c.timeframe) parts.push(`Timeframe: ${c.timeframe.replace(/_/g, " ")}`);
          if (c.preferred_contact) parts.push(`Preferred Contact: ${c.preferred_contact}`);
          if (c.buyer_pre_approved) parts.push(`Pre-Approved: $${Number(c.buyer_pre_approval_amount ?? 0).toLocaleString()}`);
          if (c.last_contact_at) parts.push(`Last Contact: ${new Date(c.last_contact_at).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE })}`);
          if (c.notes) parts.push(`Notes: ${c.notes.slice(0, 200)}${c.notes.length > 200 ? "..." : ""}`);

          // CASL consent (core consentStatus, the drafters' rule)
          const consent = await readClientConsent(supabase, userId, clientId);
          if (consent.ok) {
            const st = consentStatus({ ...consent.inputs, today: atlanticISODate() });
            parts.push(`CASL consent: Email ${consentStateLabel(st.email)}; Texts ${consentStateLabel(st.sms)}.`);
          } else {
            parts.push("CASL consent: couldn't be read just now.");
          }

          // Recent activities
          const activities = activitiesRes.data ?? [];
          if (activities.length > 0) {
            parts.push(`\nRecent Activity (${activities.length}):`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            activities.forEach((a: any) => parts.push(`  ${a.type} on ${new Date(a.activity_date).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE })} — ${a.description}`));
          } else {
            parts.push("\nNo recent activity logged.");
          }

          // Open tasks
          const tasks = tasksRes.data ?? [];
          if (tasks.length > 0) {
            parts.push(`\nOpen Tasks (${tasks.length}):`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            tasks.forEach((t: any) => parts.push(`  "${t.title}", due ${t.due_date}${t.priority === "high" ? " ⚡" : ""}`));
          }

          // Potential deals
          const deals = dealsRes.data ?? [];
          if (deals.length > 0) {
            parts.push(`\nPotential Deals (${deals.length}):`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            deals.forEach((d: any) => parts.push(`  ${d.address} — ${d.side} side, ${d.stage} stage, $${Number(d.estimated_price).toLocaleString()}${d.expected_close_date ? `, close: ${d.expected_close_date}` : ""}`));
          }

          // Transaction history
          const txs = transactionsRes.data ?? [];
          if (txs.length > 0) {
            parts.push(`\nDeal History (${txs.length}):`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            txs.forEach((t: any) => parts.push(`  ${t.address} — ${t.side} side, $${Number(t.sale_price).toLocaleString()}, closed ${t.date}`));
          }

          // Relationships
          const rels = relationshipsRes.data ?? [];
          if (rels.length > 0) {
            parts.push(`\nRelationships (${rels.length}):`);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            rels.forEach((r: any) => {
              const isA = r.client_id_a === clientId;
              const otherId = isA ? r.client_id_b : r.client_id_a;
              if (r.relationship_type === "referrer") {
                parts.push(`  ${isA ? "Referred" : "Referred by"} client ${otherId}`);
              } else {
                parts.push(`  ${r.relationship_type} — client ${otherId}`);
              }
            });
          }

          return parts.join("\n");
        } catch {
          return "Failed to load client summary. Please try again.";
        }
      },
    }),

    // ── GET UPCOMING AGENDA (read-only power tool) ──────────────────────────
    getUpcomingAgenda: tool({
      description: "Get the agent's upcoming agenda — open tasks, pending outreach, and stale clients needing attention. Use this when the agent says 'what's on my plate?', 'what should I focus on?', 'what do I have coming up?', or 'what's my agenda?'",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const todayStr = atlanticISODate();
          const weekAhead = addDaysISO(todayStr, 7);

          const [tasksRes, outreachRes, staleRes] = await Promise.all([
            // Every open item: the headings state counts. The lists below stop at AGENDA_TASKS_LISTED.
            fetchAllRows<{ title: string; due_date: string; priority: string; client_id: string | null }>((from, to) =>
              supabase.from("contact_tasks").select("title, due_date, priority, client_id").eq("user_id", userId).is("completed_at", null).order("due_date", { ascending: true }).order("id").range(from, to)),
            supabase.from("outreach_queue").select("client_id, opportunity_type, status, ai_subject, trigger_date").eq("user_id", userId).in("status", ["draft", "ready"]).order("trigger_date", { ascending: true }).limit(10),
            supabase.from("clients").select("name, status, last_contact_at").eq("user_id", userId).is("archived_at", null).in("status", ["boarding", "scheduled", "in_flight"]).lt("last_contact_at", new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()).limit(10),
          ]);

          const parts: string[] = ["── Your Agenda ──"];

          // Tasks
          const tasks = tasksRes.data;
          const overdue = tasks.filter(t => t.due_date < todayStr);
          const thisWeek = tasks.filter(t => t.due_date >= todayStr && t.due_date <= weekAhead);
          const later = tasks.filter(t => t.due_date > weekAhead);
          const AGENDA_TASKS_LISTED = 10;
          const moreOnChecklist = (shown: readonly unknown[]) => {
            if (shown.length > AGENDA_TASKS_LISTED) parts.push(`  and ${shown.length - AGENDA_TASKS_LISTED} more on the Checklist (/checklist)`);
          };

          if (overdue.length > 0) {
            parts.push(`\n⚠ OVERDUE TASKS (${overdue.length}):`);
            overdue.slice(0, AGENDA_TASKS_LISTED).forEach(t => parts.push(`  "${t.title}", was due ${t.due_date}${t.priority === "high" ? " ⚡" : ""}`));
            moreOnChecklist(overdue);
          }
          if (thisWeek.length > 0) {
            parts.push(`\nThis Week (${thisWeek.length} tasks):`);
            thisWeek.slice(0, AGENDA_TASKS_LISTED).forEach(t => parts.push(`  "${t.title}", due ${t.due_date}${t.priority === "high" ? " ⚡" : ""}`));
            moreOnChecklist(thisWeek);
          }
          if (later.length > 0) {
            parts.push(`\nUpcoming (${later.length} tasks):`);
            later.slice(0, AGENDA_TASKS_LISTED).forEach(t => parts.push(`  "${t.title}", due ${t.due_date}`));
            moreOnChecklist(later);
          }
          if (tasks.length === 0) parts.push(tasksRes.error ? "\nThe Checklist didn't load." : "\n✓ No open tasks.");

          // Outreach
          const outreach = (outreachRes.data ?? []) as { opportunity_type: string; status: string; ai_subject: string | null; trigger_date: string }[];
          if (outreach.length > 0) {
            parts.push(`\nPending Outreach (${outreach.length}):`);
            outreach.forEach(o => {
              const type = o.opportunity_type.replace(/_/g, " ");
              parts.push(`  ${type} — ${o.status}${o.ai_subject ? `: "${o.ai_subject}"` : ""} (${o.trigger_date})`);
            });
            parts.push(`Review and send in **Flight Control** (/flight-control).`);
          }

          // Stale clients
          const stale = (staleRes.data ?? []) as { name: string; status: string; last_contact_at: string }[];
          if (stale.length > 0) {
            parts.push(`\nStale Clients (${stale.length} — no contact in 14+ days):`);
            stale.forEach(c => {
              const days = Math.floor((Date.now() - new Date(c.last_contact_at).getTime()) / (24 * 60 * 60 * 1000));
              parts.push(`  ${c.name} — ${days} days since last contact (${c.status})`);
            });
          }

          if (tasks.length === 0 && outreach.length === 0 && stale.length === 0) {
            // An empty list from a failed read proves nothing.
            if (tasksRes.error || outreachRes.error || staleRes.error) return "Failed to load agenda. Please try again.";
            return "No overdue tasks, pending outreach or stale clients today. This covers client follow-ups only, not how the year is tracking against the goal.";
          }

          return parts.join("\n");
        } catch {
          return "Failed to load agenda. Please try again.";
        }
      },
    }),

    // ── AI ACTIVITY: what Flight Crew changed, and undo (migration 00182) ───
    getAIActivity: tool({
      description: "What Flight Crew changed in the agent's records (each change with its time, whether Undo is available, and its toolCallId) and which AI calls ran (count, failures, estimated cost by feature). Use when the agent asks 'what did you change today?', 'did that save?', 'what has the AI done?', 'how much is the AI costing?', or before undoAIChange to find the change. Read-only.",
      inputSchema: z.object({
        period: z.enum(["today", "7d", "30d"]).default("today").describe("today (Atlantic time), the last 7 days, or the last 30 days"),
      }),
      execute: async ({ period }) => {
        try {
          const p = period ?? "today";
          const [snap, failures] = await Promise.all([
            loadAIActivity(supabase, userId, { since: aiActivitySince(p), writeLimit: 200, recentRuns: 0 }),
            countAIFailures(supabase, userId),
          ]);
          return aiActivityReport(snap, failures, { periodLabel: aiActivityPeriodLabel(p) });
        } catch {
          return "Couldn't load AI activity right now. The AI activity page (/ai-activity) lists it too.";
        }
      },
    }),

    undoAIChange: tool({
      description: "Undo one change Flight Crew made: puts back the records one earlier tool call wrote, all together or not at all. Get the toolCallId from getAIActivity first. The approval card shows the agent the change that toolCallId names, built from the record of changes, so pick the right one. Refuses, with the reason, when a record was changed since, something new is linked to a record it created, or the change is over 30 days old.",
      inputSchema: z.object({
        toolCallId: z.string().min(1).max(120).describe("The change's toolCallId from getAIActivity"),
      }),
      needsApproval: true,
      execute: async (input) => {
        try {
          // The card the agent approved was built from the ledger and carries
          // that action's fingerprint (lib/ai/undo-approval.ts). Without it,
          // or if the action changed since, nothing is undone.
          const shown = (input as Record<string, unknown>)[UNDO_FINGERPRINT_ARG];
          if (typeof shown !== "string" || !shown) {
            return "Nothing was undone: approve the undo from its card in Flight Crew chat, or use Undo on the AI activity page (/ai-activity).";
          }
          const result = await undoAIAction(supabase, userId, input.toolCallId, { expected: shown });
          return result.ok ? `✓ ${result.message}` : result.message;
        } catch {
          return "Couldn't undo that change. Try again from the AI activity page (/ai-activity).";
        }
      },
    }),

    // ── CREATE RECURRING EXPENSE ─────────────────────────────────────────────
    createRecurringExpense: tool({
      description: `Set up a recurring monthly business expense. Use when the agent says 'I pay $X/month for...' or 'set up a recurring expense for...'. ${EXPENSE_ITEM_KEY_GUIDE} Home bills that change from month to month are logged one at a time with logExpense, not as a recurring expense.`,
      inputSchema: z.object({
        name: z.string().describe("Business or vendor name (e.g. 'Canva', 'Rogers', 'Desjardins Insurance')"),
        amount: z.number().positive().describe("Amount charged each month in dollars, GST/HST included"),
        hstAmount: z.number().min(0).optional().describe(RECURRING_HST_AMOUNT_HINT),
        categoryKey: z.enum(EXPENSE_ITEM_KEYS).describe("Expense item key"),
        dayOfMonth: z.number().int().min(1).max(28).default(1).describe("Day of month the expense recurs (1-28)"),
        notes: z.string().optional().describe("Optional notes"),
      }),
      needsApproval: true,
      execute: async ({ name, amount, hstAmount, categoryKey, dayOfMonth, notes }) => {
        if (hstAmount !== undefined && hstAmount > amount) {
          return `GST/HST of $${hstAmount.toFixed(2)} is more than the $${amount.toFixed(2)} charge, so nothing was created. Confirm the two amounts with the agent.`;
        }
        const hasHst = hstAmount !== undefined && hstAmount > 0;
        const taxNote = hasHst ? `, including $${hstAmount.toFixed(2)} GST/HST` : "";

        try {
          const { error } = await supabase
            .from("recurring_expenses")
            .insert({
              user_id: userId,
              name,
              amount,
              // Only what the agent stated. With none stated no ITC is
              // counted on this expense; GST/HST is never inferred from a
              // rate. A stated $0 leaves the box off: the web form works an
              // amount out from the province rate for a row with it on and $0.
              hst_included: hasHst,
              hst_amount: hasHst ? hstAmount : 0,
              category_key: categoryKey,
              day_of_month: dayOfMonth,
              is_active: true,
              notes: notes ?? null,
            });

          if (error) return `Failed to create recurring expense: ${error.message}`;
        } catch {
          return unsureWrite("create the recurring expense");
        }

        // The recurring expense is saved: nothing below may report a failure,
        // or the model creates it a second time.
        const taxCtx = hstAmount === undefined ? await getExpenseTaxCtx().catch(() => null) : null;
        const itcNote = taxCtx?.gstHstRegistered
          ? " No GST/HST amount was given, so none is recorded and no input tax credit is counted on this expense. If the bill shows GST/HST, the agent can give the amount and it is added to this entry (searchRecurringExpenses, then updateRecurringExpense with hstAmount), or it can be added in the Recurring Expenses list on the Expenses page."
          : "";
        return `✓ Recurring expense created: $${amount.toLocaleString()}/month for ${name}${taxNote}, recurring on day ${dayOfMonth}. It counts in your expense totals by its schedule, with nothing to confirm each month.${itcNote} Manage recurring expenses in **Expenses** (/expenses) under **Recurring Expenses**.`;
      },
    }),

    // ── SEARCH EXPENSES ──────────────────────────────────────────────────────
    searchExpenses: tool({
      description: "Search for expenses by vendor name to find their ID before deleting or reviewing. Returns matching expenses with IDs.",
      inputSchema: z.object({
        query: z.string().describe("Vendor name or partial name to search for"),
      }),
      execute: async ({ query }) => {
        try {
          const { data, error } = await supabase
            .from("receipt_expenses")
            .select("id, vendor, total_amount, expense_date, category_key")
            .eq("user_id", userId)
            .ilike("vendor", `%${query}%`)
            .order("expense_date", { ascending: false })
            .limit(10);

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return `No expenses found matching "${query}".`;

          return data.map((e: { id: string; vendor: string; total_amount: number; expense_date: string; category_key: string | null }) =>
            `$${Number(e.total_amount).toLocaleString()} at ${e.vendor} on ${e.expense_date} (${receiptCategoryFullLabel(e.category_key)}) — ID: ${e.id}`
          ).join("\n");
        } catch {
          return "Expense search temporarily unavailable.";
        }
      },
    }),

    // ── DELETE EXPENSE ────────────────────────────────────────────────────────
    deleteExpense: tool({
      description: "Delete a receipt expense (e.g., duplicate entry). Always searchExpenses first to find the ID. Gated by the approval card.",
      inputSchema: z.object({
        expenseId: z.string().uuid().describe("The expense UUID from searchExpenses"),
        expenseDescription: z.string().describe("Brief description for the approval card (e.g. '$45 at Shell on 2026-04-10')"),
      }),
      needsApproval: true,
      execute: async ({ expenseId, expenseDescription }) => {
        try {
          const { error } = await supabase
            .from("receipt_expenses")
            .delete()
            .eq("id", expenseId)
            .eq("user_id", userId);

          if (error) return `Failed to delete expense: ${error.message}`;

          return `✓ Expense deleted — ${expenseDescription}. Your YTD expense totals will update on refresh.`;
        } catch {
          return unsureWrite("delete the expense");
        }
      },
    }),

    // ── RECORD REFERRAL ──────────────────────────────────────────────────────
    recordReferral: tool({
      description: "Log a referral — inbound (another agent sent you a client) or outbound (you sent a client to another agent). Use when the agent mentions paying or receiving a referral fee.",
      inputSchema: z.object({
        direction: z.enum(["inbound", "outbound"]).describe("'inbound' = someone referred a client TO you. 'outbound' = you referred a client TO someone else."),
        partnerName: z.string().describe("Name of the referring/receiving agent or brokerage"),
        partnerBrokerage: z.string().optional().describe("Partner's brokerage name"),
        clientName: z.string().describe("Name of the referred client"),
        propertyAddress: z.string().optional().describe("Property address if known"),
        transactionType: z.enum(["buy", "sell", "both"]).optional().describe("Type of transaction"),
        referralFeePct: z.number().min(0).max(100).optional().describe("Referral fee as a percentage of GCI (default 25%)"),
        estimatedValue: z.number().optional().describe("Estimated referral fee amount in dollars"),
        notes: z.string().optional().describe("Optional notes"),
      }),
      needsApproval: true,
      execute: async ({ direction, partnerName, partnerBrokerage, clientName, propertyAddress, transactionType, referralFeePct, estimatedValue, notes }) => {
        const feePct = referralFeePct ?? 25;
        const dirLabel = direction === "inbound" ? "received from" : "sent to";

        try {
          const { error } = await supabase
            .from("referrals")
            .insert({
              user_id: userId,
              direction,
              partner_name: partnerName,
              partner_brokerage: partnerBrokerage ?? null,
              client_name: clientName,
              property_address: propertyAddress ?? null,
              transaction_type: transactionType ?? "buy",
              referral_fee_pct: feePct,
              estimated_value: estimatedValue ?? null,
              status: "active",
              notes: notes ?? null,
              referral_date: atlanticISODate(),
            });

          if (error) return `Failed to record referral: ${error.message}`;

          return `✓ ${direction.charAt(0).toUpperCase() + direction.slice(1)} referral recorded — ${clientName} ${dirLabel} ${partnerName}, ${feePct}% fee. When the deal closes, update the actual fee paid at **Referrals** (/referrals).`;
        } catch {
          return unsureWrite("record the referral");
        }
      },
    }),

    // ── SEARCH OUTREACH QUEUE ────────────────────────────────────────────────
    searchOutreachQueue: tool({
      description: "View pending outreach items in the Flight Control queue. Use when the agent asks 'what outreach do I have pending?' or 'what's in my outreach queue?'",
      inputSchema: z.object({
        status: z.enum(["draft", "ready", "all"]).default("all").describe("Filter by status: draft, ready, or all pending"),
      }),
      execute: async ({ status }) => {
        try {
          let query = supabase
            .from("outreach_queue")
            .select("id, client_id, opportunity_type, channel, status, ai_subject, ai_body, trigger_date")
            .eq("user_id", userId)
            .order("trigger_date", { ascending: true })
            .limit(10);

          if (status && status !== "all") {
            query = query.eq("status", status);
          } else {
            query = query.in("status", ["draft", "ready"]);
          }

          const { data, error } = await query;

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return "No pending outreach items. Your queue is clear!";

          const items = data.map((o: { id: string; opportunity_type: string; channel: string | null; status: string; ai_subject: string | null; ai_body: string | null; trigger_date: string }) => {
            if (o.channel === "sms") {
              // A text (00179): sent from the iPhone app's Flight Control → Texts tab.
              const preview = (o.ai_body ?? "").split("\n")[0]?.slice(0, 60) ?? "";
              return `text (${o.status}, send from the iPhone app) — "${preview}", ${o.trigger_date} — ID: ${o.id}`;
            }
            const type = o.opportunity_type.replace(/_/g, " ");
            return `${type} (${o.status}) — ${o.ai_subject ?? "no subject"}, due ${o.trigger_date} — ID: ${o.id}`;
          });

          return `Pending Outreach (${data.length}):\n${items.join("\n")}\n\nReview and send in **Flight Control** (/flight-control).`;
        } catch {
          return "Outreach queue search temporarily unavailable.";
        }
      },
    }),

    // ── SKIP OUTREACH ITEM ───────────────────────────────────────────────────
    skipOutreachItem: tool({
      description: "Take a pending outreach draft off Flight Control. Always searchOutreachQueue first to find the ID. If the agent already reached the person another way (e.g., 'I texted Dave on his birthday', 'I already called her about that'), pass contactedBy, and contactedOn when it wasn't today: that logs the contact on their history too, so don't also call logContactActivity. Leave contactedBy out to just skip the draft.",
      inputSchema: z.object({
        outreachId: z.string().uuid().describe("The outreach item UUID from searchOutreachQueue"),
        outreachDescription: z.string().describe("Brief description for confirmation"),
        contactedBy: z.enum(["text", "call", "meeting", "email"]).optional().describe("How the agent already reached them; meeting is in person. Only when the agent said so."),
        contactedOn: z.string().optional().describe("The day they were reached, YYYY-MM-DD. Defaults to today."),
      }),
      execute: async ({ outreachId, outreachDescription, contactedBy, contactedOn }) => {
        try {
          const { data: draft, error } = await supabase
            .from("outreach_queue")
            .select("id, client_id, opportunity_type, trigger_date, clients(name)")
            .eq("id", outreachId)
            .eq("user_id", userId)
            .maybeSingle();
          if (error) return `Failed to read the outreach item: ${error.message}`;
          if (!draft) return "That outreach item wasn't found. Search the outreach queue again.";

          if (contactedBy) {
            const today = atlanticISODate();
            const { clients } = draft as unknown as { clients: { name: string } | null };
            const out = await contactedInsteadOfDraft(supabase, userId, draft as unknown as QueuedDraft, {
              how: contactedBy,
              day: contactedOn ?? today,
              clientName: clients?.name ?? "",
              about: outreachDescription,
            }, today);
            return out.ok ? `✓ ${out.message} ${outreachDescription} is off Flight Control.` : out.message;
          }

          const out = await skipQueuedDraft(supabase, userId, draft as unknown as QueuedDraft);
          if (!out.ok) return `Failed to skip outreach: ${out.message}`;

          return `✓ Outreach skipped — ${outreachDescription}. It won't appear in your queue anymore.`;
        } catch {
          return unsureWrite("skip the outreach item");
        }
      },
    }),

    // ── ADD PROPERTY SHOWING ───────────────────────────────────────────────
    addPropertyShowing: tool({
      description: "Log a property showing for a buyer client. Use when the agent says 'I showed [address] to [name]' or 'we viewed [address] today'. Always searchClients first to get the client ID.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The buyer client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation"),
        propertyAddress: z.string().describe("Full property address shown"),
        showingDate: z.string().optional().describe("Showing date YYYY-MM-DD — defaults to today"),
        clientRating: z.number().min(1).max(5).optional().describe("Client's rating of the property (1–5)"),
        listingPrice: z.number().optional().describe("Listing price in dollars"),
        notes: z.string().optional().describe("Notes about the showing (client reaction, condition, etc.)"),
      }),
      execute: async ({ clientId, clientName, propertyAddress, showingDate, clientRating, listingPrice, notes }) => {
        try {
          const dateStr = showingDate ?? atlanticISODate();

          const { error } = await supabase
            .from("property_showings")
            .insert({
              user_id: userId,
              client_id: clientId,
              property_address: propertyAddress,
              showing_date: dateStr,
              client_rating: clientRating ?? null,
              listing_price: listingPrice ?? null,
              notes: notes ?? null,
            });

          if (error) return `Failed to log showing: ${error.message}`;

          // Count total showings for this client
          const { count } = await supabase
            .from("property_showings")
            .select("id", { count: "exact", head: true })
            .eq("client_id", clientId)
            .eq("user_id", userId);

          const ratingStr = clientRating ? ` — rated ${clientRating}/5` : "";
          return `✓ Showing logged for ${clientName} at ${propertyAddress} on ${dateStr}${ratingStr}. ${clientName} has now viewed ${count ?? "?"} properties total. View their showing history in the **CRM** (/crm).`;
        } catch {
          return unsureWrite("log the property showing");
        }
      },
    }),

    // ── ADD LISTING APPOINTMENT ──────────────────────────────────────────────
    addListingAppointment: tool({
      description: "Schedule a listing appointment for a seller client. Use when the agent says 'I have a listing appointment with [name]' or 'listing presentation at [address] on [date]'. Always searchClients first.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The seller client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation"),
        propertyAddress: z.string().describe("Property address"),
        appointmentDate: z.string().describe("Appointment date YYYY-MM-DD"),
        estimatedListPrice: z.number().optional().describe("Agent's estimated list price in dollars"),
        notes: z.string().optional().describe("Notes about the appointment"),
      }),
      execute: async ({ clientId, clientName, propertyAddress, appointmentDate, estimatedListPrice, notes }) => {
        try {
          const { error } = await supabase
            .from("listing_appointments")
            .insert({
              user_id: userId,
              client_id: clientId,
              appointment_date: appointmentDate,
              property_address: propertyAddress,
              estimated_list_price: estimatedListPrice ?? null,
              status: "scheduled",
              notes: notes ?? null,
            });

          if (error) return `Failed to create listing appointment: ${error.message}`;

          const priceStr = estimatedListPrice ? ` (estimated $${estimatedListPrice.toLocaleString()})` : "";
          return `✓ Listing appointment scheduled — ${propertyAddress}${priceStr} with ${clientName} on ${appointmentDate}. Once the listing is secured, create a potential deal from **Pipeline** (/pipeline) to track it through to close.`;
        } catch {
          return unsureWrite("create the listing appointment");
        }
      },
    }),

    // ── ADD CCA ASSET ────────────────────────────────────────────────────────
    addCCAAsset: tool({
      description: "Add a capital cost allowance (CCA) asset for tax depreciation. Use when the agent mentions buying business equipment (laptop, camera, vehicle, etc.). Common CCA classes: Class 8 (office equipment/furniture, 20%), Class 10 (vehicles, 30%), Class 10.1 (passenger vehicles costing more than the year's CRA ceiling, 30%), Class 12 (software/tools <$500, 100%), Class 50 (computers, 55%). The first-year rule (CRA's half-year rule, or the accelerated or, under proposed changes, reaccelerated investment incentive) follows from the acquisition date. Gated by the approval card.",
      inputSchema: z.object({
        description: z.string().describe("Asset description (e.g. 'MacBook Pro 16-inch', '2024 Honda CR-V')"),
        ccaClass: z.number().describe("CRA CCA class number (8, 10, 12, 50, etc.)"),
        classRate: z.number().min(0).max(100).describe("CCA rate as percentage (e.g. 20 for 20%, 55 for 55%)"),
        cost: z.number().positive().describe("Purchase cost in dollars"),
        acquisitionDate: z.string().describe("Purchase date YYYY-MM-DD"),
        businessUsePct: z.number().min(0).max(100).optional().describe("Business use percentage (default 100%)"),
        notes: z.string().optional().describe("Optional notes"),
      }),
      needsApproval: true,
      execute: async ({ description, ccaClass, classRate, cost, acquisitionDate, businessUsePct, notes }) => {
        const bizPct = (businessUsePct ?? 100) / 100;
        const rateDecimal = classRate / 100;
        // CRA's first-year rules (core engines/cca-first-year.ts), the same
        // as the T2125 engine. Changed 2026-10-21: this was × 0.5 for every
        // asset, and every cost was recorded as this year's addition.
        const classHalfYear = CCA_CLASSES.find((c) => c.class === ccaClass)?.halfYear ?? true;
        const acquiredThisYear = acquisitionDate.slice(0, 4) === String(atlanticYear());
        const firstYear = firstYearTreatment({ acquisitionDate, classHalfYear, ccaClass, classRate: rateDecimal });
        const firstYearCCA = acquiredThisYear
          ? ccaForYear({ ucc: cost, netAdditions: cost, factor: firstYear.factor, rate: rateDecimal, businessUsePct: bizPct }).claimed
          : null;

        try {
          const { error } = await supabase
            .from("t2125_cca_assets")
            .insert({
              user_id: userId,
              cca_class: ccaClass,
              class_rate: rateDecimal,
              description,
              acquisition_date: acquisitionDate,
              original_cost: cost,
              business_use_pct: bizPct,
              class_half_year: classHalfYear,
              opening_ucc: 0,
              // Bought this year: the cost is this year's addition. Bought
              // earlier: no addition; the opening UCC goes in on Reports → T2125.
              additions_this_year: acquiredThisYear ? cost : 0,
              notes: notes ?? null,
            });

          if (error) return `Failed to add CCA asset: ${error.message}`;

          const firstYearLine = firstYearCCA !== null
            ? `Estimated first-year CCA: ~$${firstYearCCA.toFixed(0)}. ${ccaFirstYearNote(firstYear)}`
            : `It was bought before this year, so it has no addition this year: enter its opening UCC (last year's closing UCC) on **Reports** (/reports) → T2125 tab.`;
          return `✓ CCA asset added — "${description}", Class ${ccaClass} (${classRate}%), $${cost.toLocaleString()}. ${firstYearLine} The full schedule is on **Reports** (/reports) → T2125 tab.`;
        } catch {
          return unsureWrite("add the CCA asset");
        }
      },
    }),

    // ── LINK CLIENT RELATIONSHIP (non-referral) ─────────────────────────────
    linkClientRelationship: tool({
      description: "Link two clients as a non-referral relationship (spouse, family, colleague, other). For referral relationships, use linkClientReferral instead. Always searchClients first for both clients.",
      inputSchema: z.object({
        clientIdA: z.string().uuid().describe("First client UUID"),
        clientIdB: z.string().uuid().describe("Second client UUID"),
        nameA: z.string().describe("First client name"),
        nameB: z.string().describe("Second client name"),
        relationshipType: z.enum(["spouse", "family", "colleague", "other"]).describe("Relationship type"),
      }),
      execute: async ({ clientIdA, clientIdB, nameA, nameB, relationshipType }) => {
        try {
          // Sort alphabetically for non-referral (bidirectional) relationships
          const [sortedA, sortedB] = clientIdA < clientIdB ? [clientIdA, clientIdB] : [clientIdB, clientIdA];

          // Check for existing
          const { data: existing } = await supabase
            .from("client_relationships")
            .select("id")
            .eq("user_id", userId)
            .eq("client_id_a", sortedA)
            .eq("client_id_b", sortedB)
            .limit(1);

          if (existing && existing.length > 0) {
            return `${nameA} and ${nameB} already have a relationship linked. No changes made.`;
          }

          const { error } = await supabase
            .from("client_relationships")
            .insert({
              user_id: userId,
              client_id_a: sortedA,
              client_id_b: sortedB,
              relationship_type: relationshipType,
            });

          if (error) return `Failed to link relationship: ${error.message}`;

          return `✓ Relationship linked — ${nameA} and ${nameB} (${relationshipType}). This will show on both client profiles in the **CRM** (/crm).`;
        } catch {
          return unsureWrite("link the relationship");
        }
      },
    }),

    // ── UPDATE TRANSACTION ───────────────────────────────────────────────────
    updateTransaction: tool({
      description: "Update details on a closed transaction. Use when the agent says 'change the sale price on that deal', 'update the commission on [address]', 'the commission on [address] was paid on [date]' (commissionPaidDate; null clears it) or 'the brokerage paid me $777 HST on [address]' (commissionHst: the GST/HST their commission statement shows, never worked out from a rate). Gated by the approval card.",
      inputSchema: z.object({
        transactionId: z.string().uuid().describe("The transaction UUID"),
        transactionDescription: z.string().describe("Brief description for the approval card"),
        address: z.string().optional().describe("Updated property address"),
        salePrice: z.number().optional().describe("Updated sale price in dollars"),
        commissionPct: z.number().min(0).max(10).optional().describe("Updated commission rate as percentage"),
        gciOverride: z.number().optional().describe("Updated exact GCI in dollars"),
        closeDate: z.string().optional().describe("Updated close date YYYY-MM-DD"),
        commissionPaidDate: z.string().nullable().optional().describe("Date the commission was received, YYYY-MM-DD, on or after the close date; null clears it"),
        commissionHst: z.number().min(0).nullable().optional().describe("GST/HST the brokerage's commission statement shows it paid the agent on this commission, in dollars (e.g. 777). Only a figure the agent states from the statement, never computed from a rate; null clears it"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      needsApproval: true,
      execute: async ({ transactionId, transactionDescription, address, salePrice, commissionPct, gciOverride, closeDate, commissionPaidDate, commissionHst, notes }) => {
        // Stamp edited_at so a future re-import doesn't stomp this approved correction.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const updates: Record<string, any> = {
          updated_at: new Date().toISOString(),
          edited_at:  new Date().toISOString(),
        };
        const changed: string[] = [];

        if (address !== undefined) { updates.address = address; changed.push(`address → ${address}`); }
        if (salePrice !== undefined) { updates.sale_price = salePrice; changed.push(`sale price → $${salePrice.toLocaleString()}`); }
        if (commissionPct !== undefined) { updates.commission_pct = commissionPct / 100; changed.push(`commission → ${commissionPct}%`); }
        if (gciOverride !== undefined) { updates.gci_override = gciOverride; changed.push(`GCI → $${gciOverride.toLocaleString()}`); }
        if (closeDate !== undefined) { updates.date = closeDate; changed.push(`close date → ${closeDate}`); }
        if (commissionPaidDate !== undefined) {
          updates.commission_paid_date = commissionPaidDate || null;
          changed.push(commissionPaidDate ? `commission paid → ${commissionPaidDate}` : "commission paid date cleared");
        }
        if (commissionHst !== undefined) {
          updates.commission_hst = commissionHst;
          changed.push(commissionHst == null ? "GST/HST paid cleared" : `GST/HST paid (from the statement) → $${commissionHst.toFixed(2)}`);
        }
        if (notes !== undefined) { updates.notes = notes; changed.push("notes updated"); }

        if (changed.length === 0) return "No fields to update were provided.";

        // The statement's HST (new, or the stored one when the commission
        // changes) is checked against the commission the row will have.
        if (commissionHst != null || salePrice !== undefined || commissionPct !== undefined || gciOverride !== undefined) {
          const { data: row } = await supabase
            .from("transactions")
            .select("sale_price, commission_pct, gci_override, team_split_pct, commission_hst")
            .eq("id", transactionId)
            .eq("user_id", userId)
            .maybeSingle();
          if (!row) return "Not updated: transaction not found.";
          const hstToCheck = commissionHst !== undefined ? commissionHst : row.commission_hst == null ? null : Number(row.commission_hst);
          const commission = computeGCI({
            sale_price: salePrice ?? row.sale_price,
            commission_pct: commissionPct !== undefined ? commissionPct / 100 : row.commission_pct,
            gci_override: gciOverride !== undefined ? gciOverride : row.gci_override,
            team_split_pct: row.team_split_pct,
          });
          const hstCheck = validateCommissionHst(hstToCheck, commission);
          if (!hstCheck.valid) return `Not updated: ${hstCheck.errors.join("; ")}.`;
        }

        // A paid date is checked against the closing date the row will have.
        if (commissionPaidDate || closeDate !== undefined) {
          const { data: row } = await supabase
            .from("transactions")
            .select("date, commission_paid_date")
            .eq("id", transactionId)
            .eq("user_id", userId)
            .maybeSingle();
          const paidCheck = validateCommissionPaidDate(
            closeDate ?? row?.date,
            commissionPaidDate !== undefined ? commissionPaidDate : row?.commission_paid_date,
          );
          if (!paidCheck.valid) return `Not updated: ${paidCheck.errors.join("; ")}.`;
        }

        try {
          const { error } = await supabase
            .from("transactions")
            .update(updates)
            .eq("id", transactionId)
            .eq("user_id", userId);

          if (error) return `Failed to update transaction: ${error.message}`;

          return `✓ Transaction updated — ${transactionDescription}: ${changed.join(", ")}. YTD metrics will reflect this on refresh.`;
        } catch {
          return unsureWrite("update the transaction");
        }
      },
    }),

    // ── UPDATE INCOME REPORTING METHOD (confirm required) ─────────────────────
    // user_settings.income_reporting_method (migration 00178). Read through
    // core/engines/tax-year.ts. The agent chooses; the tool states CRA's rule
    // on the change and what the app does with it, never which to pick.
    updateIncomeReportingMethod: tool({
      description: "Set how the agent reports commission income for income tax: 'cash' (the year the commission is paid) or 'accrual' (the year the deal closes). Use only when the agent asks to switch. Never suggest a method. Gated by the approval card.",
      inputSchema: z.object({
        method: z.enum(["accrual", "cash"]).describe("The method the agent chose"),
      }),
      needsApproval: true,
      execute: async ({ method }) => {
        try {
          const { data: row } = await supabase
            .from("user_settings")
            .select("income_reporting_method")
            .eq("user_id", userId)
            .maybeSingle();
          const before = row?.income_reporting_method === "cash" ? "cash" : "accrual";
          if (before === method) {
            return `No change: Settings already show the ${INCOME_REPORTING_METHOD_SETTING.options[method]}.`;
          }

          const { error } = await supabase
            .from("user_settings")
            .update({ income_reporting_method: method, updated_at: new Date().toISOString() })
            .eq("user_id", userId);
          if (error) return `Failed to update the income reporting method: ${error.message}`;

          const craRule = method === "cash"
            ? INCOME_REPORTING_METHOD_RULES.accrualToCash
            : INCOME_REPORTING_METHOD_RULES.cashToAccrual;
          const followUp = method === "cash"
            ? " Deals with no Commission paid date count in the year they closed; the agent can add the date on Transactions → Deals (edit a deal) or ask here."
            : "";
          return `✓ Income reporting method set to ${INCOME_REPORTING_METHOD_SETTING.options[method]} (Settings → Tax Filing). ${incomeReportingMethodHint(method)}${followUp} ${craRule} Verify with an accountant before filing.`;
        } catch {
          return unsureWrite("update the income reporting method");
        }
      },
    }),

    // ── UPDATE GST/HST COMMISSION TIMING (confirm required) ────────────────────
    // user_settings.gst_hst_commission_timing (migration 00187). Read through
    // core/engines/commission-hst-engine.ts. The agent chooses; the tool
    // states CRA's rule, never which date matches their agreement.
    updateGstHstCommissionTiming: tool({
      description: "Set which date places each commission on the agent's GST/HST return card: 'closing' (the closing date) or 'paid' (the Commission paid date, the closing date when blank). Use only when the agent asks to switch. Never suggest one. Gated by the approval card.",
      inputSchema: z.object({
        timing: z.enum(["closing", "paid"]).describe("The date the agent chose"),
      }),
      needsApproval: true,
      execute: async ({ timing }) => {
        try {
          const { data: row } = await supabase
            .from("user_settings")
            .select("gst_hst_commission_timing")
            .eq("user_id", userId)
            .maybeSingle();
          if (gstHstCommissionTiming(row) === timing) {
            return `No change: Settings already place commissions by ${GST_HST_COMMISSION_TIMING_SETTING.options[timing].toLowerCase()}.`;
          }
          const { error } = await supabase
            .from("user_settings")
            .update({ gst_hst_commission_timing: timing, updated_at: new Date().toISOString() })
            .eq("user_id", userId);
          if (error) return `Failed to update the GST/HST setting: ${error.message}`;
          return `✓ GST/HST return set to place each commission by ${GST_HST_COMMISSION_TIMING_SETTING.options[timing].toLowerCase()} (Settings → Tax Filing). ${gstHstCommissionTimingHint(timing)} ${GST_HST_COMMISSION_TIMING_RULE}`;
        } catch {
          return unsureWrite("update the GST/HST setting");
        }
      },
    }),

    // ── DELETE TRANSACTION ────────────────────────────────────────────────────
    deleteTransaction: tool({
      description: "Delete a closed transaction (e.g., duplicate or entered by mistake). This permanently removes it. Gated by the approval card.",
      inputSchema: z.object({
        transactionId: z.string().uuid().describe("The transaction UUID"),
        transactionDescription: z.string().describe("Brief description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ transactionId, transactionDescription }) => {
        try {
          const { error } = await supabase
            .from("transactions")
            .delete()
            .eq("id", transactionId)
            .eq("user_id", userId);

          if (error) return `Failed to delete transaction: ${error.message}`;

          return `✓ Transaction deleted — ${transactionDescription}. Your YTD GCI, pace, and projections will update on refresh.`;
        } catch {
          return unsureWrite("delete the transaction");
        }
      },
    }),

    // ── SEARCH TRANSACTIONS ──────────────────────────────────────────────────
    searchTransactions: tool({
      description: "Search for closed transactions by address or client name. Use this to find transaction IDs before updating or deleting.",
      inputSchema: z.object({
        query: z.string().describe("Property address or client name to search for"),
      }),
      execute: async ({ query }) => {
        try {
          const { data, error } = await supabase
            .from("transactions")
            .select("id, address, client_name, date, commission_paid_date, commission_hst, sale_price, gci_override, side, status")
            .eq("user_id", userId)
            .or(`address.ilike.%${query}%,client_name.ilike.%${query}%`)
            .order("date", { ascending: false })
            .limit(10);

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return `No transactions found matching "${query}".`;

          return data.map((t: { id: string; address: string; client_name: string; date: string; commission_paid_date: string | null; commission_hst: number | string | null; sale_price: number; gci_override: number | null; side: string; status: string }) => {
            const gci = t.gci_override ? `GCI $${Number(t.gci_override).toLocaleString()}` : `$${Number(t.sale_price).toLocaleString()}`;
            const paid = t.commission_paid_date ? `, commission paid ${t.commission_paid_date}` : "";
            const hst = t.commission_hst != null ? `, GST/HST paid per statement $${Number(t.commission_hst).toFixed(2)}` : "";
            return `${t.address} — ${t.client_name} (${t.side}, ${t.status}, ${gci}, closed ${t.date}${paid}${hst}) — ID: ${t.id}`;
          }).join("\n");
        } catch {
          return "Transaction search temporarily unavailable.";
        }
      },
    }),

    // ── DELETE CONTACT ACTIVITY ───────────────────────────────────────────────
    deleteContactActivity: tool({
      description: "Delete a contact activity entry (e.g., duplicate or incorrect log). Use when the agent says 'remove that activity' or 'I logged that by mistake'. Gated by the approval card.",
      inputSchema: z.object({
        activityId: z.string().uuid().describe("The activity UUID"),
        activityDescription: z.string().describe("Brief description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ activityId, activityDescription }) => {
        try {
          const { error } = await supabase
            .from("contact_activities")
            .delete()
            .eq("id", activityId)
            .eq("user_id", userId);

          if (error) return `Failed to delete activity: ${error.message}`;

          return `✓ Activity deleted — ${activityDescription}. Note: the client's last contact date is not automatically adjusted — it reflects the most recent remaining activity.`;
        } catch {
          return unsureWrite("delete the activity");
        }
      },
    }),

    // ── UPDATE: Edit an existing expense ──────────────────────────────────────
    updateExpense: tool({
      description: "Update an existing expense (change amount, GST/HST, vendor, expense item, date, or notes). Use searchExpenses first to find the expense ID. Gated by the approval card.",
      inputSchema: z.object({
        expenseId: z.string().uuid().describe("The expense UUID from searchExpenses"),
        vendor: z.string().optional().describe("Updated vendor name"),
        totalAmount: z.number().optional().describe("Updated total paid, GST/HST included"),
        taxAmount: z.number().min(0).optional().describe(EXPENSE_TAX_AMOUNT_HINT),
        categoryKey: z.enum(EXPENSE_ITEM_KEYS).optional().describe("Updated expense item key (the items are listed in logExpense)"),
        expenseDate: z.string().optional().describe("Updated date (YYYY-MM-DD)"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      needsApproval: true,
      execute: async ({ expenseId, vendor, totalAmount, taxAmount, categoryKey, expenseDate, notes }) => {
        try {
          // Fetch current expense so we can narrate the before/after diff in the result
          const { data: current, error: fetchErr } = await supabase
            .from("receipt_expenses")
            .select("vendor, total_amount, tax_amount, category_key, expense_date, notes")
            .eq("id", expenseId)
            .eq("user_id", userId)
            .single();

          if (fetchErr || !current) return `Expense not found (ID: ${expenseId}). Use searchExpenses to find the correct one.`;

          const currentTax = current.tax_amount == null ? null : Number(current.tax_amount);
          const newTotal = totalAmount ?? Number(current.total_amount);
          const newTax = taxAmount ?? currentTax;
          if (newTax !== null && newTax > newTotal) {
            return `GST/HST of $${newTax.toFixed(2)} is more than the $${newTotal.toFixed(2)} total, so nothing was changed. Confirm the two amounts with the agent.`;
          }

          const changes: string[] = [];
          if (vendor && vendor !== current.vendor) changes.push(`vendor: ${current.vendor} → ${vendor}`);
          if (totalAmount !== undefined && totalAmount !== Number(current.total_amount)) changes.push(`amount: $${current.total_amount} → $${totalAmount}`);
          if (taxAmount !== undefined && taxAmount !== currentTax) changes.push(`GST/HST: ${currentTax === null ? "none recorded" : `$${currentTax.toFixed(2)}`} → $${taxAmount.toFixed(2)}`);
          if (categoryKey && categoryKey !== current.category_key) changes.push(`category: ${receiptCategoryFullLabel(current.category_key)} → ${receiptCategoryFullLabel(categoryKey)}`);
          if (expenseDate && expenseDate !== current.expense_date) changes.push(`date: ${current.expense_date} → ${expenseDate}`);
          if (notes !== undefined && notes !== current.notes) changes.push(`notes updated`);

          if (changes.length === 0) return "No changes detected — the expense already matches what you described.";

          const updateData: Record<string, unknown> = { updated_at: new Date().toISOString() };
          if (vendor) updateData.vendor = vendor;
          if (totalAmount !== undefined) updateData.total_amount = totalAmount;
          if (taxAmount !== undefined) {
            updateData.tax_amount = taxAmount;
            updateData.subtotal = Math.round((newTotal - taxAmount) * 100) / 100;
          }
          if (categoryKey) updateData.category_key = categoryKey;
          if (expenseDate) updateData.expense_date = expenseDate;
          if (notes !== undefined) updateData.notes = notes;

          const { error } = await supabase
            .from("receipt_expenses")
            .update(updateData)
            .eq("id", expenseId)
            .eq("user_id", userId);

          if (error) return `Failed to update expense: ${error.message}`;

          return `✓ Expense updated:\n${changes.join("\n")}\n\nYour YTD expense totals and tax estimates will reflect this change.`;
        } catch {
          return unsureWrite("update the expense");
        }
      },
    }),

    // ── UPDATE: Edit a contact task ───────────────────────────────────────────
    updateContactTask: tool({
      description: "Update an existing contact task — change due date, priority, title, or notes. Use searchContactTasks first to find the task ID.",
      inputSchema: z.object({
        taskId: z.string().uuid().describe("The task UUID from searchContactTasks"),
        title: z.string().optional().describe("Updated task title"),
        dueDate: z.string().optional().describe("Updated due date (YYYY-MM-DD)"),
        priority: z.enum(["low", "normal", "high"]).optional().describe("Updated priority"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      execute: async ({ taskId, title, dueDate, priority, notes }) => {
        try {
          const updateData: Record<string, unknown> = { updated_at: new Date().toISOString() };
          const changes: string[] = [];

          if (title) { updateData.title = title; changes.push(`title → "${title}"`); }
          if (dueDate) { updateData.due_date = dueDate; changes.push(`due date → ${dueDate}`); }
          if (priority) { updateData.priority = priority; changes.push(`priority → ${priority}`); }
          if (notes !== undefined) { updateData.notes = notes; changes.push(`notes updated`); }

          if (changes.length === 0) return "No changes specified. What would you like to update on this task?";

          const { error } = await supabase
            .from("contact_tasks")
            .update(updateData)
            .eq("id", taskId)
            .eq("user_id", userId);

          if (error) return `Failed to update task: ${error.message}`;

          return `✓ Task updated: ${changes.join(", ")}`;
        } catch {
          return unsureWrite("update the task");
        }
      },
    }),

    // ── UPDATE: Set client communication tone ────────────────────────────────
    updateClientTone: tool({
      description: "Set a client's communication tone preference (casual, friendly, professional, or formal). This controls the tone used by Flight Control when generating outreach drafts for this client.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for confirmation message"),
        tone: z.enum(["casual", "friendly", "professional", "formal"]).describe("The communication tone to set"),
      }),
      needsApproval: true,
      execute: async ({ clientId, clientName, tone }) => {
        try {
          const { error } = await supabase
            .from("clients")
            .update({ communication_tone: tone, updated_at: new Date().toISOString() })
            .eq("id", clientId)
            .eq("user_id", userId);

          if (error) return `Failed to update tone: ${error.message}`;

          return `✓ ${clientName}'s communication tone set to **${tone}**. Flight Control will use this tone when generating outreach drafts for them.`;
        } catch {
          return unsureWrite("update the communication tone");
        }
      },
    }),

    // ── UPDATE: Sort people as family, friends or clients ────────────────────
    sortPeople: tool({
      description: `Sort people in the CRM as family, friends, clients or just people they know, up to ${MAX_NAMES_PER_SORT} names at once. Use when the agent says who is family, a friend or a client ("Sam and Pat are old friends"). Give the names as the agent said them; no search first. Family or friend, and client, are separate labels: someone can be family and a client, and setting one never removes the other. Family and friends get a personal check-in once a quarter with no real estate in it. group "known" is for people who are none of those ("just someone I've met", "sells me cars"): no check-ins and no outreach. group "none" takes the family, friend or known label off. Names that match nobody, or more than one person, come back unchanged: relay them.`,
      inputSchema: z.object({
        names: z.array(z.string().min(1).max(120)).min(1).max(MAX_NAMES_PER_SORT).describe("Full names, as the agent gave them"),
        group: z.enum(["family", "friend", "client", "known", "none"]).describe("What they are"),
      }),
      needsApproval: true,
      execute: async ({ names, group }) => {
        try {
          const { data, error } = await fetchAllRows<{ id: string; name: string }>((from, to) => supabase
            .from("clients").select("id, name").eq("user_id", userId).is("archived_at", null).order("id").range(from, to));
          if (error) return "Couldn't read your people right now. Nothing changed.";
          const { ids, unknown, several } = matchNames(names, data ?? []);
          const notDone = [
            unknown.length > 0 ? `Not in the CRM by that name: ${unknown.join(", ")}.` : null,
            several.length > 0 ? `More than one person has this name, so not changed: ${several.join(", ")}.` : null,
          ].filter(Boolean).join(" ");
          if (ids.length === 0) return `Nothing changed. ${notDone}`;
          const res = await labelPeople(supabase, userId, ids,
            group === "client" ? { is_client: true }
              : group === "known" ? { personal_circle: ACQUAINTANCE, is_client: false }
              : { personal_circle: group === "none" ? null : group });
          if (!res.ok) return res.message;
          const n = `${res.ids.length} ${res.ids.length === 1 ? "person" : "people"}`;
          const as = { family: "marked as family", friend: "marked as friends", client: "marked as clients", known: "marked as people you know", none: "back under Not sorted" }[group];
          return `✓ ${n} ${as}. ${notDone}`.trim();
        } catch {
          return unsureWrite("sort those people");
        }
      },
    }),

    // ── SEARCH: Filter clients by status, tag, or tone ───────────────────────
    searchClientsByFilter: tool({
      description: "Search clients by flight status, tag, or communication tone. Use when the user asks 'show me all my VIP clients', 'who is in boarding?', or 'which clients are set to formal tone?'.",
      inputSchema: z.object({
        status: z.enum([...CLIENT_STATUSES]).optional().describe("Filter by flight status"),
        tag: z.string().optional().describe("Filter by tag (e.g., 'VIP', 'Investor', 'First-Time Buyer')"),
        tone: z.enum(["casual", "friendly", "professional", "formal"]).optional().describe("Filter by communication tone"),
        limit: z.number().optional().describe("Max results (default 15)"),
      }),
      execute: async ({ status, tag, tone, limit: maxResults }) => {
        try {
          let query = supabase
            .from("clients")
            .select("id, name, status, communication_tone, tags, last_contact_at")
            .eq("user_id", userId)
            .is("archived_at", null)
            .order("name")
            .limit(maxResults ?? 15);

          if (status) query = query.eq("status", status);
          if (tone) query = query.eq("communication_tone", tone);
          if (tag) query = query.contains("tags", [tag]);

          const { data, error } = await query;

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) {
            const filters = [status && `status=${status}`, tag && `tag=${tag}`, tone && `tone=${tone}`].filter(Boolean).join(", ");
            return `No clients found matching ${filters}.`;
          }

          const header = `Found ${data.length} client${data.length === 1 ? "" : "s"}:`;
          const list = data.map((c: { name: string; status: string; communication_tone: string; tags: string[] | null; last_contact_at: string | null }) =>
            `• ${c.name} — ${c.status}${c.tags?.length ? ` [${c.tags.join(", ")}]` : ""}${c.communication_tone !== "friendly" ? ` (${c.communication_tone} tone)` : ""} — last contact: ${c.last_contact_at ? new Date(c.last_contact_at).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE }) : "never"}`
          ).join("\n");

          return `${header}\n${list}`;
        } catch {
          return "Client search temporarily unavailable.";
        }
      },
    }),

    // ── SEARCH: Activities by date or type ────────────────────────────────────
    searchActivities: tool({
      description: "Search contact activities by date range, type, or client. Use when the user asks 'what did I do last week?', 'show me my calls from March', or 'what activities have I logged for Sarah?'.",
      inputSchema: z.object({
        clientId: z.string().uuid().optional().describe("Filter by client UUID"),
        activityType: z.enum([...ACTIVITY_TYPES]).optional().describe("Filter by type (call, email, text, showing, meeting, offer, note)"),
        startDate: z.string().optional().describe("Start of date range (YYYY-MM-DD)"),
        endDate: z.string().optional().describe("End of date range (YYYY-MM-DD)"),
        limit: z.number().optional().describe("Max results (default 20)"),
      }),
      execute: async ({ clientId, activityType, startDate, endDate, limit: maxResults }) => {
        try {
          for (const [name, value] of [["startDate", startDate], ["endDate", endDate]] as const) {
            if (value && Number.isNaN(atlanticDayStart(value).getTime())) {
              return `Dates must be YYYY-MM-DD. Got ${name} "${value}".`;
            }
          }

          let query = supabase
            .from("contact_activities")
            .select("id, type, description, activity_date, client_id, clients!inner(name)")
            .eq("user_id", userId)
            .order("activity_date", { ascending: false })
            .limit(maxResults ?? 20);

          if (clientId) query = query.eq("client_id", clientId);
          if (activityType) query = query.eq("type", activityType);
          // activity_date is a timestamp: bound it by the Atlantic day.
          if (startDate) query = query.gte("activity_date", atlanticDayStart(startDate).toISOString());
          if (endDate) query = query.lt("activity_date", atlanticDayStart(addDaysISO(endDate, 1)).toISOString());

          const { data, error } = await query;

          if (error) return `Activity search failed: ${error.message}`;
          if (!data || data.length === 0) return "No activities found matching your criteria.";

          const header = `Found ${data.length} activit${data.length === 1 ? "y" : "ies"}:`;
          const list = data.map((a: Record<string, unknown>) => {
            const clientInfo = a.clients as { name: string } | { name: string }[] | null;
            const clientName = clientInfo ? (Array.isArray(clientInfo) ? clientInfo[0]?.name : clientInfo.name) : null;
            return `• ${new Date(a.activity_date as string).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE })} — ${a.type}${clientName ? ` with ${clientName}` : ""}: ${(a.description as string) || "(no description)"}`;
          }).join("\n");

          return `${header}\n${list}`;
        } catch {
          return "Activity search temporarily unavailable.";
        }
      },
    }),

    // ── SEARCH: Mileage logs ──────────────────────────────────────────────────
    searchMileageLogs: tool({
      description: "Search mileage logs by date range or purpose. Use when the user asks 'how many km did I drive in March?', 'show me my mileage this month', or 'what trips have I logged?'.",
      inputSchema: z.object({
        startDate: z.string().optional().describe("Start of date range (YYYY-MM-DD)"),
        endDate: z.string().optional().describe("End of date range (YYYY-MM-DD)"),
        purpose: z.string().optional().describe("Filter by purpose keyword (e.g., 'showing', 'listing')"),
        limit: z.number().optional().describe("Max results (default 20)"),
      }),
      execute: async ({ startDate, endDate, purpose, limit: maxResults }) => {
        try {
          let query = supabase
            .from("mileage_logs")
            .select("id, trip_date, km, from_location, to_location, purpose")
            .eq("user_id", userId)
            .order("trip_date", { ascending: false })
            .limit(maxResults ?? 20);

          if (startDate) query = query.gte("trip_date", startDate);
          if (endDate) query = query.lte("trip_date", endDate);
          if (purpose) query = query.ilike("purpose", `%${purpose}%`);

          const { data, error } = await query;

          if (error) return `Mileage search failed: ${error.message}`;
          if (!data || data.length === 0) return "No mileage logs found matching your criteria.";

          const totalKm = data.reduce((sum: number, m: { km: number }) => sum + Number(m.km), 0);

          // No per-trip dollar figure: km × CRA's per-km rate is an employer-allowance benchmark, not a deduction.
          const header = `Found ${data.length} trip${data.length === 1 ? "" : "s"}, ${totalKm.toFixed(1)} km total:`;
          const list = data.map((m: { trip_date: string; km: number; from_location: string | null; to_location: string | null; purpose: string | null }) =>
            `• ${m.trip_date}: ${m.km} km ${m.from_location ? `from ${m.from_location}` : ""}${m.to_location ? ` to ${m.to_location}` : ""}${m.purpose ? `, ${m.purpose}` : ""}`
          ).join("\n");

          return `${header}\n${list}`;
        } catch {
          return "Mileage search temporarily unavailable.";
        }
      },
    }),

    // ── QUERY: Expense breakdown by category ──────────────────────────────────
    getExpenseBreakdown: tool({
      description: "Get a breakdown of expenses by expense item, each named with its category (e.g. 'Marketing: Print'), for a given period. Use when the user asks 'how much have I spent on marketing?', 'show me my expenses by category', or 'what are my biggest expense categories?'.",
      inputSchema: z.object({
        year: z.number().optional().describe("Year to filter (defaults to current year)"),
        startDate: z.string().optional().describe("Start of date range (YYYY-MM-DD) — overrides year"),
        endDate: z.string().optional().describe("End of date range (YYYY-MM-DD) — overrides year"),
      }),
      execute: async ({ year, startDate, endDate }) => {
        try {
          const currentYear = year ?? atlanticYear();
          const start = startDate ?? `${currentYear}-01-01`;
          const end = endDate ?? `${currentYear}-12-31`;

          const { data, error } = await supabase
            .from("receipt_expenses")
            .select("category_key, total_amount, tax_amount")
            .eq("user_id", userId)
            .gte("expense_date", start)
            .lte("expense_date", end);

          if (error) return `Failed to fetch expenses: ${error.message}`;
          if (!data || data.length === 0) return `No expenses found for ${startDate ? `${start} to ${end}` : currentYear}.`;

          // Aggregate by category (canonical: net of ITCs for a registrant)
          const taxCtx = await getExpenseTaxCtx();
          const totals = aggregateReceiptTotals(data, taxCtx);
          const byCategory: Record<string, { total: number; count: number }> = {};
          for (const exp of data) {
            const key = exp.category_key || "uncategorized";
            if (!byCategory[key]) byCategory[key] = { total: 0, count: 0 };
            byCategory[key].count += 1;
          }
          for (const key of Object.keys(byCategory)) {
            byCategory[key].total = key === "uncategorized" ? totals.uncategorized : totals.byKey[key] ?? 0;
          }
          const grandTotal = totals.total;

          // Sort by total descending
          const sorted = Object.entries(byCategory)
            .sort(([, a], [, b]) => b.total - a.total);

          // Receipts are keyed by expense item ("Vehicle: Fuel / Gas").
          const itemLabel = (key: string) =>
            receiptCategoryFullLabel(key === "uncategorized" ? null : key);
          const hasHomeBills = Object.keys(totals.homeOfficeCosts).length > 0;

          const header = `Expense Breakdown (${startDate ? `${start} to ${end}` : currentYear}):`;
          const list = sorted.map(([key, { total, count }]) => {
            const pct = grandTotal > 0 ? ((total / grandTotal) * 100).toFixed(1) : "0.0";
            return `• **${itemLabel(key)}**: $${total.toFixed(2)} (${count} entries, ${pct}%)`;
          }).join("\n");

          return `${header}\n${list}\n\n**Total**: $${grandTotal.toFixed(2)} across ${data.length} entries${expenseBasisNote(taxCtx)}${hasHomeBills ? homeOfficeBasisNote(taxCtx) : ""}`;
        } catch {
          return "Failed to generate expense breakdown. Please try again.";
        }
      },
    }),

    // ── QUERY: Performance summary (weekly/monthly/quarterly) ─────────────────
    getPerformanceSummary: tool({
      description: "Generate a performance summary for a period — pulls together transactions, expenses, activities, pipeline changes, and mileage into a narrative overview. Use when the user asks 'how was my month?', 'give me a weekly summary', or 'how's this quarter going?'.",
      inputSchema: z.object({
        period: z.enum(["week", "month", "quarter", "year"]).describe("The time period to summarize"),
        offset: z.number().optional().describe("How many periods back (0 = current, 1 = last, 2 = two ago). Default 0."),
      }),
      execute: async ({ period, offset: periodOffset }) => {
        try {
          // Atlantic calendar day (local-date.ts): on the UTC server, "this
          // week / month / quarter / year" rolls over at 8 pm Atlantic.
          const now = atlanticNoon();
          const off = periodOffset ?? 0;

          let startDate: Date;
          let endDate: Date;
          let periodLabel: string;

          if (period === "week") {
            const dayOfWeek = now.getDay();
            startDate = new Date(now);
            startDate.setDate(now.getDate() - dayOfWeek - (off * 7));
            endDate = new Date(startDate);
            endDate.setDate(startDate.getDate() + 6);
            periodLabel = off === 0 ? "this week" : off === 1 ? "last week" : `${off} weeks ago`;
          } else if (period === "month") {
            startDate = new Date(now.getFullYear(), now.getMonth() - off, 1);
            endDate = new Date(now.getFullYear(), now.getMonth() - off + 1, 0);
            periodLabel = startDate.toLocaleDateString("en-CA", { month: "long", year: "numeric" });
          } else if (period === "quarter") {
            const currentQ = Math.floor(now.getMonth() / 3);
            const targetQ = currentQ - off;
            const targetYear = now.getFullYear() + Math.floor(targetQ / 4);
            const adjustedQ = ((targetQ % 4) + 4) % 4;
            startDate = new Date(targetYear, adjustedQ * 3, 1);
            endDate = new Date(targetYear, adjustedQ * 3 + 3, 0);
            periodLabel = `Q${adjustedQ + 1} ${targetYear}`;
          } else {
            const targetYear = now.getFullYear() - off;
            startDate = new Date(targetYear, 0, 1);
            endDate = new Date(targetYear, 11, 31);
            periodLabel = `${targetYear}`;
          }

          const start = startDate.toISOString().split("T")[0];
          const end = endDate.toISOString().split("T")[0];
          // Timestamp columns (activity_date, created_at) take instants.
          const days = atlanticDays(start, end);

          // Parallel queries
          const [txResult, expResult, actResult, mileResult, pipeResult] = await Promise.allSettled([
            supabase
              .from("transactions")
              .select("sale_price, commission_pct, gci_override, team_split_pct, side, date")
              .eq("user_id", userId)
              .gte("date", start)
              .lte("date", end),
            supabase
              .from("receipt_expenses")
              .select("category_key, total_amount, tax_amount")
              .eq("user_id", userId)
              .gte("expense_date", start)
              .lte("expense_date", end),
            // Every activity in the period, in pages: one request stops at 1,000.
            fetchAllRows<{ type: string }>((from, to) =>
              supabase
                .from("contact_activities")
                .select("id, type")
                .eq("user_id", userId)
                .gte("activity_date", days.from)
                .lt("activity_date", days.to)
                .order("id")
                .range(from, to)),
            fetchAllRows<{ km: number }>((from, to) => supabase
              .from("mileage_logs")
              .select("id, km")
              .eq("user_id", userId)
              .gte("trip_date", start)
              .lte("trip_date", end)
              .order("id")
              .range(from, to)),
            supabase
              .from("pipeline_deals")
              .select("id, stage, estimated_price")
              .eq("user_id", userId)
              .gte("created_at", days.from)
              .lt("created_at", days.to),
          ]);

          const transactions = txResult.status === "fulfilled" ? txResult.value.data ?? [] : [];
          const expenses = expResult.status === "fulfilled" ? expResult.value.data ?? [] : [];
          const activities = actResult.status === "fulfilled" ? actResult.value.data ?? [] : [];
          const mileage = mileResult.status === "fulfilled" ? mileResult.value.data ?? [] : [];
          const newDeals = pipeResult.status === "fulfilled" ? pipeResult.value.data ?? [] : [];

          // Aggregate
          const totalGCI = transactions.reduce((s: number, t: { sale_price: number; commission_pct: number; gci_override: number | null; team_split_pct: number | null }) => {
            if (t.gci_override != null) return s + Number(t.gci_override);
            const raw = Number(t.sale_price) * Number(t.commission_pct);
            return s + (t.team_split_pct != null && Number(t.team_split_pct) > 0 ? raw * Number(t.team_split_pct) : raw);
          }, 0);
          const taxCtx = await getExpenseTaxCtx();
          const totalExpenses = aggregateReceiptTotals(expenses, taxCtx).total;
          const totalKm = mileage.reduce((s: number, m: { km: number }) => s + Number(m.km || 0), 0);
          // Km only. km × CRA's per-km allowance rate is an employer-allowance
          // benchmark, not a deduction, and its 5,000 km tier counts from
          // January 1, so a period's km alone can't price it.
          const pipelineValue = newDeals.reduce((s: number, d: { estimated_price: number }) => s + Number(d.estimated_price || 0), 0);

          // Activity breakdown
          const actByType: Record<string, number> = {};
          for (const a of activities) {
            actByType[a.type] = (actByType[a.type] || 0) + 1;
          }
          const actSummary = Object.entries(actByType).map(([t, c]) => `${c} ${t}${c > 1 ? "s" : ""}`).join(", ");

          const sections: string[] = [`📊 **Performance Summary — ${periodLabel}** (${start} to ${end})`];

          // Transactions
          if (transactions.length > 0) {
            sections.push(`\n💰 **Closed Deals**: ${transactions.length} transaction${transactions.length > 1 ? "s" : ""} — $${totalGCI.toFixed(2)} GCI`);
          } else {
            sections.push(`\n💰 **Closed Deals**: No transactions closed ${periodLabel}`);
          }

          // Pipeline
          if (newDeals.length > 0) {
            sections.push(`📋 **New Potential Deals**: ${newDeals.length} added — $${pipelineValue.toFixed(2)} total value`);
          }

          // Expenses
          if (expenses.length > 0) {
            const expenseRatio = totalGCI > 0 ? ((totalExpenses / totalGCI) * 100).toFixed(1) : "N/A";
            sections.push(`💸 **Expenses**: $${totalExpenses.toFixed(2)} across ${expenses.length} entries${totalGCI > 0 ? ` (${expenseRatio}% expense ratio)` : ""}${expenseBasisNote(taxCtx)}`);
          }

          // Activities
          if (activities.length > 0) {
            sections.push(`📞 **Activities**: ${activities.length} total — ${actSummary}`);
          } else {
            sections.push(`📞 **Activities**: No activities logged ${periodLabel}`);
          }

          // Mileage
          if (mileage.length > 0) {
            sections.push(`🚗 **Mileage**: ${totalKm.toFixed(1)} business km across ${mileage.length} trips`);
          }

          // Net
          if (totalGCI > 0 || totalExpenses > 0) {
            const net = totalGCI - totalExpenses;
            sections.push(`\n📈 **Net**: $${net.toFixed(2)} (GCI minus expenses)`);
          }

          return sections.join("\n");
        } catch {
          return "Failed to generate performance summary. Please try again.";
        }
      },
    }),

    // ── QUERY: Compare two periods ───────────────────────────────────────────
    comparePerformance: tool({
      description: "Compare performance between two time periods side by side. Use when the user asks 'how does this month compare to last month?', 'compare Q1 to Q2', or 'am I doing better than last year?'.",
      inputSchema: z.object({
        period: z.enum(["week", "month", "quarter", "year"]).describe("The time period unit"),
        periodAOffset: z.number().describe("How many periods back for period A (0 = current)"),
        periodBOffset: z.number().describe("How many periods back for period B (1 = last)"),
      }),
      execute: async ({ period, periodAOffset, periodBOffset }) => {
        try {
          // Atlantic calendar day (local-date.ts), as in getPerformanceSummary.
          const now = atlanticNoon();

          function getPeriodRange(off: number): { start: string; end: string; label: string } {
            let startDate: Date;
            let endDate: Date;
            let label: string;

            if (period === "week") {
              const dayOfWeek = now.getDay();
              startDate = new Date(now);
              startDate.setDate(now.getDate() - dayOfWeek - (off * 7));
              endDate = new Date(startDate);
              endDate.setDate(startDate.getDate() + 6);
              label = off === 0 ? "This week" : off === 1 ? "Last week" : `${off} weeks ago`;
            } else if (period === "month") {
              startDate = new Date(now.getFullYear(), now.getMonth() - off, 1);
              endDate = new Date(now.getFullYear(), now.getMonth() - off + 1, 0);
              label = startDate.toLocaleDateString("en-CA", { month: "long", year: "numeric" });
            } else if (period === "quarter") {
              const currentQ = Math.floor(now.getMonth() / 3);
              const targetQ = currentQ - off;
              const targetYear = now.getFullYear() + Math.floor(targetQ / 4);
              const adjustedQ = ((targetQ % 4) + 4) % 4;
              startDate = new Date(targetYear, adjustedQ * 3, 1);
              endDate = new Date(targetYear, adjustedQ * 3 + 3, 0);
              label = `Q${adjustedQ + 1} ${targetYear}`;
            } else {
              const targetYear = now.getFullYear() - off;
              startDate = new Date(targetYear, 0, 1);
              endDate = new Date(targetYear, 11, 31);
              label = `${targetYear}`;
            }

            return {
              start: startDate.toISOString().split("T")[0],
              end: endDate.toISOString().split("T")[0],
              label,
            };
          }

          const taxCtx = await getExpenseTaxCtx();
          async function getPeriodData(start: string, end: string) {
            const days = atlanticDays(start, end);
            const [txResult, expResult, actResult] = await Promise.allSettled([
              supabase.from("transactions").select("sale_price, commission_pct, gci_override, team_split_pct").eq("user_id", userId).gte("date", start).lte("date", end),
              supabase.from("receipt_expenses").select("category_key, total_amount, tax_amount").eq("user_id", userId).gte("expense_date", start).lte("expense_date", end),
              // A count, not rows: a row read stops at 1,000.
              supabase.from("contact_activities").select("id", { count: "exact", head: true }).eq("user_id", userId).gte("activity_date", days.from).lt("activity_date", days.to),
            ]);

            const txData = txResult.status === "fulfilled" ? txResult.value.data ?? [] : [];
            const expData = expResult.status === "fulfilled" ? expResult.value.data ?? [] : [];
            const actCount = actResult.status === "fulfilled" ? actResult.value.count ?? 0 : 0;

            return {
              deals: txData.length,
              gci: txData.reduce((s: number, t: { sale_price: number; commission_pct: number; gci_override: number | null; team_split_pct: number | null }) => {
                if (t.gci_override != null) return s + Number(t.gci_override);
                const raw = Number(t.sale_price) * Number(t.commission_pct);
                return s + (t.team_split_pct != null && Number(t.team_split_pct) > 0 ? raw * Number(t.team_split_pct) : raw);
              }, 0),
              expenses: aggregateReceiptTotals(expData, taxCtx).total,
              activities: actCount,
            };
          }

          const rangeA = getPeriodRange(periodAOffset);
          const rangeB = getPeriodRange(periodBOffset);
          const [dataA, dataB] = await Promise.all([
            getPeriodData(rangeA.start, rangeA.end),
            getPeriodData(rangeB.start, rangeB.end),
          ]);

          function delta(a: number, b: number): string {
            if (b === 0) return a > 0 ? "↑ new" : "—";
            const pct = ((a - b) / b * 100).toFixed(0);
            return a > b ? `↑ ${pct}%` : a < b ? `↓ ${pct}%` : "→ same";
          }

          return [
            `📊 **${rangeA.label}** vs **${rangeB.label}**`,
            "",
            `| Metric | ${rangeA.label} | ${rangeB.label} | Change |`,
            `|--------|---------|---------|--------|`,
            `| Deals | ${dataA.deals} | ${dataB.deals} | ${delta(dataA.deals, dataB.deals)} |`,
            `| GCI | $${dataA.gci.toFixed(2)} | $${dataB.gci.toFixed(2)} | ${delta(dataA.gci, dataB.gci)} |`,
            `| Expenses | $${dataA.expenses.toFixed(2)} | $${dataB.expenses.toFixed(2)} | ${delta(dataA.expenses, dataB.expenses)} |`,
            `| Activities | ${dataA.activities} | ${dataB.activities} | ${delta(dataA.activities, dataB.activities)} |`,
            `| Net (GCI-Exp) | $${(dataA.gci - dataA.expenses).toFixed(2)} | $${(dataB.gci - dataB.expenses).toFixed(2)} | ${delta(dataA.gci - dataA.expenses, dataB.gci - dataB.expenses)} |`,
            ...(taxCtx.gstHstRegistered ? ["", "Expenses are net of GST/HST claimed as input tax credits."] : []),
          ].join("\n");
        } catch {
          return "Failed to compare periods. Please try again.";
        }
      },
    }),

    // ── CREATE: Flight plan (automated follow-up sequence) ───────────────────
    createFlightPlan: tool({
      description: "Create a flight plan — an automated follow-up sequence that generates tasks or outreach at set intervals. Use when the user says 'create a follow-up sequence for new buyers', 'set up a nurture plan', or 'automate check-ins after closing'.",
      inputSchema: z.object({
        name: z.string().describe("Name for the flight plan (e.g., 'New Buyer Follow-Up', 'Post-Close Nurture')"),
        description: z.string().optional().describe("Brief description of the plan's purpose"),
        triggerStatus: z.enum([...CLIENT_STATUSES]).optional().describe("Auto-assign when client enters this status"),
        steps: z.array(z.object({
          delayDays: z.number().describe("Days after trigger/previous step to execute"),
          actionType: z.enum(["task", "outreach"]).describe("Create a task or generate outreach draft"),
          template: z.string().describe("Task title or outreach prompt (e.g., 'Check-in call', 'Send market update')"),
        })).min(1).max(10).describe("Sequence of steps, in order"),
      }),
      execute: async ({ name, description, triggerStatus, steps }) => {
        try {
          // Create the flight plan
          const { data: plan, error: planErr } = await supabase
            .from("flight_plans")
            .insert({
              user_id: userId,
              name,
              description: description ?? null,
              trigger_status: triggerStatus ?? null,
              is_active: true,
              is_system: false,
            })
            .select("id")
            .single();

          if (planErr || !plan) return `Failed to create flight plan: ${planErr?.message ?? "unknown error"}`;

          // Create the steps
          const stepInserts = steps.map((step, i) => ({
            flight_plan_id: plan.id,
            step_order: i + 1,
            delay_days: step.delayDays,
            action_type: step.actionType,
            template: step.template,
          }));

          const { error: stepsErr } = await supabase
            .from("flight_plan_steps")
            .insert(stepInserts);

          if (stepsErr) return `Flight plan created but steps failed: ${stepsErr.message}`;

          const stepSummary = steps.map((s, i) =>
            `  ${i + 1}. Day ${s.delayDays}: ${s.actionType === "task" ? "📋 Task" : "✉️ Outreach"} — "${s.template}"`
          ).join("\n");

          return `✓ Flight plan "${name}" created with ${steps.length} steps:\n${stepSummary}${triggerStatus ? `\n\nAuto-triggers when a client moves to **${triggerStatus}** status.` : "\n\nThis plan can be manually assigned to clients from their profile in the **CRM** (/crm)."}`;
        } catch {
          return unsureWrite("create the flight plan");
        }
      },
    }),

    // ── UPDATE: Listing appointment status/details ────────────────────────────
    updateListingAppointment: tool({
      description: "Update a listing appointment — change status (scheduled/active/sold/expired/withdrawn/lost), actual list price, actual sale price, or dates. Use when the user says 'the listing at 44 Main just went live' or 'that listing sold'. When the appointment is done and they're getting the listing but it isn't live yet, keep status scheduled and set goLiveDate. Gated by the approval card.",
      inputSchema: z.object({
        appointmentId: z.string().uuid().describe("The listing appointment UUID"),
        status: z.enum(["scheduled", "active", "sold", "expired", "withdrawn", "lost"]).optional().describe("Updated status"),
        actualListPrice: z.number().optional().describe("Actual list price once listed"),
        actualSalePrice: z.number().optional().describe("Actual sale price once sold"),
        expectedCloseDate: z.string().optional().describe("Expected close: a quarter like \"Q2 2027\" (saved as its last day) or a YYYY-MM-DD date."),
        goLiveDate: z.string().optional().describe("YYYY-MM-DD: the day the home goes on the market (expected, while status is scheduled) or went on it. For a month only, its last day."),
        notes: z.string().optional().describe("Updated notes"),
      }),
      needsApproval: true,
      execute: async ({ appointmentId, status, actualListPrice, actualSalePrice, expectedCloseDate, goLiveDate, notes }) => {
        try {
          const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (status) { updates.status = status; changed.push(`status → ${status}`); }
          if (actualListPrice !== undefined) { updates.actual_list_price = actualListPrice; changed.push(`list price → $${actualListPrice.toLocaleString()}`); }
          if (actualSalePrice !== undefined) { updates.actual_sale_price = actualSalePrice; changed.push(`sale price → $${actualSalePrice.toLocaleString()}`); }
          if (expectedCloseDate) {
            const close = normalizeExpectedClose(expectedCloseDate);
            if (!close) return `Couldn't read the expected close "${expectedCloseDate}". Give a quarter like "Q2 2027" or a YYYY-MM-DD date.`;
            updates.expected_close_date = close;
            changed.push(`close → ${quarterLabel(close) ?? close}`);
          }
          if (goLiveDate) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(goLiveDate) || Number.isNaN(Date.parse(goLiveDate))) {
              return `Couldn't read the on-the-market date "${goLiveDate}". Give a YYYY-MM-DD date.`;
            }
            updates.go_live_date = goLiveDate;
            changed.push(`on the market → ${goLiveDate}`);
          }
          if (notes !== undefined) { updates.notes = notes; changed.push("notes updated"); }

          if (changed.length === 0) return "No changes specified.";

          // Marked active: the day it went live is saved with it.
          if (status === "active") {
            let known = goLiveDate ?? null;
            if (!known) {
              const { data: row, error: readError } = await supabase
                .from("listing_appointments").select("go_live_date").eq("id", appointmentId).eq("user_id", userId).maybeSingle();
              if (readError) return `Failed to update listing appointment: ${readError.message}`;
              known = (row?.go_live_date as string | null | undefined) ?? null;
            }
            updates.go_live_date = goLiveDateFor("active", known, atlanticISODate());
          }

          const { error } = await supabase
            .from("listing_appointments")
            .update(updates)
            .eq("id", appointmentId)
            .eq("user_id", userId);

          if (error) return `Failed to update listing appointment: ${error.message}`;

          return `✓ Listing appointment updated: ${changed.join(", ")}${status === "sold" ? "\n\nNice work! Consider recording this as a transaction and moving the client to Cruising status." : ""}`;
        } catch {
          return unsureWrite("update the listing appointment");
        }
      },
    }),

    // ── UPDATE: Referral status and fee ───────────────────────────────────────
    updateReferral: tool({
      description: "Update a referral — change status (pending/active/closed/expired/cancelled), actual fee paid, or fee paid date. Use when the user says 'that referral deal closed' or 'I paid the referral fee'.",
      inputSchema: z.object({
        referralId: z.string().uuid().describe("The referral UUID"),
        partnerName: z.string().describe("Referral partner name for confirmation"),
        status: z.enum(["pending", "active", "closed", "expired", "cancelled"]).optional().describe("Updated status"),
        actualFeePaid: z.number().optional().describe("Actual referral fee paid in dollars"),
        feePaidDate: z.string().optional().describe("Date fee was paid (YYYY-MM-DD)"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      execute: async ({ referralId, partnerName, status, actualFeePaid, feePaidDate, notes }) => {
        try {
          const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (status) { updates.status = status; changed.push(`status → ${status}`); }
          if (actualFeePaid !== undefined) { updates.actual_fee_paid = actualFeePaid; changed.push(`fee paid → $${actualFeePaid.toLocaleString()}`); }
          if (feePaidDate) { updates.fee_paid_date = feePaidDate; changed.push(`fee date → ${feePaidDate}`); }
          if (notes !== undefined) { updates.notes = notes; changed.push("notes updated"); }

          if (changed.length === 0) return "No changes specified.";

          const { error } = await supabase
            .from("referrals")
            .update(updates)
            .eq("id", referralId)
            .eq("user_id", userId);

          if (error) return `Failed to update referral: ${error.message}`;

          return `✓ Referral with ${partnerName} updated: ${changed.join(", ")}. View all referrals at **Referrals** (/referrals).`;
        } catch {
          return unsureWrite("update the referral");
        }
      },
    }),

    // ── UPDATE: Recurring expense ────────────────────────────────────────────
    updateRecurringExpense: tool({
      description: "Update, end, or pause/resume a recurring expense (name, amount, GST/HST, expense item, end date, notes). Use when the user says 'change my Mailchimp to $200/month', 'I cancelled Mailchimp at the end of June', or 'reactivate my MLS fees'. When an expense that was real has stopped, pass endDate: its charges up to that date stay in the year's totals and none count after it. Pausing (isActive false) is different: a paused expense counts in no total, the months already past this year included, until it is resumed. Find the ID with searchRecurringExpenses. Gated by the approval card.",
      inputSchema: z.object({
        recurringExpenseId: z.string().uuid().describe("The recurring expense UUID"),
        expenseName: z.string().optional().describe("Current name of the recurring expense, shown on the approval card"),
        name: z.string().optional().describe("Updated vendor/name"),
        amount: z.number().optional().describe("Updated amount per charge, GST/HST included"),
        hstAmount: z.number().min(0).optional().describe(`${RECURRING_HST_AMOUNT_HINT} 0 removes the GST/HST recorded on it.`),
        categoryKey: z.enum(EXPENSE_ITEM_KEYS).optional().describe("Updated expense item key (the items are listed in createRecurringExpense)"),
        isActive: z.boolean().optional().describe("Set to false to pause, true to resume. A paused expense counts in no total, past months included; to stop one that was real, use endDate instead"),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().describe("Last day the expense applies, YYYY-MM-DD, as the agent states it (the day it was cancelled or last charged). Charges on or before it keep counting; none count after it. null removes the end date"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      needsApproval: true,
      execute: async ({ recurringExpenseId, name, amount, hstAmount, categoryKey, isActive, endDate, notes }) => {
        try {
          const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];
          let hstKeptNote = "";
          let endNote = "";

          if (name) { updates.name = name; changed.push(`name → "${name}"`); }
          if (amount !== undefined) { updates.amount = amount; changed.push(`amount → $${amount}`); }

          // GST/HST can't be more than the charge it is part of, and an end
          // date can't be before the start date, so a change to one is
          // checked against the other as stored.
          const settingEndDate = typeof endDate === "string";
          if (amount !== undefined || hstAmount !== undefined || settingEndDate) {
            const { data: current, error: fetchErr } = await supabase
              .from("recurring_expenses")
              .select("amount, hst_amount, start_date, is_active")
              .eq("id", recurringExpenseId)
              .eq("user_id", userId)
              .single();

            if (fetchErr || !current) return `Recurring expense not found (ID: ${recurringExpenseId}). Nothing was changed.`;

            if (settingEndDate) {
              if (!isCalendarDate(endDate)) {
                return `${endDate} is not a date on the calendar, so nothing was changed. Confirm the end date with the agent.`;
              }
              const startDate = typeof current.start_date === "string" ? current.start_date : null;
              if (startDate && endDate < startDate) {
                return `An end date of ${endDate} is before this expense's start date (${startDate}), so nothing was changed. Confirm the end date with the agent. An entry that was never a real expense can be removed with deleteRecurringExpense.`;
              }
              updates.end_date = endDate;
              changed.push(`end date → ${endDate}`);
              endNote = ` Its charges up to ${endDate} stay in the year's expense totals, and none count after that date. It leaves the monthly recurring figure the day after.`;
              // A paused row is read by no total, whatever its dates say.
              if (current.is_active === false && isActive !== true) {
                endNote += " This expense is paused, and a paused expense counts in no total: its charges up to the end date count once it is resumed.";
              }
            }

            const currentHst = Number(current.hst_amount ?? 0);
            const newAmount = amount ?? Number(current.amount);
            const newHst = hstAmount ?? currentHst;
            if (newHst > newAmount) {
              return `GST/HST of $${newHst.toFixed(2)} is more than the $${newAmount.toFixed(2)} charge, so nothing was changed. Confirm the two amounts with the agent.`;
            }

            if (hstAmount !== undefined && hstAmount !== currentHst) {
              // Only what the agent stated, never worked out from a rate.
              updates.hst_included = hstAmount > 0;
              updates.hst_amount = hstAmount;
              changed.push(`GST/HST per charge: ${currentHst > 0 ? `$${currentHst.toFixed(2)}` : "none recorded"} → ${hstAmount > 0 ? `$${hstAmount.toFixed(2)}` : "none"}`);
            } else if (hstAmount === undefined && currentHst > 0) {
              hstKeptNote = ` The GST/HST recorded on it is still $${currentHst.toFixed(2)} per charge: it is not recalculated when the amount changes. If the new charge carries a different GST/HST amount, the agent can state it.`;
            }
          }

          if (categoryKey) { updates.category_key = categoryKey; changed.push(`category → ${receiptCategoryFullLabel(categoryKey)}`); }
          if (isActive !== undefined) { updates.is_active = isActive; changed.push(isActive ? "reactivated" : "paused"); }
          if (endDate === null) {
            updates.end_date = null;
            changed.push("end date removed");
            endNote = " With no end date it counts on every charge date from its start date on.";
          }
          if (notes !== undefined) { updates.notes = notes; changed.push("notes updated"); }

          if (changed.length === 0) return "No changes specified.";

          const { error } = await supabase
            .from("recurring_expenses")
            .update(updates)
            .eq("id", recurringExpenseId)
            .eq("user_id", userId);

          if (error) return `Failed to update recurring expense: ${error.message}`;

          return `✓ Recurring expense updated: ${changed.join(", ")}. Year-to-date totals use the updated values for the whole year so far.${endNote}${hstKeptNote}`;
        } catch {
          return unsureWrite("update the recurring expense");
        }
      },
    }),

    // ── DELETE: Recurring expense ─────────────────────────────────────────────
    deleteRecurringExpense: tool({
      description: "Delete a recurring expense that was entered by mistake or was never a real expense. It stops counting in every expense total, including for the months already past this year (a recurring expense counts by its schedule; there are no separate entries that remain). When the expense was real and has stopped (cancelled, replaced, no longer paid), use updateRecurringExpense with endDate instead: that keeps the charges up to the end date in the year's totals. Find the ID with searchRecurringExpenses.",
      inputSchema: z.object({
        recurringExpenseId: z.string().uuid().describe("The recurring expense UUID"),
        expenseName: z.string().describe("Name for confirmation"),
      }),
      needsApproval: true,
      execute: async ({ recurringExpenseId, expenseName }) => {
        try {
          const { error } = await supabase
            .from("recurring_expenses")
            .delete()
            .eq("id", recurringExpenseId)
            .eq("user_id", userId);

          if (error) return `Failed to delete recurring expense: ${error.message}`;

          return `✓ Recurring expense "${expenseName}" deleted. It no longer counts in your expense totals, including for the months already past this year. If it was a real expense that stopped part-way through the year, adding it back with an end date keeps its earlier months in the totals.`;
        } catch {
          return unsureWrite("delete the recurring expense");
        }
      },
    }),

    // ── UPDATE: CCA asset ────────────────────────────────────────────────────
    updateCCAAsset: tool({
      description: "Update a CCA asset — change description, business use percentage, or UCC balance.",
      inputSchema: z.object({
        assetId: z.string().uuid().describe("The CCA asset UUID"),
        description: z.string().optional().describe("Updated description"),
        businessUsePct: z.number().min(0).max(100).optional().describe("Updated business use percentage (0-100)"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      execute: async ({ assetId, description, businessUsePct, notes }) => {
        try {
          const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (description) { updates.description = description; changed.push(`description → "${description}"`); }
          if (businessUsePct !== undefined) { updates.business_use_pct = businessUsePct / 100; changed.push(`business use → ${businessUsePct.toFixed(0)}%`); }
          if (notes !== undefined) { updates.notes = notes; changed.push("notes updated"); }

          if (changed.length === 0) return "No changes specified.";

          const { error } = await supabase
            .from("t2125_cca_assets")
            .update(updates)
            .eq("id", assetId)
            .eq("user_id", userId);

          if (error) return `Failed to update CCA asset: ${error.message}`;

          return `✓ CCA asset updated: ${changed.join(", ")}. View your depreciation schedule at **Overhead** (/overhead).`;
        } catch {
          return unsureWrite("update the CCA asset");
        }
      },
    }),

    // ── DELETE: CCA asset ────────────────────────────────────────────────────
    deleteCCAAsset: tool({
      description: "Delete a CCA asset from your depreciation schedule. Gated by the approval card.",
      inputSchema: z.object({
        assetId: z.string().uuid().describe("The CCA asset UUID"),
        assetDescription: z.string().describe("Description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ assetId, assetDescription }) => {
        try {
          const { error } = await supabase
            .from("t2125_cca_assets")
            .delete()
            .eq("id", assetId)
            .eq("user_id", userId);

          if (error) return `Failed to delete CCA asset: ${error.message}`;

          return `✓ CCA asset "${assetDescription}" removed. Your depreciation schedule at **Overhead** (/overhead) will update accordingly.`;
        } catch {
          return unsureWrite("delete the CCA asset");
        }
      },
    }),

    // ── MANAGE: Flight plan lifecycle ─────────────────────────────────────────
    manageFlightPlan: tool({
      description: "Activate, deactivate, or delete a flight plan. Use when the user says 'pause that flight plan', 'turn on the buyer nurture sequence', or 'delete the post-close plan'.",
      inputSchema: z.object({
        action: z.enum(["activate", "deactivate", "delete"]).describe("What to do with the flight plan"),
        planName: z.string().describe("Flight plan name to search for"),
      }),
      execute: async ({ action, planName }) => {
        try {
          // Find the flight plan
          const { data: plans, error: searchErr } = await supabase
            .from("flight_plans")
            .select("id, name, is_active")
            .eq("user_id", userId)
            .ilike("name", `%${planName}%`)
            .limit(3);

          if (searchErr) return `Search failed: ${searchErr.message}`;
          if (!plans || plans.length === 0) return `No flight plan found matching "${planName}".`;

          const plan = plans[0];

          if (action === "delete") {
            const { error } = await supabase
              .from("flight_plans")
              .delete()
              .eq("id", plan.id)
              .eq("user_id", userId);

            if (error) return `Failed to delete: ${error.message}`;
            return `✓ Flight plan "${plan.name}" deleted. Clients previously assigned to this plan will no longer receive its steps.`;
          }

          const isActive = action === "activate";
          const { error } = await supabase
            .from("flight_plans")
            .update({ is_active: isActive, updated_at: new Date().toISOString() })
            .eq("id", plan.id)
            .eq("user_id", userId);

          if (error) return `Failed to ${action}: ${error.message}`;
          return `✓ Flight plan "${plan.name}" ${isActive ? "activated — it will now trigger for matching clients" : "deactivated — no new clients will receive its steps"}.`;
        } catch {
          return unsureWrite("manage the flight plan");
        }
      },
    }),

    // ── SEARCH: Potential deals by stage ───────────────────────────────────────
    searchPipelineByStage: tool({
      description: "Search potential deals filtered by stage. Use when the user asks 'show me all conditional deals', 'what's in the offer stage?', or 'how many leads do I have?'.",
      inputSchema: z.object({
        stage: z.enum([...PIPELINE_STAGES]).optional().describe("Filter by stage (lead/showing/offer/conditional/firm/closed)"),
        side: z.enum([...TRANSACTION_SIDES]).optional().describe("Filter by buyer/seller/both"),
      }),
      execute: async ({ stage, side }) => {
        try {
          let query = supabase
            .from("pipeline_deals")
            .select("id, address, client_name, estimated_price, estimated_commission_pct, stage, side, expected_close_date, probability_override, notes")
            .eq("user_id", userId)
            .order("estimated_price", { ascending: false });

          if (stage) query = query.eq("stage", stage);
          if (side) query = query.eq("side", side);

          const { data, error } = await query;

          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) {
            const filters = [stage && `stage=${stage}`, side && `side=${side}`].filter(Boolean).join(", ");
            return `No potential deals found${filters ? ` matching ${filters}` : ""}.`;
          }

          const totalValue = data.reduce((s: number, d: { estimated_price: number }) => s + Number(d.estimated_price || 0), 0);
          const header = `Found ${data.length} deal${data.length === 1 ? "" : "s"}${stage ? ` in ${stage} stage` : ""} — $${totalValue.toLocaleString()} total value:`;

          const list = data.map((d: { address: string; client_name: string; estimated_price: number; stage: string; side: string; expected_close_date: string | null }) =>
            `• ${d.address || "No address"} — ${d.client_name || "No client"} (${d.side}) — $${Number(d.estimated_price).toLocaleString()} — ${d.stage}${d.expected_close_date ? ` — close: ${d.expected_close_date}` : ""}`
          ).join("\n");

          return `${header}\n${list}`;
        } catch {
          return "Pipeline search temporarily unavailable.";
        }
      },
    }),

    // ── QUERY: Quick data counts ─────────────────────────────────────────────
    getQuickStats: tool({
      description: "Get quick data counts and totals. Use when the user asks 'how many clients do I have?', 'what's my pipeline total?', 'how many deals have I closed?', or similar quick lookup questions.",
      inputSchema: z.object({
        stat: z.enum([
          "active_clients",
          "total_clients",
          "archived_clients",
          "pipeline_count",
          "pipeline_value",
          "closed_deals_ytd",
          "ytd_gci",
          "ytd_expenses",
          "open_tasks",
          "overdue_tasks",
          "pending_outreach",
          "ytd_mileage",
          "active_referrals",
          "recurring_expense_count",
          "cca_asset_count",
        ]).describe("Which stat to look up"),
      }),
      execute: async ({ stat }) => {
        try {
          const currentYear = atlanticYear();
          const ytdStart = `${currentYear}-01-01`;
          const todayISO = atlanticISODate();

          switch (stat) {
            case "active_clients": {
              const { count, error } = await supabase.from("clients").select("id", { count: "exact", head: true }).eq("user_id", userId).is("archived_at", null);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} active clients** in your CRM.`;
            }
            case "total_clients": {
              const { count, error } = await supabase.from("clients").select("id", { count: "exact", head: true }).eq("user_id", userId);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} total clients** (including archived).`;
            }
            case "archived_clients": {
              const { count, error } = await supabase.from("clients").select("id", { count: "exact", head: true }).eq("user_id", userId).not("archived_at", "is", null);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} archived clients** in the Hangar.`;
            }
            case "pipeline_count": {
              // ACTIVE only — this said "active potential deals" while counting
              // every deal ever, including closed and lost (#258).
              const { count, error } = await supabase.from("pipeline_deals").select("id", { count: "exact", head: true }).eq("user_id", userId).in("stage", ACTIVE_PIPELINE_STAGES as unknown as string[]);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} active potential deals**.`;
            }
            case "pipeline_value": {
              const { data, error } = await supabase.from("pipeline_deals").select("estimated_price").eq("user_id", userId).in("stage", ACTIVE_PIPELINE_STAGES as unknown as string[]);
              if (error) return `Query failed: ${error.message}`;
              const total = (data ?? []).reduce((s: number, d: { estimated_price: number }) => s + Number(d.estimated_price || 0), 0);
              return `Your pipeline total is **$${total.toLocaleString()}** across ${data?.length ?? 0} deals.`;
            }
            case "closed_deals_ytd": {
              const { count, error } = await supabase.from("transactions").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("status", "closed").gte("date", ytdStart);
              if (error) return `Query failed: ${error.message}`;
              return `You've closed **${count ?? 0} deals** so far in ${currentYear}.`;
            }
            case "ytd_gci": {
              const { data, error } = await supabase.from("transactions").select("sale_price, commission_pct, gci_override, team_split_pct").eq("user_id", userId).eq("status", "closed").gte("date", ytdStart);
              if (error) return `Query failed: ${error.message}`;
              const total = (data ?? []).reduce((s: number, t: { sale_price: number; commission_pct: number; gci_override: number | null; team_split_pct: number | null }) => {
                if (t.gci_override != null) return s + Number(t.gci_override);
                const raw = Number(t.sale_price) * Number(t.commission_pct);
                return s + (t.team_split_pct != null && Number(t.team_split_pct) > 0 ? raw * Number(t.team_split_pct) : raw);
              }, 0);
              return `Your YTD GCI is **$${total.toLocaleString()}** from ${data?.length ?? 0} closed deals.`;
            }
            case "ytd_expenses": {
              const { data, error } = await supabase.from("receipt_expenses").select("category_key, total_amount, tax_amount").eq("user_id", userId).gte("expense_date", ytdStart);
              if (error) return `Query failed: ${error.message}`;
              const taxCtx = await getExpenseTaxCtx();
              const total = aggregateReceiptTotals(data, taxCtx).total;
              return `Your YTD expenses total **$${total.toLocaleString()}** across ${data?.length ?? 0} entries${expenseBasisNote(taxCtx)}.`;
            }
            case "open_tasks": {
              const { count, error } = await supabase.from("contact_tasks").select("id", { count: "exact", head: true }).eq("user_id", userId).is("completed_at", null);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} open tasks**.`;
            }
            case "overdue_tasks": {
              const { count, error } = await supabase.from("contact_tasks").select("id", { count: "exact", head: true }).eq("user_id", userId).is("completed_at", null).lt("due_date", todayISO);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} overdue tasks**.${(count ?? 0) > 0 ? " Use getUpcomingAgenda for details." : ""}`;
            }
            case "pending_outreach": {
              const { count, error } = await supabase.from("outreach_queue").select("id", { count: "exact", head: true }).eq("user_id", userId).in("status", ["draft", "ready"]);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} pending outreach items** in Flight Control.`;
            }
            case "ytd_mileage": {
              const { data, error } = await fetchAllRows<{ km: number }>((from, to) =>
                supabase.from("mileage_logs").select("id, km").eq("user_id", userId).gte("trip_date", ytdStart).order("id").range(from, to));
              if (error) return `Query failed: ${error.message}`;
              const km = data.reduce((s: number, m: { km: number }) => s + Number(m.km || 0), 0);
              const allowance = allowanceRateFigure(km, Number(ytdStart.slice(0, 4)));
              const ctx = await getExpenseTaxCtx();
              const use = ctx.vehicleBusinessUse;
              return `YTD mileage: **${km.toFixed(0)} business km** across ${data.length} trips. At CRA's ${allowance.rates.year} per-km allowance rates that is $${allowance.amount.toFixed(2)}. ${ALLOWANCE_RATE_NOTE}${use ? ` Vehicle business use applied: ${use.label}.` : ""}`;
            }
            case "active_referrals": {
              const { count, error } = await supabase.from("referrals").select("id", { count: "exact", head: true }).eq("user_id", userId).in("status", ["pending", "active"]);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} active referrals** (pending or in progress).`;
            }
            case "recurring_expense_count": {
              // An expense that ended keeps its row, active, with an end
              // date. It is not one the agent is still paying.
              const { data, error } = await supabase.from("recurring_expenses").select("end_date").eq("user_id", userId).eq("is_active", true);
              if (error) return `Query failed: ${error.message}`;
              const today = atlanticNoon();
              const rows = (data ?? []) as { end_date: string | null }[];
              const ended = rows.filter((r) => recurringHasEnded(r, today)).length;
              const endedNote = ended > 0
                ? ` ${ended} more ${ended === 1 ? "has" : "have"} ended: the charges up to the end date still count in this year's totals.`
                : "";
              return `You have **${rows.length - ended} active recurring expenses**.${endedNote}`;
            }
            case "cca_asset_count": {
              const { count, error } = await supabase.from("t2125_cca_assets").select("id", { count: "exact", head: true }).eq("user_id", userId);
              if (error) return `Query failed: ${error.message}`;
              return `You have **${count ?? 0} CCA assets** in your depreciation schedule.`;
            }
            default:
              return "Unknown stat requested.";
          }
        } catch {
          return "Failed to look up stat. Please try again.";
        }
      },
    }),

    // ── SEARCH: Referrals ───────────────────────────────────────────────────
    searchReferrals: tool({
      description: "Search referrals by partner name, client name, or status. Use to find referral IDs before updating or deleting.",
      inputSchema: z.object({
        query: z.string().optional().describe("Partner name or client name to search for"),
        status: z.enum(["pending", "active", "closed", "expired", "cancelled"]).optional().describe("Filter by status"),
      }),
      execute: async ({ query, status }) => {
        try {
          let q = supabase
            .from("referrals")
            .select("id, direction, partner_name, client_name, status, referral_fee_pct, estimated_value, actual_fee_paid, referral_date")
            .eq("user_id", userId)
            .order("referral_date", { ascending: false })
            .limit(10);

          if (status) q = q.eq("status", status);
          if (query) q = q.or(`partner_name.ilike.%${query}%,client_name.ilike.%${query}%`);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return "No referrals found matching your criteria.";

          return data.map((r: Record<string, unknown>) =>
            `• ${r.direction === "inbound" ? "⬅️" : "➡️"} ${r.partner_name} → ${r.client_name} (ID: ${r.id}) — ${r.status}, ${Number(r.referral_fee_pct)}% fee${Number(r.actual_fee_paid) > 0 ? `, $${Number(r.actual_fee_paid).toLocaleString()} paid` : ""}`
          ).join("\n");
        } catch { return "Referral search temporarily unavailable."; }
      },
    }),

    // ── SEARCH: CCA Assets ───────────────────────────────────────────────────
    searchCCAAssets: tool({
      description: "Search CCA assets by description. Use to find asset IDs before updating or deleting.",
      inputSchema: z.object({
        query: z.string().optional().describe("Description keyword to search for"),
      }),
      execute: async ({ query }) => {
        try {
          let q = supabase
            .from("t2125_cca_assets")
            .select("id, description, cca_class, original_cost, business_use_pct, opening_ucc, acquisition_date")
            .eq("user_id", userId)
            .order("acquisition_date", { ascending: false });

          if (query) q = q.ilike("description", `%${query}%`);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return query ? `No CCA assets found matching "${query}".` : "No CCA assets found.";

          return data.map((a: Record<string, unknown>) =>
            `• ${a.description} (ID: ${a.id}) — Class ${a.cca_class}, cost $${Number(a.original_cost).toLocaleString()}, ${(Number(a.business_use_pct) * 100).toFixed(0)}% business use, UCC $${Number(a.opening_ucc).toLocaleString()}`
          ).join("\n");
        } catch { return "CCA asset search temporarily unavailable."; }
      },
    }),

    // ── SEARCH: Flight Plans ──────────────────────────────────────────────────
    searchFlightPlans: tool({
      description: "List flight plans, optionally filtered by name or active status. Use to find plan IDs or see what plans exist.",
      inputSchema: z.object({
        query: z.string().optional().describe("Name keyword to search for"),
        activeOnly: z.boolean().optional().describe("Only show active plans"),
      }),
      execute: async ({ query, activeOnly }) => {
        try {
          let q = supabase
            .from("flight_plans")
            .select("id, name, description, trigger_status, is_active, is_system, flight_plan_steps(step_order, delay_days, action_type, template)")
            .eq("user_id", userId)
            .order("created_at", { ascending: false });

          if (query) q = q.ilike("name", `%${query}%`);
          if (activeOnly) q = q.eq("is_active", true);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return "No flight plans found.";

          return data.map((p: Record<string, unknown>) => {
            const steps = (p.flight_plan_steps as { step_order: number; delay_days: number; action_type: string; template: string }[]) ?? [];
            return `• ${p.name} (ID: ${p.id}) — ${p.is_active ? "🟢 Active" : "⚪ Inactive"}${p.trigger_status ? ` — triggers on ${p.trigger_status}` : ""} — ${steps.length} steps${steps.length > 0 ? `\n  ${steps.map(s => `Day ${s.delay_days}: ${s.action_type} — "${s.template}"`).join("\n  ")}` : ""}`;
          }).join("\n\n");
        } catch { return "Flight plan search temporarily unavailable."; }
      },
    }),

    // ── SEARCH: Listing Appointments ──────────────────────────────────────────
    searchListingAppointments: tool({
      description: "Search listing appointments by address, client, or status. Use to find appointment IDs before updating.",
      inputSchema: z.object({
        query: z.string().optional().describe("Property address or client name to search for"),
        status: z.enum(["scheduled", "active", "sold", "expired", "withdrawn", "lost"]).optional().describe("Filter by status"),
      }),
      execute: async ({ query, status }) => {
        try {
          let q = supabase
            .from("listing_appointments")
            .select("id, property_address, appointment_date, status, estimated_list_price, actual_list_price, actual_sale_price, go_live_date, client_id, clients(name)")
            .eq("user_id", userId)
            .order("appointment_date", { ascending: false })
            .limit(10);

          if (status) q = q.eq("status", status);
          if (query) q = q.or(`property_address.ilike.%${query}%`);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return "No listing appointments found.";

          return data.map((a: Record<string, unknown>) => {
            const client = a.clients as { name: string } | { name: string }[] | null;
            const clientName = client ? (Array.isArray(client) ? client[0]?.name : client.name) : "No client";
            return `• ${a.property_address || "No address"} (ID: ${a.id}) — ${clientName} — ${a.status} — date: ${a.appointment_date}${a.go_live_date ? ` — ${a.status === "scheduled" ? "expected on the market by" : "on the market since"} ${a.go_live_date}` : ""}${a.actual_list_price ? ` — listed at $${Number(a.actual_list_price).toLocaleString()}` : a.estimated_list_price ? ` — est. $${Number(a.estimated_list_price).toLocaleString()}` : ""}`;
          }).join("\n");
        } catch { return "Listing appointment search temporarily unavailable."; }
      },
    }),

    // ── SEARCH: Property Showings ─────────────────────────────────────────────
    searchPropertyShowings: tool({
      description: "Search property showings by address, client, or date range. Use to find showing IDs before updating or deleting.",
      inputSchema: z.object({
        query: z.string().optional().describe("Property address to search for"),
        clientId: z.string().uuid().optional().describe("Filter by client UUID"),
        startDate: z.string().optional().describe("Start date (YYYY-MM-DD)"),
        endDate: z.string().optional().describe("End date (YYYY-MM-DD)"),
      }),
      execute: async ({ query, clientId, startDate, endDate }) => {
        try {
          let q = supabase
            .from("property_showings")
            .select("id, property_address, showing_date, client_rating, listing_price, notes, client_id, clients(name)")
            .eq("user_id", userId)
            .order("showing_date", { ascending: false })
            .limit(15);

          if (query) q = q.ilike("property_address", `%${query}%`);
          if (clientId) q = q.eq("client_id", clientId);
          if (startDate) q = q.gte("showing_date", startDate);
          if (endDate) q = q.lte("showing_date", endDate);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return "No property showings found.";

          return data.map((s: Record<string, unknown>) => {
            const client = s.clients as { name: string } | { name: string }[] | null;
            const clientName = client ? (Array.isArray(client) ? client[0]?.name : client.name) : "Unknown";
            return `• ${s.property_address} (ID: ${s.id}) — ${clientName} — ${s.showing_date} — ${s.client_rating ? `${s.client_rating}/5` : "unrated"}${s.listing_price ? ` — $${Number(s.listing_price).toLocaleString()}` : ""}${s.notes ? ` — "${s.notes}"` : ""}`;
          }).join("\n");
        } catch { return "Property showing search temporarily unavailable."; }
      },
    }),

    // ── SEARCH: Recurring Expenses ────────────────────────────────────────────
    searchRecurringExpenses: tool({
      description: "Search recurring expenses by vendor name. Use to find IDs before updating, ending, pausing, or deleting. Each line gives the amount as charged with the GST/HST recorded inside it (or that none is recorded), and states whether the expense is active, ended (its end date has passed; the charges up to that date still count) or paused (counts in no total).",
      inputSchema: z.object({
        query: z.string().optional().describe("Vendor/name keyword to search for"),
        activeOnly: z.boolean().optional().describe("Leave out paused recurring expenses (ended ones are still listed)"),
      }),
      execute: async ({ query, activeOnly }) => {
        try {
          let q = supabase
            .from("recurring_expenses")
            .select("id, name, amount, hst_amount, category_key, frequency, day_of_month, is_active, start_date, end_date, notes")
            .eq("user_id", userId)
            .order("name");

          if (query) q = q.ilike("name", `%${query}%`);
          if (activeOnly) q = q.eq("is_active", true);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return query ? `No recurring expenses found matching "${query}".` : "No recurring expenses found.";

          const today = atlanticNoon();
          return data.map((r: Record<string, unknown>) => {
            const per = r.frequency === "annual" ? "year" : r.frequency === "quarterly" ? "quarter" : "month";
            // What the GST34 pre-fill claims on each charge (hst_amount), as recorded.
            const hst = Number(r.hst_amount ?? 0);
            const tax = hst > 0 ? ` incl. $${hst.toFixed(2)} GST/HST` : ", no GST/HST recorded";
            const endDate = typeof r.end_date === "string" ? r.end_date : null;
            const status = !r.is_active
              ? "⚪ Paused"
              : recurringHasEnded({ end_date: endDate }, today)
                ? `⏹ Ended ${endDate}`
                : `🟢 Active${endDate ? `, ends ${endDate}` : ""}`;
            return `• ${r.name} (ID: ${r.id}) — $${Number(r.amount).toFixed(2)}/${per}${tax} (day ${r.day_of_month}) — ${receiptCategoryFullLabel(typeof r.category_key === "string" ? r.category_key : null)} — ${status}${r.notes ? ` — "${r.notes}"` : ""}`;
          }).join("\n");
        } catch { return "Recurring expense search temporarily unavailable."; }
      },
    }),

    // ── SEARCH: Archived Clients (Hangar) ─────────────────────────────────────
    searchArchivedClients: tool({
      description: "Search archived clients in the Hangar by name. Use when the user asks 'find [name] in the Hangar', 'who have I archived?', or before unarchiving a client.",
      inputSchema: z.object({
        query: z.string().optional().describe("Client name to search for (leave empty to list recent archives)"),
      }),
      execute: async ({ query }) => {
        try {
          let q = supabase
            .from("clients")
            .select("id, name, archived_at, archive_reason, email, phone")
            .eq("user_id", userId)
            .not("archived_at", "is", null)
            .order("archived_at", { ascending: false })
            .limit(10);

          if (query) q = q.ilike("name", `%${query}%`);

          const { data, error } = await q;
          if (error) return `Search failed: ${error.message}`;
          if (!data || data.length === 0) return query ? `No archived clients found matching "${query}".` : "No archived clients in the Hangar.";

          return `Found ${data.length} archived client${data.length === 1 ? "" : "s"} in the Hangar:\n` +
            data.map((c: Record<string, unknown>) =>
              `• ${c.name} (ID: ${c.id}) — archived ${c.archived_at ? new Date(c.archived_at as string).toLocaleDateString("en-CA", { timeZone: APP_TIME_ZONE }) : "unknown"}${c.archive_reason ? ` — reason: ${c.archive_reason}` : ""}`
            ).join("\n");
        } catch { return "Archived client search temporarily unavailable."; }
      },
    }),

    // ── UPDATE: Mileage entry ─────────────────────────────────────────────────
    updateMileage: tool({
      description: "Update a mileage log entry: km, date, locations, purpose or the odometer at its start and end. Use searchMileageLogs first to find the entry ID. The trip after the change is checked like a new one (km over 0 and at most 5,000, km that agree with the odometer readings), and CRA's allowance rate stored on it follows the trip's year.",
      inputSchema: z.object({
        mileageId: z.string().uuid().describe("The mileage log UUID"),
        km: z.number().optional().describe("Updated kilometres"),
        tripDate: z.string().optional().describe("Updated date (YYYY-MM-DD)"),
        fromLocation: z.string().optional().describe("Updated from location"),
        toLocation: z.string().optional().describe("Updated to location"),
        purpose: z.string().optional().describe("Updated purpose"),
        odometerStart: z.number().nonnegative().optional().describe("Updated odometer at the start of the trip, in km"),
        odometerEnd: z.number().nonnegative().optional().describe("Updated odometer at the end of the trip, in km"),
      }),
      execute: async ({ mileageId, km, tripDate, fromLocation, toLocation, purpose, odometerStart, odometerEnd }) => {
        try {
          const changed: string[] = [];
          if (km !== undefined) changed.push(`km → ${km}`);
          if (tripDate) changed.push(`date → ${tripDate}`);
          if (fromLocation) changed.push(`from → ${fromLocation}`);
          if (toLocation) changed.push(`to → ${toLocation}`);
          if (purpose) changed.push(`purpose → ${purpose}`);
          if (odometerStart !== undefined || odometerEnd !== undefined) changed.push("odometer");
          if (changed.length === 0) return "No changes specified.";
          // Core writer (record-writers): the same checks as a new trip.
          const out = await updateMileageWrite(supabase, userId, {
            mileageId,
            km,
            tripDate: tripDate || undefined,
            fromLocation: fromLocation || undefined,
            toLocation: toLocation || undefined,
            purpose: purpose || undefined,
            odometerStart,
            odometerEnd,
          });
          if (!out.ok) return `Failed to update mileage: ${out.message}`;
          return `✓ Mileage entry updated: ${changed.join(", ")}. The year's km and the logbook figures use the new value.`;
        } catch { return unsureWrite("update the mileage"); }
      },
    }),

    // ── DELETE: Mileage entry ─────────────────────────────────────────────────
    deleteMileage: tool({
      description: "Delete a mileage log entry. Use searchMileageLogs first to find the entry ID. Gated by the approval card.",
      inputSchema: z.object({
        mileageId: z.string().uuid().describe("The mileage log UUID"),
        tripDescription: z.string().describe("Brief description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ mileageId, tripDescription }) => {
        try {
          const { error } = await supabase
            .from("mileage_logs")
            .delete()
            .eq("id", mileageId)
            .eq("user_id", userId);

          if (error) return `Failed to delete mileage: ${error.message}`;
          return `✓ Mileage entry deleted: ${tripDescription}. The year's km and the logbook figures no longer count it.`;
        } catch { return unsureWrite("delete the mileage"); }
      },
    }),

    // ── DELETE: Contact task ──────────────────────────────────────────────────
    deleteContactTask: tool({
      description: "Delete a contact task. Use searchContactTasks first to find the task ID. Gated by the approval card.",
      inputSchema: z.object({
        taskId: z.string().uuid().describe("The task UUID"),
        taskTitle: z.string().describe("Task title for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ taskId, taskTitle }) => {
        try {
          const { error } = await supabase
            .from("contact_tasks")
            .delete()
            .eq("id", taskId)
            .eq("user_id", userId);

          if (error) return `Failed to delete task: ${error.message}`;
          return `✓ Task "${taskTitle}" deleted.`;
        } catch { return unsureWrite("delete the task"); }
      },
    }),

    // ── DELETE: Referral ──────────────────────────────────────────────────────
    deleteReferral: tool({
      description: "Delete a referral record. Use searchReferrals first to find the referral ID. Gated by the approval card.",
      inputSchema: z.object({
        referralId: z.string().uuid().describe("The referral UUID"),
        referralDescription: z.string().describe("Description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ referralId, referralDescription }) => {
        try {
          const { error } = await supabase
            .from("referrals")
            .delete()
            .eq("id", referralId)
            .eq("user_id", userId);

          if (error) return `Failed to delete referral: ${error.message}`;
          return `✓ Referral deleted — ${referralDescription}. View remaining referrals at **Referrals** (/referrals).`;
        } catch { return unsureWrite("delete the referral"); }
      },
    }),

    // ── DELETE: Listing appointment ───────────────────────────────────────────
    deleteListingAppointment: tool({
      description: "Delete a listing appointment. Use searchListingAppointments first to find the ID. Gated by the approval card.",
      inputSchema: z.object({
        appointmentId: z.string().uuid().describe("The listing appointment UUID"),
        appointmentDescription: z.string().describe("Description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ appointmentId, appointmentDescription }) => {
        try {
          const { error } = await supabase
            .from("listing_appointments")
            .delete()
            .eq("id", appointmentId)
            .eq("user_id", userId);

          if (error) return `Failed to delete appointment: ${error.message}`;
          return `✓ Listing appointment deleted — ${appointmentDescription}.`;
        } catch { return unsureWrite("delete the listing appointment"); }
      },
    }),

    // ── UPDATE: Property showing ──────────────────────────────────────────────
    updatePropertyShowing: tool({
      description: "Update a property showing — change rating, notes, or listing price. Use searchPropertyShowings first to find the showing ID.",
      inputSchema: z.object({
        showingId: z.string().uuid().describe("The property showing UUID"),
        clientRating: z.number().min(1).max(5).optional().describe("Updated rating (1-5)"),
        listingPrice: z.number().optional().describe("Updated listing price"),
        notes: z.string().optional().describe("Updated notes"),
      }),
      execute: async ({ showingId, clientRating, listingPrice, notes }) => {
        try {
          const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
          const changed: string[] = [];

          if (clientRating !== undefined) { updates.client_rating = clientRating; changed.push(`rating → ${clientRating}/5`); }
          if (listingPrice !== undefined) { updates.listing_price = listingPrice; changed.push(`price → $${listingPrice.toLocaleString()}`); }
          if (notes !== undefined) { updates.notes = notes; changed.push("notes updated"); }

          if (changed.length === 0) return "No changes specified.";

          const { error } = await supabase
            .from("property_showings")
            .update(updates)
            .eq("id", showingId)
            .eq("user_id", userId);

          if (error) return `Failed to update showing: ${error.message}`;
          return `✓ Property showing updated: ${changed.join(", ")}.`;
        } catch { return unsureWrite("update the property showing"); }
      },
    }),

    // ── DELETE: Property showing ───────────────────────────────────────────��──
    deletePropertyShowing: tool({
      description: "Delete a property showing record. Use searchPropertyShowings first to find the showing ID. Gated by the approval card.",
      inputSchema: z.object({
        showingId: z.string().uuid().describe("The property showing UUID"),
        showingDescription: z.string().describe("Description for the approval card"),
      }),
      needsApproval: true,
      execute: async ({ showingId, showingDescription }) => {
        try {
          const { error } = await supabase
            .from("property_showings")
            .delete()
            .eq("id", showingId)
            .eq("user_id", userId);

          if (error) return `Failed to delete showing: ${error.message}`;
          return `✓ Property showing deleted — ${showingDescription}.`;
        } catch { return unsureWrite("delete the property showing"); }
      },
    }),

    // ─────────────────────────────────────────────────────────────────────────
    // DRAFTING TOOLS (Phase 2.2 — Captain + Dispatcher only)
    //
    // These four tools wrap the on-demand drafting routes so the Flight Crew
    // can produce drafts conversationally. All four are DRAFTS ONLY — nothing
    // is auto-sent. Outreach + newsletter writes go to their existing queue
    // tables with status="ready", visible in Flight Control. Listing
    // descriptions and social posts return inline (no DB persistence).
    //
    // Persona partitioning is enforced in createPersonaAgentTools below:
    //   - Dispatcher: draftOutreachForClient, draftListingDescription
    //   - Captain:    draftNewsletter, draftSocialPost
    //
    // Tools share their core logic with the API routes through
    // @/lib/ai/draft-services so prompt engineering and DB writes live in
    // exactly one place.
    // ─────────────────────────────────────────────────────────────────────────

    // ── DRAFT OUTREACH FOR CLIENT (Dispatcher) ───────────────────────────────
    draftOutreachForClient: tool({
      description: "Draft a personalized outreach message for a specific client based on their situation and the touchpoint type. Use searchClients first to resolve the client_id. The message is written to Flight Control as a DRAFT — it is NEVER sent automatically; the agent reviews and sends it. Choose the opportunity_type that matches the touchpoint reason (birthday, closing anniversary, mortgage renewal due/window, past-client check-in, timeframe approaching for active buyer/seller, property value milestone, review request or referral ask after a closed deal, consent_lapsing to ask permission to keep in touch before a past client's implied consent ends). CASL: the client's consent is checked first (core consentStatus). Unsubscribed clients, and past clients whose implied consent lapsed with no express consent on record, get 'call instead'.",
      inputSchema: z.object({
        client_id: z.string().uuid().describe("The client UUID — get this from searchClients first"),
        opportunity_type: z.enum([
          "birthday",
          "closing_anniversary",
          "mortgage_renewal_due",
          "mortgage_renewal_window",
          "past_client_check_in",
          "timeframe_approaching",
          "property_value_milestone",
          "review_request",
          "referral_ask",
          "consent_lapsing",
        ]).describe("Which kind of touchpoint to draft. consent_lapsing = ask a past client whether they'd like to keep hearing from the agent, before their implied consent from the purchase ends"),
      }),
      execute: async ({ client_id, opportunity_type }) => {
        try {
          const result = await draftOutreachForClientService({
            supabase,
            userId,
            clientId: client_id,
            opportunityType: opportunity_type as OutreachOpportunityType,
          });

          const who = result.clientName || "this client";

          if (result.status === "created") {
            return `✓ Outreach draft created for ${who} (${opportunity_type.replace(/_/g, " ")}). Review it in **Flight Control → Outreach Queue** before sending.`;
          }
          if (result.status === "existing") {
            return `An outreach draft for ${who} on this same opportunity already exists. Open **Flight Control → Outreach Queue** to review or send it.`;
          }
          if (result.status === "call_only") {
            // CASL: relay as-is. Do not write the email in chat instead.
            return `No email drafted. ${result.reason}`;
          }
          // queued — either AI unavailable or a validation problem (no birthdate, no close date, etc.)
          if (result.reason && !result.queueItemId) {
            return `Couldn't draft outreach for ${who}: ${result.reason}.`;
          }
          return `Outreach draft for ${who} is queued — the AI service was unavailable. The cron retry will pick it up. Check **Flight Control → Outreach Queue** shortly.`;
        } catch (err) {
          console.error("[tool/draftOutreachForClient] error:", err);
          return "Drafting outreach failed. Try again in a moment, or draft it manually from Flight Control.";
        }
      },
    }),

    // ── DRAFT CLIENT TEXTS (Dispatcher) — text queue, 00179 ───────────────────
    draftClientTexts: tool({
      description: "Draft a short text message (SMS) for each of 1 to 10 specific clients. Use searchClients first to resolve the client_ids. Each text lands in the Agent Runway iPhone app (Flight Control → Texts: Today → Messages ready, or Today → Go to → Flight Control); the agent sends each one from their phone, where Messages opens with the number and text filled in and they tap Send. Nothing is sent automatically. purpose: check_in (a personal check-in), market_update (offers to send what homes in their area are selling for; never states numbers), custom (pass note with what the agent wants to say). consent_request (asks a past client whether they'd like to keep getting the odd text, only while their implied consent still holds). Same CASL rules as email, on the text channel: clients who unsubscribed from texts, and past clients whose last deal closed 2+ years ago with no express text consent on record, get 'call instead'.",
      inputSchema: z.object({
        client_ids: z.array(z.string().uuid()).min(1).max(MAX_TEXT_DRAFTS_PER_REQUEST).describe("Client UUIDs from searchClients"),
        purpose: z.enum(TEXT_PURPOSES).describe("check_in, market_update, custom or consent_request"),
        note: z.string().max(500).optional().describe("What the agent wants to say. Required for custom; optional context otherwise."),
      }),
      execute: async ({ client_ids, purpose, note }) => {
        try {
          if (purpose === "custom" && !note?.trim()) {
            return "Tell me what you'd like the text to say, and I'll draft it.";
          }
          const results: DraftTextResult[] = [];
          for (const clientId of [...new Set(client_ids)]) {
            results.push(await draftTextForClient({ supabase, userId, clientId, purpose, note: note ?? null }));
          }
          const drafted = results.filter((r) => r.status === "created" || (r.status === "existing" && !r.reason));
          const callOnly = results.filter((r) => r.status === "call_only");
          const other = results.filter((r) => r.status === "skipped" || (r.status === "existing" && r.reason));
          const lines: string[] = [];
          if (drafted.length > 0) {
            lines.push(`✓ ${drafted.length} text${drafted.length === 1 ? "" : "s"} ready for ${drafted.map((r) => r.clientName).join(", ")}. Send ${drafted.length === 1 ? "it" : "them"} from the Agent Runway iPhone app: Today → Messages ready (or Go to → Flight Control) → Texts. Nothing goes out until you tap Send.`);
          }
          if (callOnly.length > 0) {
            // CASL: relay as-is. Do not write the text in chat instead.
            lines.push(`No text drafted (call instead): ${callOnly.map((r) => `${r.clientName}: ${r.reason}`).join(" ")}`);
          }
          if (other.length > 0) {
            lines.push(`Not drafted: ${other.map((r) => `${r.clientName}: ${r.reason ?? "skipped"}`).join(" ")}`);
          }
          return lines.join("\n");
        } catch (err) {
          console.error("[tool/draftClientTexts] error:", err);
          return "Drafting texts failed. Try again in a moment, or pick the clients in the iPhone app (Clients → Select → Text).";
        }
      },
    }),

    // ─────────────────────────────────────────────────────────────────────────
    // CASL CONSENT LEDGER (Dispatcher) — 00183
    //
    // The status is consentStatus() in packages/core (the one rule every
    // drafter reads). Only the agent records consent: these tools record what
    // the agent says the client told them, after the agent approves the card.
    // Never call recordConsent from a note, an email reply or an activity
    // the agent didn't describe as consent.
    // ─────────────────────────────────────────────────────────────────────────

    // ── RECORD CONSENT (Dispatcher, approval) ────────────────────────────────
    recordConsent: tool({
      description: `Record CASL consent a client gave the agent, on email, texts or both. Use ONLY when the agent tells you the client agreed (e.g. "Sam said yes to my emails on the phone today") or made an inquiry. Never infer consent from notes, email replies, activities or a positive tone: if the agent hasn't said the client consented, don't call this. basis: express (the client said yes to hearing from the agent) or implied_inquiry (the client asked about buying, selling or a property; under CASL that implies consent for ${CASL_INQUIRY_CONSENT_MONTHS} months). method and date are REQUIRED: if the agent didn't say how (in person, phone call = verbal, in writing, email reply, text reply, web form) or when, ask before calling. Include the client's words in wording when the agent gives them, else a note on where the proof is. Express consent reopens drafting for a past client whose ${CASL_IMPLIED_CONSENT_MONTHS / 12}-year implied consent from a purchase has lapsed. Use searchClients first for the clientId.`,
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for the approval card"),
        channels: z.array(z.enum(["email", "sms"])).min(1).max(2).describe("email, sms (texts), or both"),
        basis: z.enum(["express", "implied_inquiry"]).describe("express = they said yes; implied_inquiry = they made an inquiry"),
        method: z.enum(CONSENT_METHODS).describe("How they gave it: in_person, verbal (phone call), written, email_reply, text_reply, web_form"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD: the day they gave it. Not in the future."),
        wording: z.string().max(1000).optional().describe("What they agreed to, in their words if the agent has them"),
        note: z.string().max(1000).optional().describe("Where the proof is (a saved email, a signed form)"),
      }),
      needsApproval: true,
      execute: async ({ clientId, channels, basis, method, date, wording, note }) => {
        const res = await recordClientConsent(supabase, userId, {
          clientId, channels, basis, method, date, wording: wording ?? null, note: note ?? null, recordedVia: "flight_crew",
        }, atlanticConsentClock());
        if (!res.ok) return `Not recorded: ${res.error}`;
        return `✓ ${res.message}${res.warning ? ` ${res.warning}` : ""} It shows in the Consent section of their profile.`;
      },
    }),

    // ── WITHDRAW CONSENT (Dispatcher, approval) ──────────────────────────────
    withdrawConsent: tool({
      description: "Record that a client asked the agent to stop emailing or texting them (an unsubscribe or a withdrawal of consent), on email, texts or both. Use when the agent tells you the client said so ('Pat asked me to stop texting her'). method and date are REQUIRED: ask how (in person, phone call = verbal, in writing, email reply, text reply, web form) and when if the agent didn't say. Afterwards Agent Runway drafts nothing on those channels for them, and drafts already waiting are skipped. Under CASL an unsubscribe takes effect without delay (10 business days at the latest).",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client UUID from searchClients"),
        clientName: z.string().describe("Client name for the approval card"),
        channels: z.array(z.enum(["email", "sms"])).min(1).max(2).describe("email, sms (texts), or both"),
        method: z.enum(CONSENT_METHODS).describe("How they asked: in_person, verbal (phone call), written, email_reply, text_reply, web_form"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD: the day they asked. Not in the future."),
        note: z.string().max(1000).optional().describe("Optional context"),
      }),
      needsApproval: true,
      execute: async ({ clientId, channels, method, date, note }) => {
        const res = await withdrawClientConsent(supabase, userId, {
          clientId, channels, method, date, note: note ?? null, recordedVia: "flight_crew",
        }, atlanticConsentClock());
        if (!res.ok) return `Not recorded: ${res.error}`;
        return `✓ ${res.message}${res.warning ? ` ${res.warning}` : ""}`;
      },
    }),

    // ── LIST CONSENT LAPSING (Dispatcher, read) ──────────────────────────────
    listConsentLapsing: tool({
      description: `List past clients whose CASL implied consent from their purchase (${CASL_IMPLIED_CONSENT_MONTHS / 12} years from their last closing) ends within the next N days (default ${CONSENT_LAPSING_WARNING_DAYS}), and those whose consent ended in the last ${CONSENT_LAPSED_CALL_DAYS} days. Clients with express consent on record or who unsubscribed are left out. Use when the agent asks whose consent is running out, who to ask for permission to keep in touch, or about Flight Control's consent cards. Before the end date, a consent request can be drafted (draftOutreachForClient with opportunity_type consent_lapsing, or draftClientTexts with purpose consent_request); after it, the ask is a phone call because a request for consent is itself a commercial message under CASL.`,
      inputSchema: z.object({
        days: z.number().int().min(1).max(180).optional().describe(`Look this many days ahead (default ${CONSENT_LAPSING_WARNING_DAYS})`),
      }),
      execute: async ({ days }) => {
        try {
          const ahead = days ?? CONSENT_LAPSING_WARNING_DAYS;
          const [clientsRes, recordsRes, coPartiesRes, ledger] = await Promise.all([
            fetchAllRows<{ id: string; name: string | null; email_opt_out_at: string | null; sms_opt_out_at: string | null }>((from, to) =>
              supabase.from("clients").select("id, name, email_opt_out_at, sms_opt_out_at")
                .eq("user_id", userId).is("archived_at", null).order("id").range(from, to)),
            fetchAllRows<{ id: string; client_id: string | null; close_date: string | null; condition_status: string | null }>((from, to) =>
              supabase.from("client_records").select("id, client_id, close_date, condition_status")
                .eq("user_id", userId).not("close_date", "is", null).not("client_id", "is", null).order("id").range(from, to)),
            fetchAllRows<{ client_record_id: string; co_client_id: string }>((from, to) =>
              supabase.from("client_record_co_parties").select("id, client_record_id, co_client_id")
                .eq("user_id", userId).order("id").range(from, to)),
            fetchConsentLedger(supabase, userId),
          ]);
          const failed = clientsRes.error ?? recordsRes.error ?? coPartiesRes.error;
          if (failed) return "Couldn't read consent records right now. Try again in a moment.";

          const today = atlanticISODate();
          const names = new Map((clientsRes.data ?? []).map((c) => [c.id, c.name?.trim() || "Unnamed client"]));
          const inputs = consentInputsFor(clientsRes.data ?? [], recordsRes.data ?? [], coPartiesRes.data ?? [], ledger);
          const soon: string[] = [];
          const ended: string[] = [];
          const rows: { lapses: string; line: string; soon: boolean }[] = [];
          for (const [id, input] of inputs) {
            const email = consentStatus({ ...input, today }).email;
            if (email.basis !== "purchase" || !email.lapsesOn) continue;
            if (email.state === "implied" && (email.daysLeft ?? Infinity) <= ahead) {
              rows.push({ lapses: email.lapsesOn, soon: true, line: `${names.get(id)}: implied consent ends ${formatConsentDay(email.lapsesOn)} (${email.daysLeft} day${email.daysLeft === 1 ? "" : "s"}); last deal closed ${email.since}` });
            } else if (email.state === "lapsed" && daysBetweenISO(email.lapsesOn, today) < CONSENT_LAPSED_CALL_DAYS) {
              rows.push({ lapses: email.lapsesOn, soon: false, line: `${names.get(id)}: implied consent ended ${formatConsentDay(email.lapsesOn)}; ask by phone` });
            }
          }
          rows.sort((a, b) => a.lapses.localeCompare(b.lapses));
          for (const r of rows) (r.soon ? soon : ended).push(`- ${r.line}`);
          if (soon.length === 0 && ended.length === 0) {
            return `No past client's implied consent from a purchase ends in the next ${ahead} days, and none ended in the last ${CONSENT_LAPSED_CALL_DAYS}.`;
          }
          return [
            soon.length ? `Ending in the next ${ahead} days (a consent request can still go by email or text):\n${soon.join("\n")}` : null,
            ended.length ? `Ended in the last ${CONSENT_LAPSED_CALL_DAYS} days (call to ask; a consent request is a commercial message too):\n${ended.join("\n")}` : null,
            "A yes is recorded with recordConsent (how and when are required).",
          ].filter(Boolean).join("\n\n");
        } catch (err) {
          console.error("[tool/listConsentLapsing] error:", err);
          return "Couldn't read consent records right now. Try again in a moment.";
        }
      },
    }),

    // ─────────────────────────────────────────────────────────────────────────
    // NEXT UP (phone dashboard, 2026-10-19)
    //
    // Today's handful is Flight Control's pick, pinned per client
    // (lib/crm/next-up-handful.ts): the same people the iPhone app's Next up,
    // web Flight Control Scan and the MCP server show. getNextUp reads the
    // payload the phone gets (buildNextUpPayload, persist off): no model call
    // and no write. Skip, Later and Stop are stored once
    // (flight_control_dismissals) and honoured on every surface and by the
    // nightly drafts. They write through core record-writers on this client,
    // so they land on the AI ledger (withWriteLedger) like any Flight Crew
    // write. They are the agent's choice: the approval card is the gate.
    // ─────────────────────────────────────────────────────────────────────────

    // ── GET NEXT UP (Captain + Dispatcher, read) ─────────────────────────────
    getNextUp: tool({
      description: `Today's Next up, as the Agent Runway iPhone app's dashboard shows it: today's handful (up to ${HANDFUL_TARGET} clients Flight Control picks, the same people Flight Control Scan and the Claude Connector show; only for a real reason on record, so the list can be short or empty; never add anyone to it), each with Flight Control's reason, why now, and how the phone offers to reach them (text, call only with the CASL reason, or no number); family_and_friends, up to 2 people due their quarterly personal check-in (just to say hello: never bring real estate into it, and never count them in the handful); the clients on Later and when they come back; how many on today's list are done (target is the size of that list); and the counts that always go on top (new leads under ${NEW_LEAD_HOURS} hours old with no contact yet, overdue Checklist items, deal deadlines within ${DEAL_DEADLINE_DAYS} days). Use when the agent asks who to call or text today, what's next, or who's on today's list. Relay each reason as given. Read only: nothing is drafted or saved. A client stays on the handful until the agent contacts, skips, stops or archives them; a client on Later keeps their place.`,
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const now = new Date();
          const payload = await buildNextUpPayload(userId, supabase, { persist: false, now });
          return JSON.stringify(nextUpForChat(payload, now), null, 2);
        } catch (err) {
          console.error("[tool/getNextUp] error:", err);
          return "Couldn't read today's Next up right now. Try again in a moment, or open the iPhone app's dashboard.";
        }
      },
    }),

    // ── SKIP SUGGESTED CLIENT (Dispatcher, approval) ──────────────────────────
    skipSuggestedClient: tool({
      description: "Skip one of today's suggested clients this time, after the agent asks to (the approval card is the gate; never call it unasked). It covers this one reason only, the occurrence today's handful shows (this birthday, this check-in); the client comes back at their next reason to reach out. Only for someone in today's handful or family_and_friends (getNextUp). Saved once and honoured on the iPhone app, Flight Control Scan, the nightly drafts and here.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client's id from getNextUp"),
      }),
      needsApproval: true,
      execute: async ({ clientId }) => {
        try {
          const found = await readClientForSuggestion(supabase, userId, clientId);
          if (!found.ok) return found.message;
          const payload = await buildNextUpPayload(userId, supabase, { persist: false, now: new Date() });
          const pick = [...payload.handful, ...(payload.check_ins ?? [])].find((h) => h.client_id === clientId);
          if (!pick) return `${found.name} isn't in today's suggestions.`;
          const res = await writeSuggestionSkip(supabase, userId, {
            client_id:        clientId,
            opportunity_type: pick.opportunity_type,
            trigger_date:     pick.trigger_date,
          });
          if (!res.ok) return `Not saved: ${res.message}`;
          return `✓ Skipped ${found.name} this time. They come back at their next reason to reach out.`;
        } catch (err) {
          console.error("[tool/skipSuggestedClient] error:", err);
          return "Couldn't skip the suggestion right now. Try again in a moment.";
        }
      },
    }),

    // ── SNOOZE SUGGESTED CLIENT (Dispatcher, approval) ────────────────────────
    snoozeSuggestedClient: tool({
      description: `Put a client on Later, after the agent asks to (the approval card is the gate; never call it unasked): no suggestions for them on the iPhone app, Flight Control Scan or the nightly drafts until then. until: in_an_hour, tonight (${LATER_TONIGHT_HOUR}:00 Atlantic; not offered from ${LATER_TONIGHT_HOUR}:00 on) or tomorrow (${String(LATER_TOMORROW_HOUR).padStart(2, "0")}:00 Atlantic). A client on Later keeps their place in today's handful. If their suggestions are already stopped, nothing changes and the reply says until when. Any client in the agent's CRM who isn't in the Hangar.`,
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client's id from getNextUp or searchClients"),
        until: z.enum(LATER_CHOICES).describe("in_an_hour, tonight or tomorrow"),
      }),
      needsApproval: true,
      execute: async ({ clientId, until }) => {
        try {
          const now = new Date();
          if (!laterChoices(now).includes(until)) {
            return `Tonight isn't ahead any more: it's past ${LATER_TONIGHT_HOUR}:00 Atlantic. Offer in_an_hour or tomorrow instead.`;
          }
          const found = await readClientForSuggestion(supabase, userId, clientId);
          if (!found.ok) return found.message;
          if (found.archived) return hangarRefusal(found.name);
          const at = laterUntil(until, now);
          const res = await writeSuggestionHold(
            supabase, userId,
            { clientId, clientName: found.name, kind: "later", until: at },
            atlanticISODate(now), now,
          );
          // A running Stop: nothing was written. Relay it; never claim a Later.
          if (res.stoppedUntil) return `Nothing changed: ${res.message}`;
          if (!res.ok) return `Not saved: ${res.message}`;
          return `✓ ${found.name} is on Later until ${atlanticTimeInWords(at, now)}: no suggestions for them until then.`;
        } catch (err) {
          console.error("[tool/snoozeSuggestedClient] error:", err);
          return "Couldn't put the client on Later right now. Try again in a moment.";
        }
      },
    }),

    // ── STOP SUGGESTING CLIENT (Dispatcher, approval) ─────────────────────────
    stopSuggestingClient: tool({
      description: "Stop suggesting a client, after the agent asks to (the approval card is the gate; never call it unasked). duration 3_months or 6_months: no suggestions for them on the iPhone app, Flight Control Scan or the nightly drafts until then, except a consent-lapsing notice (the CASL ask has a deadline, so Stop never hides it). duration hangar: moves them to the Hangar (archived), which hides them everywhere; they can be restored from the Hangar in the CRM. Any client in the agent's CRM who isn't already in the Hangar.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("The client's id from getNextUp or searchClients"),
        duration: z.enum(STOP_CHOICES).describe("3_months, 6_months or hangar"),
      }),
      needsApproval: true,
      execute: async ({ clientId, duration }) => {
        try {
          const now = new Date();
          const found = await readClientForSuggestion(supabase, userId, clientId);
          if (!found.ok) return found.message;
          if (found.archived) return hangarRefusal(found.name);
          if (duration === "hangar") {
            const res = await writeClientToHangar(supabase, userId, { clientId, clientName: found.name });
            if (!res.ok) return `Not saved: ${res.message}`;
            return `✓ ${res.message} They aren't suggested anywhere while they're there.`;
          }
          const res = await writeSuggestionHold(
            supabase, userId,
            { clientId, clientName: found.name, kind: "stop", until: stopUntil(duration, now) },
            atlanticISODate(now), now,
          );
          if (!res.ok) return `Not saved: ${res.message}`;
          return `✓ ${res.message} Stop doesn't hide a consent-lapsing notice.`;
        } catch (err) {
          console.error("[tool/stopSuggestingClient] error:", err);
          return "Couldn't stop the suggestions right now. Try again in a moment.";
        }
      },
    }),

    // ── DRAFT LISTING DESCRIPTION (Dispatcher) ────────────────────────────────
    draftListingDescription: tool({
      description: "Draft a listing description and paired social post for a client's property. Pass either client_record_id (preferred — pulls specs from the transaction record) or specs (manual entry). Returns the description and social post inline. Drafts only — the agent copies the text into MLS / social platforms.",
      inputSchema: z.object({
        client_record_id: z.string().uuid().optional().describe("The client_records UUID — preferred path; pulls bedrooms / baths / sq ft / etc. automatically"),
        client_id: z.string().uuid().optional().describe("Optional: client UUID for city fallback when client_record_id has no city"),
        specs: z.object({
          address: z.string().optional().nullable(),
          bedrooms: z.number().optional().nullable(),
          bathrooms: z.number().optional().nullable(),
          square_feet: z.number().optional().nullable(),
          lot_acres: z.number().optional().nullable(),
          garage: z.boolean().optional().nullable(),
          waterfront: z.boolean().optional().nullable(),
          city: z.string().optional().nullable(),
        }).optional().describe("Manual property specs — only use if client_record_id is unavailable. Needs at least 2 fields filled."),
        no_emoji: z.boolean().optional().describe("Set true to suppress emojis in the social post"),
      }),
      execute: async ({ client_record_id, client_id, specs, no_emoji }) => {
        try {
          if (!client_record_id && !specs) {
            return "Need either a client_record_id (for an existing transaction) or manual specs to draft a listing.";
          }

          const result = await draftListingDescriptionService({
            supabase,
            userId,
            clientRecordId: client_record_id,
            clientId: client_id,
            specs,
            noEmoji: no_emoji,
          });

          if ("error" in result) return `Couldn't draft listing: ${result.error}`;

          const description = result.description?.trim() || "(no description returned)";
          const socialPost = result.socialPost?.trim() || "";

          if (socialPost) {
            return `Listing description (drafts only — paste into your MLS / website):\n\n${description}\n\n— — —\n\nPaired social post:\n\n${socialPost}`;
          }
          return `Listing description:\n\n${description}`;
        } catch (err) {
          console.error("[tool/draftListingDescription] error:", err);
          return "Drafting the listing description failed. Try again, or use the listing tools in CRM directly.";
        }
      },
    }),

    // ── DRAFT NEWSLETTER (Captain) ────────────────────────────────────────────
    draftNewsletter: tool({
      description: "Draft a broadcast email newsletter for the agent's client list. Use template='boc_rate_change' for Bank of Canada rate-change announcements (requires old_rate + new_rate as percent decimals like 4.25 and 4.00); use template='custom' for any other topic (requires the topic field). The newsletter is written to Flight Control as a DRAFT — it is NEVER sent automatically; the agent reviews and sends it.",
      inputSchema: z.object({
        template: z.enum(["boc_rate_change", "custom"]).describe("Which template to use"),
        topic: z.string().optional().describe("Required when template='custom'. A short description of what the newsletter is about (e.g. 'spring market kickoff', 'new listing in Quispamsis')"),
        old_rate: z.number().optional().describe("Required when template='boc_rate_change'. The previous overnight rate as a percent (e.g. 4.25)"),
        new_rate: z.number().optional().describe("Required when template='boc_rate_change'. The new overnight rate as a percent (e.g. 4.00)"),
        effective_date: z.string().optional().describe("Optional, boc_rate_change only. ISO date the change takes effect"),
        notes: z.string().optional().describe("Optional. Free-form notes from the agent the AI should weave in"),
      }),
      execute: async ({ template, topic, old_rate, new_rate, effective_date, notes }) => {
        try {
          const result = await draftNewsletterService({
            supabase,
            userId,
            templateType: template as NewsletterTemplateType,
            oldRate: old_rate,
            newRate: new_rate,
            effectiveDate: effective_date,
            topic,
            notes,
          });

          if ("error" in result) return `Couldn't draft newsletter: ${result.error}`;

          if (result.status === "created") {
            return `✓ Newsletter draft created. Review it in **Flight Control → Newsletters** before sending — nothing has been sent.`;
          }
          return `Newsletter is queued — the AI service was unavailable. Check **Flight Control → Newsletters** shortly.`;
        } catch (err) {
          console.error("[tool/draftNewsletter] error:", err);
          return "Drafting the newsletter failed. Try again, or draft it manually from Flight Control → Newsletters.";
        }
      },
    }),

    // ── DRAFT SOCIAL POST (Captain) ───────────────────────────────────────────
    draftSocialPost: tool({
      description: "Draft a social media post (LinkedIn / Facebook / Instagram). Pick the template that matches the moment: listing_announcement (new listing), just_sold (closed deal), open_house (upcoming open house), market_update (general market read), client_win (client milestone). Use template='custom' for anything else — context is required for custom posts. Returns the draft inline; the agent copies it to whichever platform.",
      inputSchema: z.object({
        template: z.enum([
          "listing_announcement",
          "just_sold",
          "open_house",
          "market_update",
          "client_win",
          "custom",
        ]).describe("Which template to use"),
        context: z.string().optional().describe("Optional notes the agent wants reflected. REQUIRED when template='custom'."),
        client_name: z.string().optional().describe("Optional client name (first name preferred — only used if natural to mention)"),
        property_address: z.string().optional().describe("Optional property address if the post is about a specific listing"),
      }),
      execute: async ({ template, context, client_name, property_address }) => {
        try {
          if (template === "custom" && !context?.trim()) {
            return "Need a context note for a custom social post. Tell me what the post should be about.";
          }
          const draft = await draftSocialPostService({
            userId,
            template: template as SocialPostTemplate,
            context: context?.trim() || null,
            clientName: client_name?.trim() || null,
            propertyAddress: property_address?.trim() || null,
          });
          if (!draft) return "Drafting the social post failed — the AI service may be temporarily unavailable.";
          return `Social post draft (copy this to your platform of choice):\n\n${draft}`;
        } catch (err) {
          console.error("[tool/draftSocialPost] error:", err);
          return "Drafting the social post failed. Try again in a moment.";
        }
      },
    }),

    // ── GET WORKFLOW TEMPLATES (Dispatcher) ───────────────────────────────────
    // Phase 2.3 (HML gap-closure): Flight Status workflow library. Lets
    // Dispatcher proactively suggest a templated draft when a client has
    // moved to a new stage. Read-only — does NOT generate the draft. The
    // agent clicks "Draft" in the CRM client detail panel to actually
    // generate one (or asks Dispatcher to call draftOutreachForClient for
    // the specific opportunity).
    getWorkflowTemplates: tool({
      description: "List the Flight Status workflow email templates available for a specific client based on their current Flight Status stage (Boarding / Scheduled / In-Flight / Cruising) and whether they have a closed transaction on record. Also lists any pending workflow drafts already generated for this client. Use this to proactively suggest a templated draft when the agent mentions a stage transition. This tool is read-only — to actually generate a draft, the agent clicks Draft in the CRM client profile's Flight Crew tab (Flight Plan templates).",
      inputSchema: z.object({
        client_id: z.string().uuid().describe("The client UUID — get this from searchClients first"),
      }),
      execute: async ({ client_id }) => {
        try {
          // 1. Resolve client (ownership enforced)
          const { data: client, error: clientErr } = await supabase
            .from("clients")
            .select("id, name, first_name, last_name, status")
            .eq("id", client_id)
            .eq("user_id", userId)
            .is("archived_at", null)
            .single();

          if (clientErr || !client) {
            return "Couldn't find that client (or they're archived).";
          }

          const displayName = client.name?.trim()
            || [client.first_name, client.last_name].filter(Boolean).join(" ").trim()
            || "this client";

          // 2. Has a closed deal? (drives anniversary eligibility). Rows, not a
          // count: a collapsed deal has a close date but never closed, and
          // .neq("condition_status", "collapsed") would also drop NULL rows.
          const { data: closedRows } = await supabase
            .from("client_records")
            .select("close_date, condition_status")
            .eq("client_id", client_id)
            .eq("user_id", userId)
            .not("close_date", "is", null);
          const hasClosedRecord = hasClosedDeal(closedRows ?? []);

          // 3. Map status → eligible trigger events (mirrors WorkflowSuggestionsPanel)
          const status = client.status as "boarding" | "scheduled" | "in_flight" | "cruising";
          const eligible: string[] = [];
          if (status === "boarding") eligible.push("new_lead");
          else if (status === "scheduled") eligible.push("showing_scheduled");
          else if (status === "in_flight") eligible.push("listing_active", "transaction_milestone");
          else if (status === "cruising") eligible.push("closing_day");
          if (hasClosedRecord) eligible.push("anniversary");

          if (eligible.length === 0) {
            return `${displayName} is in the ${status} stage with no closed records — no Flight Plan templates are available right now.`;
          }

          // 4. Load templates (RLS-scoped: system rows + own rows)
          const { data: templates, error: tmplErr } = await supabase
            .from("workflow_templates")
            .select("id, name, trigger_event")
            .in("trigger_event", eligible)
            .eq("is_active", true)
            .order("name");

          if (tmplErr) {
            console.error("[tool/getWorkflowTemplates] templates err:", tmplErr);
            return "Couldn't load Flight Plan templates right now.";
          }

          // 5. Pending drafts for this client
          const { data: pendingDrafts } = await supabase
            .from("workflow_drafts")
            .select("id, trigger_event, subject, generated_at")
            .eq("user_id", userId)
            .eq("client_id", client_id)
            .eq("status", "pending")
            .order("generated_at", { ascending: false })
            .limit(5);

          const lines: string[] = [];
          lines.push(`Flight Plan templates for ${displayName} (${status} stage):`);
          if (!templates || templates.length === 0) {
            lines.push("• None active.");
          } else {
            for (const t of templates) {
              lines.push(`• **${t.name}** (${t.trigger_event.replace(/_/g, " ")})`);
            }
          }

          if (pendingDrafts && pendingDrafts.length > 0) {
            lines.push("");
            lines.push(`Pending drafts already generated for ${displayName}:`);
            for (const d of pendingDrafts) {
              lines.push(`• "${d.subject}" — ${d.trigger_event.replace(/_/g, " ")}`);
            }
          }

          lines.push("");
          lines.push("To generate a draft, the agent opens the client in CRM and clicks **Draft** on the matching template — drafts only, never auto-sent.");

          return lines.join("\n");
        } catch (err) {
          console.error("[tool/getWorkflowTemplates] error:", err);
          return "Couldn't load Flight Plan templates right now.";
        }
      },
    }),

    // ── STATEMENT IMPORTS (Expenses → Imports): list, draft, explain, match, confirm
    ...createStatementImportTools(supabase, userId),
    // The email assistant's morning list (lib/ai/assistant-tools.ts).
    ...createAssistantTools(supabase, userId),
    // People I work with: realtors, lawyers, lenders (lib/ai/people-tools.ts).
    ...createPeopleTools(supabase, userId),
    // Offers, listing showings and price changes (lib/ai/offer-tools.ts).
    ...createOfferTools(supabase, userId),
    // Drives the phone noticed (lib/ai/drive-tools.ts).
    ...createDriveTools(supabase, userId),
  };
}

/**
 * Create a CORE subset of Flight Crew tools for token-constrained requests.
 * ~28 tools instead of ~75 — reduces tool definition tokens by ~60%.
 * Includes: client CRUD, pipeline basics, activity/task, recurring expenses,
 * expense/mileage/referral logging, transactions, CCA assets, listing
 * appointment updates, client summary, filters, tone, and referral linking.
 */
export function createCoreAgentTools(supabase: SupabaseClient, userId: string): ToolSet {
  const all = createAgentTools(supabase, userId);
  return {
    // Read-only
    searchClients: all.searchClients,
    searchPipelineDeals: all.searchPipelineDeals,
    searchTransactions: all.searchTransactions,
    searchExpenses: all.searchExpenses,
    searchListingAppointments: all.searchListingAppointments,
    searchCCAAssets: all.searchCCAAssets,
    searchClientsByFilter: all.searchClientsByFilter,
    getClientSummary: all.getClientSummary,
    getQuickStats: all.getQuickStats,
    // Writes (client)
    createClient: all.createClient,
    updateClientDetails: all.updateClientDetails,
    updateClientNotes: all.updateClientNotes,
    updateClientStatus: all.updateClientStatus,
    updateClientTags: all.updateClientTags,
    updateClientTone: all.updateClientTone,
    sortPeople: all.sortPeople,
    linkClientReferral: all.linkClientReferral,
    // Writes (pipeline)
    createPipelineDeal: all.createPipelineDeal,
    updatePipelineDealStage: all.updatePipelineDealStage,
    updatePipelineDealValue: all.updatePipelineDealValue,
    // Writes (activity / tasks)
    logContactActivity: all.logContactActivity,
    createContactTask: all.createContactTask,
    // A pasted note → proposed writes (read-only)
    captureNote: all.captureNote,
    // Writes (expenses / mileage / referrals)
    searchRecurringExpenses: all.searchRecurringExpenses,
    createRecurringExpense: all.createRecurringExpense,
    updateRecurringExpense: all.updateRecurringExpense,
    deleteRecurringExpense: all.deleteRecurringExpense,
    logExpense: all.logExpense,
    updateExpense: all.updateExpense,
    logMileage: all.logMileage,
    getWaitingDrives: all.getWaitingDrives,
    answerDrive: all.answerDrive,
    logbookStatus: all.logbookStatus,
    startLogbookPeriod: all.startLogbookPeriod,
    recordOdometerReading: all.recordOdometerReading,
    recordReferral: all.recordReferral,
    // Writes (transactions / CCA / listings)
    recordTransaction: all.recordTransaction,
    updateTransaction: all.updateTransaction,
    updateIncomeReportingMethod: all.updateIncomeReportingMethod,
    updateGstHstCommissionTiming: all.updateGstHstCommissionTiming,
    addCCAAsset: all.addCCAAsset,
    updateListingAppointment: all.updateListingAppointment,
    // AI activity
    getAIActivity: all.getAIActivity,
    undoAIChange: all.undoAIChange,
  };
}

/**
 * Flight Crew persona ID — duplicated here rather than imported from
 * `/lib/flight-crew/personas` to avoid a Next.js client/server import issue
 * (personas.ts imports lucide-react for icons). The literal union is the
 * source of truth; ai-chat.tsx + route.ts both validate against it.
 */
type FlightCrewPersona = "captain" | "navigator" | "dispatcher";

/**
 * Per-persona tool allow-lists. Previously every persona got the full Core
 * tool set, which meant Captain could use Dispatcher's client-search tools
 * (and answer questions that should have been handed off) and Navigator
 * could touch Dispatcher's pipeline writes. Dogfooding Test A.2 caught
 * Captain answering "who haven't I followed up with" by calling client
 * tools despite a forceful prompt rule against doing so — prompt adherence
 * alone is unreliable when the model has tempting tools available.
 *
 * Partitioning rule:
 * - CAPTAIN → getQuickStats only (strategic synthesis). No client search,
 *   no transaction writes, no pipeline actions. If Captain is asked anything
 *   requiring a specific name, dollar figure, or stage change, it must hand
 *   off because it physically has no tool to answer.
 * - NAVIGATOR → money/finance tools (transactions, expenses, mileage, CCA,
 *   recurring expenses, listing-appointment reads for financial context).
 *   No client writes, no pipeline actions.
 * - DISPATCHER → people/pipeline tools (clients, pipeline, activities,
 *   tasks, listing appointment updates, referrals). No transaction writes,
 *   no expense logging.
 *
 * Listing appointments and referrals are shared in read form but partitioned
 * on writes — Dispatcher updates listing appointments as a pipeline action,
 * Navigator reads them for income context.
 */
export function createPersonaAgentTools(
  supabase: SupabaseClient,
  userId: string,
  persona: FlightCrewPersona,
): ToolSet {
  const all = createAgentTools(supabase, userId);

  if (persona === "captain") {
    // Strategic synthesis only — nothing domain-specific.
    // Captain's "how am I doing" answers come from data injected in the
    // system prompt (runway, pace, KPIs); getQuickStats is a small backup
    // for cross-domain dashboard questions.
    //
    // Drafting: Captain owns BROADCAST drafts (newsletters + social posts)
    // because those are direction-setting / content-strategy actions, not
    // per-client touches. Per-client drafts (outreach, listing descriptions)
    // belong to Dispatcher.
    return {
      getQuickStats: all.getQuickStats,
      // Today's Next up (read): how the day's handful stands. Skip, Later
      // and Stop on a client are Dispatcher's.
      getNextUp: all.getNextUp,
      // The email assistant's morning list: read it, dismiss its notes, mark it done.
      getMorningList: all.getMorningList,
      dismissAssistantNote: all.dismissAssistantNote,
      markMorningListDone: all.markMorningListDone,
      draftNewsletter: all.draftNewsletter,
      draftSocialPost: all.draftSocialPost,
      // What Flight Crew changed (any persona), and undo (file header).
      getAIActivity: all.getAIActivity,
      undoAIChange: all.undoAIChange,
    };
  }

  if (persona === "navigator") {
    // Money + finance mechanics. No client or pipeline actions.
    return {
      // Receipt questions from the email assistant, and the receipt files it keeps.
      getMorningList: all.getMorningList,
      answerReceiptQuestion: all.answerReceiptQuestion,
      getFiledReceipts: all.getFiledReceipts,
      // Reads
      searchTransactions: all.searchTransactions,
      searchExpenses: all.searchExpenses,
      // The only way to a recurring expense's ID, which update and delete take.
      searchRecurringExpenses: all.searchRecurringExpenses,
      searchListingAppointments: all.searchListingAppointments,
      searchCCAAssets: all.searchCCAAssets,
      getQuickStats: all.getQuickStats,
      // A pasted note → proposed writes. Navigator saves the trips, expenses
      // and closed deals in it and hands the rest to Dispatcher.
      captureNote: all.captureNote,
      // Writes — transactions, expenses, CCA, mileage
      createRecurringExpense: all.createRecurringExpense,
      // Ends one that really stopped (endDate), so delete is not the only way out.
      updateRecurringExpense: all.updateRecurringExpense,
      deleteRecurringExpense: all.deleteRecurringExpense,
      logExpense: all.logExpense,
      updateExpense: all.updateExpense,
      logMileage: all.logMileage,
      getWaitingDrives: all.getWaitingDrives,
      answerDrive: all.answerDrive,
      // CRA's vehicle logbook: status (read), and the writes the agent asks for.
      logbookStatus: all.logbookStatus,
      startLogbookPeriod: all.startLogbookPeriod,
      recordOdometerReading: all.recordOdometerReading,
      recordTransaction: all.recordTransaction,
      updateTransaction: all.updateTransaction,
      // Cash or accrual (Settings → Tax Filing): the agent's choice, applied on approval.
      updateIncomeReportingMethod: all.updateIncomeReportingMethod,
      // Which date places a commission on the GST/HST return card: the agent's choice.
      updateGstHstCommissionTiming: all.updateGstHstCommissionTiming,
      addCCAAsset: all.addCCAAsset,
      // AI activity
      getAIActivity: all.getAIActivity,
      undoAIChange: all.undoAIChange,
      // Statement imports (Expenses → Imports): review lines, draft categories,
      // explain a line, match a receipt, confirm (the last two on approval).
      listImportReviewLines: all.listImportReviewLines,
      draftLineCategories: all.draftLineCategories,
      explainImportLine: all.explainImportLine,
      matchReceiptToLine: all.matchReceiptToLine,
      confirmImportLines: all.confirmImportLines,
    };
  }

  // Dispatcher — people + pipeline. No financial writes.
  return {
    // Who may update closing dates by email (the morning list's contact questions).
    getMorningList: all.getMorningList,
    answerContactTrust: all.answerContactTrust,
    // People I work with (realtors, lawyers, lenders): find, save, put on a deal.
    searchPeople: all.searchPeople,
    savePerson: all.savePerson,
    addPersonToDeal: all.addPersonToDeal,
    // Offers won or lost, listing showings and price changes, the client
    // look-back and the offer totals (lib/ai/offer-tools.ts).
    logOffer: all.logOffer,
    updateOffer: all.updateOffer,
    deleteOffer: all.deleteOffer,
    logListingShowing: all.logListingShowing,
    logListingPriceChange: all.logListingPriceChange,
    searchOffers: all.searchOffers,
    getClientLookback: all.getClientLookback,
    getOfferStats: all.getOfferStats,
    // Reads
    searchClients: all.searchClients,
    searchClientsByFilter: all.searchClientsByFilter,
    searchPipelineDeals: all.searchPipelineDeals,
    searchListingAppointments: all.searchListingAppointments,
    getClientSummary: all.getClientSummary,
    getQuickStats: all.getQuickStats,
    // Writes — clients
    createClient: all.createClient,
    updateClientDetails: all.updateClientDetails,
    updateClientNotes: all.updateClientNotes,
    updateClientStatus: all.updateClientStatus,
    updateClientTags: all.updateClientTags,
    updateClientTone: all.updateClientTone,
    sortPeople: all.sortPeople,
    linkClientReferral: all.linkClientReferral,
    recordReferral: all.recordReferral,
    // Writes — pipeline
    createPipelineDeal: all.createPipelineDeal,
    updatePipelineDealStage: all.updatePipelineDealStage,
    // Approval-gated since 2026-10-18 (a captured note can move a close date).
    updatePipelineDealCloseDate: all.updatePipelineDealCloseDate,
    updatePipelineDealValue: all.updatePipelineDealValue,
    // Writes — activities / tasks / appointments
    logContactActivity: all.logContactActivity,
    createContactTask: all.createContactTask,
    // A pasted note → proposed writes. Dispatcher saves the client, activity,
    // Checklist and deal items in it and hands trips and expenses to Navigator.
    captureNote: all.captureNote,
    updateListingAppointment: all.updateListingAppointment,
    // Drafting — per-client (Dispatcher's lane). Broadcast drafts (newsletter,
    // social post) live with Captain.
    draftOutreachForClient: all.draftOutreachForClient,
    draftClientTexts: all.draftClientTexts,
    draftListingDescription: all.draftListingDescription,
    // CASL consent ledger (00183): record what the agent says the client
    // told them (approval cards), and who is about to lapse.
    recordConsent: all.recordConsent,
    withdrawConsent: all.withdrawConsent,
    listConsentLapsing: all.listConsentLapsing,
    // Next up (phone dashboard): today's handful (read), and the agent's
    // Skip, Later and Stop on a suggested client (approval cards).
    getNextUp: all.getNextUp,
    skipSuggestedClient: all.skipSuggestedClient,
    snoozeSuggestedClient: all.snoozeSuggestedClient,
    stopSuggestingClient: all.stopSuggestingClient,
    // Flight Status workflow library (Phase 2.3) — read-only template lookup.
    // Lets Dispatcher proactively suggest a templated draft when a client
    // has changed stage. Generation happens in the CRM client detail panel.
    getWorkflowTemplates: all.getWorkflowTemplates,
    // AI activity
    getAIActivity: all.getAIActivity,
    undoAIChange: all.undoAIChange,
  };
}
