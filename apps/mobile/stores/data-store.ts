/**
 * Central data store for the mobile app.
 *
 * Uses Zustand + MMKV for state management with offline caching.
 * Fetches from Supabase and caches results in MMKV storage.
 */

import { create } from "zustand";
import { supabase } from "../lib/supabase";
import { storage, isStorageReady } from "../lib/mmkv";
import { useToastStore } from "./toast-store";
import { ADD_TABLE, useOfflineQueueStore, type QueuedAdd } from "./offline-queue";
import { safeDateMs } from "../lib/safe-date";
import { activitiesOnDay, activityDays, activityStreak, localDayOf } from "../lib/activity-streak";
import { onNextUpClientChange, useNextUpStore } from "./next-up-store";
import { isExpectedAuthBootstrapError } from "../lib/auth-context";
import { addDaysISO, localISODate, nextYearlyDate } from "@agent-runway/core/lib/local-date";
import {
  activePipelineDeals,
  computeGCI,
  type ClientRecord,
  type ContactTask as CoreContactTask,
  type ListingAppointment,
  type OpportunityType,
  type ReferralOpportunity,
} from "@agent-runway/core/types/database";
import { recordPipelineDealClose } from "@agent-runway/core/lib/record-pipeline-deal-close";
import {
  completeWithContact,
  logAttemptAndReschedule,
  markItemDone,
  reopenItem,
} from "@agent-runway/core/lib/checklist-actions";
import type { ChecklistContactMethod } from "@agent-runway/core/lib/checklist";
import { markMemoryStale } from "@agent-runway/core/lib/client-memory-stale";
import type { OpportunityLossReason } from "@agent-runway/core/lib/opportunity-loss-reasons";
import { activityRow, clientRow, contactTaskRow, pipelineDealRow, transactionRow } from "@agent-runway/core/lib/write-rows";
import { insertOnce, newRecordId } from "@agent-runway/core/lib/record-writers";
import { DONE_LISTING_STATUSES, NEW_POTENTIAL_DEAL } from "@agent-runway/core/lib/potential-deal";
import { whoIsWriting } from "../lib/signed-in-user";
import { tCommon } from "../lib/say";
import { withWaitingClients, withWaitingRows, withWaitingStages } from "../lib/waiting-saves";
import type { ImportCandidate } from "@agent-runway/core/lib/contact-match";
import type { MorningEmailEntry, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import { runUndoSequence, undoSequence } from "@agent-runway/core/lib/morning-list-undo";
import {
  receiptAnswerBody,
  toMorningList,
  toNoExpenseReason,
  undoPostResult,
  type NoExpenseReason,
  type ReceiptDecision,
} from "../lib/morning-list-view";

/** How Import from Contacts files new clients (filterable, removable in one go). */
export const IMPORT_TAG = "iPhone import";
export const IMPORT_LEAD_SOURCE = "SOI";
// Score is read directly from the web dashboard's snapshot in user_settings.
// No local recomputation needed — guarantees exact parity.

// ── Types (lightweight — matches Supabase row shapes) ────────────────────────

export interface Transaction {
  id: string;
  date: string;
  address: string | null;
  sale_price: number;
  commission_pct: number;
  gci_override: number | null;
  team_split_pct: number | null;
  side: "buyer" | "seller" | "both";
  status: "closed" | "pending" | "fallen";
  client_name: string | null;
  notes: string | null;
  /** When the commission was paid (00178). Null = not entered. */
  commission_paid_date: string | null;
  /** The pipeline deal this closing recorded (recordPipelineDealClose). Null for one added by hand. */
  pipeline_deal_id: string | null;
  created_at: string;
}

/** What Add Deal and Edit Deal write (web's Transactions → Deals form, the same fields). */
export type TransactionInput = Pick<
  Transaction,
  | "date"
  | "address"
  | "client_name"
  | "sale_price"
  | "commission_pct"
  | "gci_override"
  | "team_split_pct"
  | "side"
  | "status"
  | "notes"
  | "commission_paid_date"
>;

/** Close deal form: what recordPipelineDealClose writes. */
export interface PipelineDealCloseInput {
  clientName: string;
  salePrice: number;
  /** Fraction, e.g. 0.025. */
  commissionPct: number;
  side: "buyer" | "seller" | "both";
  /** Closing date, YYYY-MM-DD. */
  date: string;
}

export interface PipelineDeal {
  id: string;
  address: string | null;
  estimated_price: number;
  estimated_commission_pct: number;
  side: "buyer" | "seller" | "both";
  // The store holds active deals only (activePipelineDeals at fetch): a
  // closed deal keeps its row at 'closed' and a lost one at 'lost', and
  // neither belongs in the Deals list or any pipeline total. 'closed' stays
  // in the union because the deal editor and older caches still name it.
  stage: "lead" | "showing" | "offer" | "conditional" | "firm" | "closed";
  probability_override: number | null;
  expected_close_date: string | null;
  client_name: string | null;
  client_id: string | null;
  /** Estimate when the deal was created; kept on close for forecast accuracy. */
  original_estimated_price: number | null;
  notes: string | null;
  created_at: string;
}

/**
 * Mobile client shape — kept in lock-step with the canonical `Client`
 * interface in `packages/core/types/database.ts`. Every nullable field on
 * the canonical Client is mirrored here so mobile's add/edit forms can
 * capture and edit the same data web does (mobile parity audit gap #7,
 * `memory/project_mobile_parity_audit_2026-05-26.md`).
 *
 * Defaults applied at insert (status="boarding", country="Canada",
 * communication_tone="friendly", preferred_contact="phone", phone_type="mobile")
 * match the web `handleAddClient` payload at
 * `apps/web/app/(app)/crm/clients-content.tsx`.
 *
 * fetchClients uses `select("*")` so all columns are already returned —
 * this type just exposes them to mobile callers.
 */
export interface Client {
  id: string;
  name: string;
  /**
   * Matching key (NOT NULL in the database): lists deals recorded without a
   * client_id under this client, as on web. Missing only on an optimistic
   * row that hasn't saved yet.
   */
  name_search?: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  phone_type: "mobile" | "home" | "work" | "other";
  secondary_email: string | null;
  secondary_phone: string | null;
  secondary_phone_type: "mobile" | "home" | "work" | "other";
  preferred_contact: "phone" | "email" | "text";
  communication_tone: "casual" | "friendly" | "professional" | "formal";
  status: string;
  tags: string[];
  lead_source: string | null;
  last_contact_at: string | null;
  notes: string | null;
  birthdate: string | null;

  // Full address (matches web `handleAddClient` payload)
  street_address: string | null;
  unit_number: string | null;
  city: string | null;
  province_region: string | null;
  postal_code: string | null;
  country: string;

  // Property interest + timeframe
  property_interest: number | null;
  property_interest_type: "budget" | "listing";
  timeframe: string | null; // ClientTimeframe value

  // Buyer profile (migration 00049)
  buyer_pre_approved: boolean | null;
  buyer_pre_approval_amount: number | null;
  buyer_financing_type: string | null;
  buyer_target_close_date: string | null;
  buyer_target_area: string | null;

  // Archive (migration 00037)
  archived_at: string | null;
  archive_reason: "deceased" | "moved_away" | "do_not_contact" | "other" | null;

  created_at: string;
}

/**
 * The minimum required to insert a client. Everything else is optional
 * (defaults applied by Postgres or by `addClient` itself). Used by
 * `addClient(client)` so callers don't have to provide every nullable
 * column.
 */
export type NewClientInput = Pick<
  Client,
  "name" | "status" | "tags"
> &
  Partial<Omit<Client, "id" | "created_at" | "name" | "status" | "tags">>;

export interface ContactActivity {
  id: string;
  client_id: string;
  type: "call" | "email" | "text" | "showing" | "meeting" | "offer" | "note";
  description: string | null;
  activity_date: string;
  created_at: string;
}

/** A Checklist item (contact_tasks): the canonical row shape, read with select("*"). */
export type ContactTask = CoreContactTask;

/**
 * Mobile UserSettings — superset of what the dashboard needs PLUS the
 * fields the Settings screens edit. Stays narrower than the canonical
 * `UserSettings` interface in `packages/core/types/database.ts` (which
 * carries 50+ web-only columns); when a new mobile-equal field lands,
 * extend this type AND the `select()` in `fetchAll`.
 *
 * Per the parity audit gap #14 close-out (PR closing 2026-05-27), mobile
 * now edits Voice Quiz + Business Identity + Signature Phrases + Hard
 * No-Gos + Province + Split + Cash Reserve + GCI/transaction goals. The
 * JSONB blobs land here as their canonical shapes from
 * `@agent-runway/core/types/database`.
 */
export interface UserSettings {
  user_id: string;
  display_name: string | null;
  avatar_url: string | null;
  goal_gci: number | null;
  goal_transactions: number | null;
  split_preset: string | null;
  province: string | null;
  experience_years: number | null;
  subscription_tier: string;
  cash_reserve: number | null;
  growth_goal_year_pcts: number[] | null;
  monthly_brokerage_fee: number | null;
  /**
   * Decide whether GST/HST on an expense comes back as an input tax credit
   * (expense-totals-engine). Read-only on mobile; set on web.
   */
  gst_hst_registered: boolean | null;
  vehicle_business_use_pct: number | null; // vehicle-share-ok: the settings row type
  /** Workspace share of the home: what a Home Office bill counts for. */
  home_office_business_use_pct: number | null;
  /**
   * AI Voice & Identity blobs. Defined in
   * `packages/core/types/database.ts`. Mobile reads them through the
   * canonical types but stores them as nullable on the row.
   */
  communication_profile:
    | import("@agent-runway/core/types/database").CommunicationProfile
    | null;
  business_identity:
    | import("@agent-runway/core/types/database").BusinessIdentity
    | null;
  agent_goals:
    | import("@agent-runway/core/types/database").AgentGoals
    | null;
  /**
   * Plain-text summary the Flight Crew personas inject into their
   * system prompt. Web writes this whenever the Voice Quiz saves
   * (mirror of `communication_profile.ai_voice_summary`); mobile keeps
   * it in lock-step so the prompt assembly works whether the user saved
   * the quiz on web or on mobile.
   */
  ai_voice_guide: string | null;
  /**
   * Drafted texts end with the agent's name, brokerage and an opt-out line
   * when true (default; 00180). Turned off in Settings → Texts.
   */
  text_footer?: boolean;
  runway_score_snapshot: {
    score: number;
    grade?: string;
    /**
     * Optional. Written by the web snapshot writer as of PR #147 (engine
     * canonicalization). Legacy snapshots predating that commit will not have
     * this field — callers must fall back to `stateLabel(score)` from
     * `@agent-runway/core/engines/runway-score-engine`.
     */
    stateLabel?: "Strong" | "On Track" | "Building" | "At Risk";
    month: string;
    components?: { label: string; score: number; weight: number }[];
    /**
     * When the web dashboard saved this score (ISO instant). The score's
     * trend compares it with the history row a week before this day, and the
     * score sheet says "as of" when it is more than 3 days old. Absent on
     * snapshots saved before the web writer included it.
     */
    updated_at?: string;
  } | null;
}

export interface ReceiptExpense {
  id: string;
  vendor: string | null;
  expense_date: string | null;
  total_amount: number | null;
  tax_amount: number | null;
  subtotal: number | null;
  currency: string;
  category_key: string | null;
  notes: string | null;
  receipt_path: string | null;
  ocr_confidence: number | null;
  created_at: string;
}

/** A reviewed receipt on its way to receipt_expenses, under an id made on the phone. */
export type NewReceiptInput = Omit<ReceiptExpense, "created_at"> & { ocr_raw?: unknown };

export interface OutreachItem {
  id: string;
  client_id: string;
  opportunity_type: string;
  /** "sms": a drafted text the agent sends from Messages (00179). */
  channel: "email" | "sms";
  status: "draft" | "ready" | "sent" | "skipped";
  ai_subject: string | null;
  ai_body: string | null;
  final_subject: string | null;
  final_body: string | null;
  trigger_date: string;
  /** For a text: { purpose, note, phone } — the number it was drafted for. */
  context: Record<string, unknown> | null;
  clients: { name: string; email: string | null; phone: string | null } | null;
}

/** What the server did for one client when asked to draft texts. */
export interface DraftTextResult {
  status: "created" | "existing" | "call_only" | "skipped";
  clientId: string;
  clientName: string;
  queueItemId?: string;
  body?: string;
  phone?: string;
  reason?: string;
}

export type TextPurpose = "check_in" | "market_update" | "custom" | "consent_request";

/** A showing or listing appointment on the dashboard's schedule. Dates only: no times are kept. */
export interface ScheduleItem {
  kind: "showing" | "appointment";
  client_id: string | null;
  /** YYYY-MM-DD. */
  date: string;
}

/**
 * The runway_score_history row the Runway Score's trend compares with: the
 * latest one at least 7 days older than the day the score was saved.
 */
export interface ScoreCompare {
  captured_on: string;
  score: number;
}

// ── Briefing Types ───────────────────────────────────────────────────────────
//
// All `engine-*` types are emitted by the canonical
// `computeIntelligenceBriefing` engine in
// `packages/core/engines/crm-analytics-engine.ts` and served via
// `/api/mobile/briefing`. Mobile is the consumer — when web adds a new
// `BriefingItemType` to the engine, mobile picks it up automatically
// (unknown types render with a generic icon + the engine-supplied
// title/detail). See audit red flag #3 /
// `memory/project_mobile_parity_audit_2026-05-26.md`.
//
// `hot_pipeline` and `task_due_today` are mobile-only locally-computed
// supplements — neither is in the engine today. They survive here so the
// existing Today's Focus surfaces don't regress; if web ever wants them,
// move the rule to the engine and drop the local computation here.

export type EngineBriefingType =
  | "vip_overdue"
  | "uncontacted_lead"
  | "in_flight_stale"
  | "birthday_today"
  | "birthday_soon"
  | "closing_anniversary"
  | "mortgage_renewal_window"
  | "mortgage_renewal_due"
  | "past_client_check_in"
  | "timeframe_approaching"
  | "property_value_milestone"
  | "no_contact_info"
  | "possible_duplicate"
  | "listing_appointment_overdue"
  | "listing_stale";

export type LocalBriefingType =
  | "hot_pipeline"
  | "task_due_today"
  | "overdue_followup"; // legacy fallback when offline + no cached engine result

export type BriefingType = EngineBriefingType | LocalBriefingType | string;

export interface BriefingItem {
  id: string;
  type: BriefingType;
  severity: "urgent" | "attention" | "upcoming";
  clientId?: string;
  clientName: string;
  title: string;
  detail: string;
  actionLabel: string;
  /** Optional engine-emitted day count (used by the BriefingRow for context). */
  daysValue?: number;
}

export interface SmartListCounts {
  overdueFollowups: number;
  hotPipeline: number;
  uncontactedLeads: number;
  /** Clients on either list above, each once (a new lead is on both). */
  needFollowUp: number;
}

// ── Store ────────────────────────────────────────────────────────────────────

interface DataStore {
  /**
   * Restores the offline copy once saved storage has loaded (app startup,
   * lib/storage-bootstrap.ts). Skipped when a fetch has already filled the
   * store: fresh data beats the copy.
   */
  hydrate: () => void;

  // Data
  transactions: Transaction[];
  pipeline: PipelineDeal[];
  /** Open listing appointments and referrals: potential deals too, each kept in its own table. */
  listings: ListingAppointment[];
  referrals: ReferralOpportunity[];
  clients: Client[];
  /**
   * Every deal history row (client_records), read as the web Clients page
   * reads them. The Clients list ranks top clients by their lifetime GCI
   * (lib/client-order.ts).
   */
  clientRecords: ClientRecord[];
  tasks: ContactTask[];
  settings: UserSettings | null;
  outreachQueue: OutreachItem[];
  receipts: ReceiptExpense[];
  clientActivities: Record<string, ContactActivity[]>;
  /** Timestamp of last fetch per client ID — used for 60s cache */
  _clientActivitiesFetchedAt: Record<string, number>;

  // The dashboard's extras (fetchDashboardExtras), cached with the rest.
  /** Showings and listing appointments from today through 14 days out, soonest first. */
  schedule: ScheduleItem[];
  /** Trips logged today (mileage_logs on the phone's day). */
  tripsLoggedToday: number;
  /** The day tripsLoggedToday was counted for: a copy restored the next day doesn't carry it over. */
  _tripsDay: string | null;
  /**
   * activity_date (UTC timestamps) of every contact_activities row from the
   * last 60 days, newest first. contactStreak and todayActivityCount read it:
   * clientActivities fills one client at a time, when a profile is opened.
   */
  recentActivityDates: string[];
  /** The history row the Runway Score's trend compares with; null when none is old enough. */
  scoreCompare: ScoreCompare | null;

  // Loading states
  loading: boolean;
  /** Alias for loading — use either */
  isLoading: boolean;
  lastFetched: number | null;

  // Derived / convenience
  /** Soonest incomplete task (null if none) */
  nextTask: ContactTask | null;
  /** Count of outreach items with status = 'ready' */
  outreachReadyCount: number;

  // Actions
  fetchAll: () => Promise<void>;
  /** Alias for fetchAll */
  fetch: () => Promise<void>;
  fetchClients: () => Promise<void>;
  fetchOutreach: () => Promise<void>;
  fetchReceipts: () => Promise<void>;
  /**
   * The dashboard's extras: the schedule, today's trip count, the last 60
   * days of activity dates and the Runway Score's reading from a week before
   * the saved one. Runs in the background after a successful fetchAll. Each
   * part that fails keeps its last value; never throws.
   */
  fetchDashboardExtras: () => Promise<void>;
  /** Add Deal. True when saved, or queued to sync because the phone is offline. */
  addTransaction: (tx: TransactionInput) => Promise<boolean>;
  /** Edit Deal: web's Transactions → Deals edit (stamps edited_at so a re-import keeps it). */
  updateTransaction: (id: string, tx: TransactionInput) => Promise<boolean>;
  /** Remove a deal, as web's Transactions → Deals delete. */
  deleteTransaction: (id: string) => Promise<boolean>;
  /** Moves a deal one stage along. Never to 'closed': closing records the sale (closePipelineDeal). */
  advancePipelineStage: (dealId: string, newStage: PipelineDeal["stage"]) => Promise<boolean>;
  /** Adds a potential deal: `fields` from core potentialDealFields, which has checked them. */
  addPotentialDeal: (kind: OpportunityType, fields: Record<string, unknown>) => Promise<boolean>;
  /** Adds a Checklist item. */
  addTask: (task: Pick<ContactTask, "title" | "due_date" | "client_id" | "priority">) => Promise<boolean>;
  /**
   * Close deal: the closed transaction (linked by pipeline_deal_id, so GCI
   * counts it) and the row kept at stage 'closed', through the same writer
   * as web (core recordPipelineDealClose). Needs a connection.
   */
  closePipelineDeal: (deal: PipelineDeal, close: PipelineDealCloseInput) => Promise<boolean>;
  /** Mark lost: web's Lost dialog, the fn_mark_opportunity_lost RPC (buyer prospects). */
  markPipelineDealLost: (dealId: string, reason: OpportunityLossReason, notes: string) => Promise<boolean>;
  /** Checklist "Save to their profile": the contact logged on the client, then the item done. */
  completeTaskWithContact: (task: ContactTask, method: ChecklistContactMethod, note: string) => Promise<boolean>;
  /** Checklist "Couldn't reach them": a note on the client (not contact), the item moves to tomorrow. */
  rescheduleTaskAfterAttempt: (task: ContactTask, method: ChecklistContactMethod, note: string) => Promise<boolean>;
  /** Checklist "Just mark done" (any item); reopenTask undoes it. */
  markTaskDone: (task: ContactTask) => Promise<boolean>;
  reopenTask: (task: ContactTask) => Promise<boolean>;
  /**
   * Field-by-field edit for a pipeline deal. Mirrors `updateClient`'s
   * contract — optimistic update, Supabase round-trip, rollback + toast on
   * failure. The web edit form lives at
   * `apps/web/app/(app)/transactions/transactions-pipeline-tab.tsx`
   * (`handleSave` function). Mobile uses the same write contract through
   * Supabase RLS — no new engine, no new edge function.
   */
  updatePipelineDeal: (
    dealId: string,
    updates: Partial<
      Pick<
        PipelineDeal,
        | "address"
        | "client_name"
        | "estimated_price"
        | "estimated_commission_pct"
        | "stage"
        | "expected_close_date"
        | "probability_override"
        | "notes"
      >
    >,
  ) => Promise<boolean>;
  addClient: (client: NewClientInput) => Promise<boolean>;
  /**
   * Import from Contacts: adds new clients in batches, filed as Cruising with
   * lead source "SOI" and the tag "iPhone import". A name already taken
   * (clients are unique by user + name_search) is skipped, not an error, so
   * running it again is safe. `onProgress` gets the number processed so far.
   */
  importClients: (
    candidates: ImportCandidate[],
    onProgress?: (done: number) => void,
  ) => Promise<{ added: number; skipped: number; failed: number }>;
  /** True when logged, or kept on the phone to send later; false when it wasn't (a toast says why). */
  addActivity: (activity: Omit<ContactActivity, "id" | "created_at">) => Promise<boolean>;
  /** A reviewed receipt. Nothing is in the books until this: true when saved, or kept to send later. */
  addReceipt: (receipt: NewReceiptInput) => Promise<boolean>;
  /**
   * Updates any subset of the canonical Client fields. Web counterpart:
   * `apps/web/app/(app)/crm/clients-content.tsx` `handleSaveProfileEdit`
   * and inline edit handlers — same Supabase RLS write contract.
   */
  updateClient: (
    clientId: string,
    updates: Partial<Omit<Client, "id" | "created_at" | "last_contact_at">>,
  ) => Promise<boolean>;
  updateOutreachDraft: (id: string, subject: string, body: string) => Promise<boolean>;
  skipOutreach: (id: string) => Promise<boolean>;
  /**
   * Text queue: Flight Crew drafts one short text per client (1–10) on the
   * server, then the queue is refetched. Returns each client's outcome, or
   * an error message the screen can show. `source` "next_up": a Next up
   * card's Text (R32), so the text is skipped once the client is handled.
   */
  draftTexts: (
    clientIds: string[],
    purpose: TextPurpose,
    note?: string | null,
    opts?: { source?: "next_up" },
  ) => Promise<{ results: DraftTextResult[] } | { error: string }>;
  /** The agent tapped Send in Messages: mark it sent and log a Text activity. */
  markTexted: (id: string, body: string) => Promise<boolean>;

  // Client detail methods
  /** False when their past activity has never been read on this run of the app: the list is only what this phone saved. */
  fetchClientActivities: (clientId: string) => Promise<boolean>;
  getClientDeals: (clientName: string) => { pipeline: PipelineDeal[]; transactions: Transaction[] };

  // Search
  search: (query: string) => { clients: Client[]; pipeline: PipelineDeal[]; transactions: Transaction[] };

  // Computed methods
  ytdGci: () => number;
  ytdDealCount: () => number;
  /** Sum of the estimated prices of every potential deal: the pipeline, listing appointments and referrals. */
  pipelineValue: () => number;
  /** How many potential deals there are, all three lists. */
  pipelineCount: () => number;
  /**
   * 0-100 composite Runway Score.
   *
   * Reads the precomputed snapshot from
   * `user_settings.runway_score_snapshot` JSONB (written by the web engine
   * at `apps/web/app/(app)/dashboard/dashboard-content.tsx`). NO local
   * recomputation — parity with the web engine is guaranteed by
   * construction. See `packages/core/engines/runway-score-engine.ts` for the
   * canonical computation (component weights, band thresholds, version).
   *
   * Returns 0 if no snapshot exists yet (user has never opened the web
   * dashboard).
   */
  runwayScore: () => number;

  // Smart Lists & Today's Briefing
  /**
   * Returns the current briefing — engine-emitted items (from
   * `/api/mobile/briefing`, cached in `briefings`) merged with
   * mobile-only `hot_pipeline` + `task_due_today` supplements derived
   * locally. When offline AND no cached engine result exists, falls back
   * to a narrow legacy heuristic so the user still sees something.
   */
  todayBriefing: () => BriefingItem[];
  /**
   * Engine-fetched briefing cache. Populated by `fetchBriefing`; consumed
   * by `todayBriefing`. Persisted with the rest of the store cache so the
   * last-seen briefing is available offline.
   */
  briefings: BriefingItem[];
  /** ms timestamp of last successful briefing fetch (null = never). */
  briefingsFetchedAt: number | null;
  /**
   * Calls `/api/mobile/briefing` with Bearer auth, populates `briefings`,
   * and persists to cache. No-op when offline. 15s timeout via
   * `withTimeout` like other fetches.
   */
  fetchBriefing: () => Promise<void>;
  /**
   * The email assistant's morning list ("What I did since yesterday") from
   * GET /api/assistant/morning-list, shown on the briefing screen. Kept in the
   * offline copy like `briefings`; null until the first read.
   */
  morningList: MorningList | null;
  /** Reads the morning list with Bearer auth. Offline, signed out or on a failure the last list stays. */
  fetchMorningList: () => Promise<void>;
  /**
   * Answers a receipt question (POST /api/assistant/receipt-answer). On
   * success, or a 404 (answered elsewhere), the list is read again. A 409
   * (the bill may already be in Agent Runway) returns needsConfirm and the
   * route's reason, nothing saved: the screen asks, then calls again with
   * `confirm`. `noExpenseReason` says why a business answer made no expense.
   * `error` is the route's text, or null when there is none (the screen shows
   * its own).
   */
  answerMorningReceipt: (
    q: MorningQuestion,
    decision: ReceiptDecision,
    always: boolean,
    picked: string | null,
    confirm?: boolean,
  ) => Promise<
    | { ok: true; expenseMade: boolean; noExpenseReason: NoExpenseReason | null }
    | { ok: false; needsConfirm: true; reason: string }
    | { ok: false; error: string | null }
  >;
  /** Dismisses a flag (POST /api/assistant/flags/dismiss); a flag already gone counts as dismissed. */
  dismissMorningFlag: (flagId: string) => Promise<{ ok: boolean; error: string | null }>;
  /**
   * Yes or No to "Let <person> update closing dates?" (POST
   * /api/assistant/contacts/trust); the list is read again once it lands, or
   * when the person is gone.
   */
  answerMorningContact: (contactId: string, trust: boolean) => Promise<{ ok: boolean; error: string | null }>;
  /**
   * Undoes one email's changes in the list's order (core's runUndoSequence,
   * POST /api/ai-activity/undo each), stopping at the first refusal; the list
   * is read again either way. `message` is null on success or when the
   * refusal carried no text.
   */
  undoMorningEmail: (entry: MorningEmailEntry) => Promise<{ ok: boolean; message: string | null }>;
  /** Andrew pressed Done (POST /api/assistant/morning-list/done); the list is read again. */
  markMorningListDone: () => Promise<{ ok: boolean; error: string | null }>;
  smartListCounts: () => SmartListCounts;
  overdueFollowupClients: () => Client[];
  uncontactedLeadClients: () => Client[];
  hotPipelineDeals: () => PipelineDeal[];

  // Activity Tracking
  /** Number of activities logged today (across all clients), from recentActivityDates. */
  todayActivityCount: () => number;
  /** Number of consecutive days with at least 1 activity logged, from recentActivityDates. */
  contactStreak: () => number;
  /** Get pipeline context for a client (for smart note suggestions) */
  clientPipelineContext: (clientName: string) => string | null;
  /** Re-reads one client's row (Next up changed it: a contact moved last_contact_at, or the Hangar). */
  refreshClient: (clientId: string) => Promise<void>;
  /** Quick-log an activity with minimal friction (no notes required) */
  quickLogActivity: (
    clientId: string,
    type: "call" | "text" | "email" | "voicemail"
  ) => Promise<boolean>;
}

// Cache key — bump version when schema changes to avoid stale data crashes
// v3 (2026-05-27): added `briefings` + `briefingsFetchedAt` (audit red flag #3)
// v4 (2026-05-27): added `communication_profile` + `business_identity`
//   + `agent_goals` + `ai_voice_guide` on `settings` (parity gap #14 — mobile
//   Voice Quiz close-out). Bumping forces a one-time cache flush so returning
//   users repopulate `settings` from the broader `select()` in `fetchAll`.
// v5 (2026-10-13): added `gst_hst_registered` + `vehicle_business_use_pct` on
//   `settings` so expense totals are net of ITCs for registrants, as on web.
// v6 (2026-10-13): added `home_office_business_use_pct` on `settings` so a
//   Home Office bill counts at the workspace share, as on web.
// v7 (2026-10-14): `pipeline` holds active deals only (a cached closed or
//   lost row would show in the Deals list), every client instead of the
//   first 200, and up to 500 open Checklist items.
// v8 (2026-10-14): added `text_footer` on `settings` (Settings → Texts).
// v9 (2026-10-19): added `clientRecords` (deal history for the Clients
//   list's top clients). Without the bump, the first launch after the update
//   would list cached clients by contact order, then reorder on the fetch.
// v10 (2026-10-19): added `outreachQueue` (the dashboard's Messages ready
//   count offline) and the dashboard's extras: `schedule`, `tripsLoggedToday`,
//   `recentActivityDates`, `scoreCompare`. Without the bump, a cached copy
//   would restore with no activity dates and the streak would read 0.
// 2026-12-19: `listings` and `referrals` added without a bump: a copy saved
//   before them restores empty lists until the next read fills them.
// 2026-12-10: `morningList` added without a bump: a copy saved before it
//   restores null, which shows nothing until the next read fills it.
const CACHE_VERSION = 10;
const CACHE_KEY = "data_store_cache";
const CACHE_VERSION_KEY = "data_store_cache_version";

function loadCache(): Partial<DataStore> {
  // Before saved storage has loaded every read is empty: the version would
  // read as missing and the check below would delete a good cache. Nothing
  // to restore yet; `hydrate` restores it after initStorage.
  if (!isStorageReady()) return {};
  try {
    const version = storage.getNumber(CACHE_VERSION_KEY);
    if (version !== CACHE_VERSION) {
      // Schema changed — clear stale cache to avoid runtime crashes
      storage.delete(CACHE_KEY);
      storage.set(CACHE_VERSION_KEY, CACHE_VERSION);
      return {};
    }
    const raw = storage.getString(CACHE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // Corrupted cache — wipe it
    try { storage.delete(CACHE_KEY); } catch { /* noop */ }
  }
  return {};
}

/** Timeout wrapper for network requests */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Network timeout")), ms)
    ),
  ]);
}

const FETCH_TIMEOUT_MS = 15_000; // 15-second network timeout

/** Wait before fetchAll's one retry: a resume can drop the first request on a stale connection. */
const FETCH_RETRY_DELAY_MS = 1_500;

/**
 * The last fetchAll failure, kept on the phone for diagnosis (no crash
 * reporter on mobile). Read it from the app's data container:
 *   xcrun devicectl device copy from --domain-type appDataContainer
 *     --domain-identifier com.agentrunway.app ...
 */
const LAST_FETCH_ERROR_KEY = "data_store_last_fetch_error";

function recordFetchError(err: unknown, failedQueries: string[]) {
  try {
    const e = err instanceof Error ? err : new Error(String(err));
    storage.set(
      LAST_FETCH_ERROR_KEY,
      JSON.stringify({
        at: new Date().toISOString(),
        name: e.name,
        message: e.message,
        stack: (e.stack ?? "").split("\n").slice(0, 6).join("\n"),
        failedQueries,
      }),
    );
  } catch {
    // never let diagnostics break the fetch
  }
}

const byDueDate = (a: { due_date: string }, b: { due_date: string }) => a.due_date.localeCompare(b.due_date);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A write that failed because the request never reached the database (no
 * connection). PostgREST answers every other failure with a code (23502 a
 * NOT NULL column, 23505 a duplicate, 23514 a range check), and retrying
 * those from the offline queue would fail forever, so only these are queued.
 */
function isNetworkError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  if (error.code) return false;
  return /network|fetch|timed? ?out|offline/i.test(error.message ?? "");
}

/** The message for a write PostgREST refused. */
function writeErrorDetail(error: { code?: string }): string {
  if (error.code === "23514") return "a value is out of the allowed range";
  if (error.code === "23505") return "it is already in your list";
  return "something went wrong";
}

/**
 * The signed-in user for a write that needs a connection. Null, with the
 * reason on screen, when there is none: these are never kept for later.
 */
async function userForWrite(): Promise<{ id: string } | null> {
  const { userId, offline } = await whoIsWriting();
  if (userId && !offline) return { id: userId };
  useToastStore.getState().show(tCommon(userId ? "saves.offline" : "saves.signIn"), "error");
  return null;
}

/**
 * Before something is changed or removed: one added on this phone and
 * still waiting is sent first. False, with the reason on screen, when it
 * still isn't in the database: changing it there would change nothing.
 */
async function inDatabase(table: "clients" | "transactions" | "pipeline_deals" | "contact_tasks", id: string, userId: string): Promise<boolean> {
  const queue = useOfflineQueueStore.getState();
  if (!queue.isRowWaiting(id)) return true;
  await queue.processQueue();
  if (useOfflineQueueStore.getState().isRowWaiting(id)) {
    useToastStore.getState().show(tCommon("saves.notSentYet"), "error");
    return false;
  }
  // Sent, but a client who was already on file keeps the row they had.
  const { data, error } = await supabase.from(table).select("id").eq("id", id).eq("user_id", userId).maybeSingle();
  if (error) useToastStore.getState().show(tCommon("saves.offline"), "error");
  else if (!data) void useDataStore.getState().fetchAll();
  return !!data;
}

/** The same for a Checklist item, whose own writes don't ask who is signed in. */
async function taskInDatabase(taskId: string): Promise<boolean> {
  if (!useOfflineQueueStore.getState().isRowWaiting(taskId)) return true;
  const user = await userForWrite();
  return !!user && inDatabase("contact_tasks", taskId, user.id);
}

/** Longest a save waits for an answer before it is kept on the phone and sent later. */
const WRITE_TIMEOUT_MS = 8_000;

/**
 * Adds one row, or keeps it on the phone when there is no connection (a weak
 * one counts after WRITE_TIMEOUT_MS). The row carries its id, so if the
 * database did get it before the connection dropped, sending it again saves
 * nothing twice. "waiting" is as good as saved: the form can close.
 */
async function addRow(
  kind: QueuedAdd,
  build: (userId: string) => Record<string, unknown>,
  { waitFor }: { waitFor?: string | null } = {},
): Promise<{ status: "saved" | "waiting"; userId: string } | { status: "refused"; error: { code?: string; message?: string } } | { status: "signed_out" }> {
  const { userId, offline } = await whoIsWriting();
  if (!userId) {
    useToastStore.getState().show(tCommon("saves.signIn"), "error");
    return { status: "signed_out" };
  }
  const row = build(userId);
  const queue = useOfflineQueueStore.getState();
  const keep = () => {
    queue.enqueue(kind, row, userId);
    useToastStore.getState().show(tCommon("saves.waiting"), "info");
    return { status: "waiting" as const, userId };
  };
  // About a client who is still waiting to be sent: it goes after them.
  if (offline || (waitFor && queue.isClientWaiting(waitFor))) return keep();
  let error: { code?: string; message?: string } | null;
  try {
    ({ error } = await withTimeout(insertOnce(supabase, ADD_TABLE[kind], row, userId), WRITE_TIMEOUT_MS));
  } catch (err) {
    error = { message: err instanceof Error ? err.message : String(err) };
  }
  if (!error) return { status: "saved", userId };
  if (isNetworkError(error)) return keep();
  console.error(`${kind} error:`, error.code ?? "", error.message);
  return { status: "refused", error };
}

/** Lists come back 1,000 rows at a time (PostgREST's row cap); read pages until all are in. */
const LIST_PAGE = 1000;

type ListPage = PromiseLike<{
  data: unknown[] | null;
  error: { message: string } | null;
  count?: number | null;
}>;

/**
 * Every row of a list, page by page. `page(from, to, count)` builds the whole
 * query, asks for the exact count when `count` is true, orders by a unique
 * column last (rows must not shift between pages) and ends in `.range(from, to)`.
 */
async function fetchAllPages<T>(
  page: (from: number, to: number, count: boolean) => ListPage,
): Promise<{ data: T[] | null; error: { message: string } | null }> {
  const rows: T[] = [];
  let total: number | null = null;
  for (let from = 0; ; from += LIST_PAGE) {
    const { data, error, count } = await page(from, from + LIST_PAGE - 1, from === 0);
    if (error) return { data: null, error };
    if (from === 0) total = count ?? null;
    const got = (data ?? []) as T[];
    rows.push(...got);
    // Stop on an empty page, or once the exact count is reached. A short
    // page alone is not the end: the server's row cap may be under 1,000.
    if (got.length === 0 || (total !== null && rows.length >= total)) break;
  }
  return { data: rows, error: null };
}

function fetchAllClientRows(userId: string) {
  return fetchAllPages<Client>((from, to, count) =>
    supabase
      .from("clients")
      .select("*", { count: count ? "exact" : undefined })
      .eq("user_id", userId)
      .order("last_contact_at", { ascending: false, nullsFirst: false })
      .order("id", { ascending: true }) // stable order across pages
      .range(from, to),
  );
}

/** Every deal history row, the same read as the web Clients page (crm/page.tsx). */
function fetchAllClientRecordRows(userId: string) {
  return fetchAllPages<ClientRecord>((from, to, count) =>
    supabase
      .from("client_records")
      .select("*", { count: count ? "exact" : undefined })
      .eq("user_id", userId)
      .order("year", { ascending: false })
      .order("name")
      .order("id")
      .range(from, to),
  );
}

// ── The dashboard's extras ───────────────────────────────────────────────────
//
// Each loader throws when its read fails, so fetchDashboardExtras can keep
// that part's last value. "Today" is the phone's own day (localISODate), the
// day trips are logged on (mileage-store) and the day the Checklist uses.

/** How far ahead the schedule looks, in days after today. */
const SCHEDULE_DAYS = 14;
/** How far back the recent activity dates go: the longest streak the dashboard can show. */
const ACTIVITY_DAYS = 60;
/** The score's trend compares with a history row at least this many days before the day it was saved. */
const SCORE_COMPARE_DAYS = 7;

function readFailed(what: string, error: { message: string }): never {
  throw new Error(`${what}: ${error.message}`);
}

/** Showings and listing appointments from today through SCHEDULE_DAYS out, soonest first. */
async function loadSchedule(userId: string, today: string): Promise<ScheduleItem[]> {
  const last = addDaysISO(today, SCHEDULE_DAYS);
  const [showings, appointments] = await Promise.all([
    supabase
      .from("property_showings")
      .select("client_id, showing_date")
      .eq("user_id", userId)
      .gte("showing_date", today)
      .lte("showing_date", last),
    supabase
      .from("listing_appointments")
      .select("client_id, appointment_date")
      .eq("user_id", userId)
      .in("status", ["scheduled", "active"])
      .gte("appointment_date", today)
      .lte("appointment_date", last),
  ]);
  if (showings.error) readFailed("property_showings", showings.error);
  if (appointments.error) readFailed("listing_appointments", appointments.error);
  const items: ScheduleItem[] = [
    ...(showings.data ?? []).map((r) => ({ kind: "showing" as const, client_id: (r.client_id as string | null) ?? null, date: String(r.showing_date) })),
    ...(appointments.data ?? []).map((r) => ({ kind: "appointment" as const, client_id: (r.client_id as string | null) ?? null, date: String(r.appointment_date) })),
  ];
  return items.sort((a, b) => a.date.localeCompare(b.date));
}

/** The schedule, with appointments not in the database yet put in their place. */
function withAppointments(schedule: ScheduleItem[], listings: ListingAppointment[], today: string): ScheduleItem[] {
  const last = addDaysISO(today, SCHEDULE_DAYS);
  const added = listings
    .filter((l) => l.appointment_date >= today && l.appointment_date <= last)
    .map((l) => ({ kind: "appointment" as const, client_id: l.client_id, date: l.appointment_date }));
  return added.length > 0 ? [...schedule, ...added].sort((a, b) => a.date.localeCompare(b.date)) : schedule;
}

/** How many trips are logged for `today`: a head count, no rows read. */
async function loadTripsLoggedToday(userId: string, today: string): Promise<number> {
  const { count, error } = await supabase
    .from("mileage_logs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("trip_date", today);
  if (error) readFailed("mileage_logs", error);
  if (count == null) throw new Error("mileage_logs: no count came back");
  return count;
}

/** activity_date of every activity since midnight ACTIVITY_DAYS ago, newest first. */
async function loadRecentActivityDates(userId: string): Promise<string[]> {
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - ACTIVITY_DAYS);
  const { data, error } = await fetchAllPages<{ activity_date: string }>((from, to, count) =>
    supabase
      .from("contact_activities")
      .select("activity_date", { count: count ? "exact" : undefined })
      .eq("user_id", userId)
      .gte("activity_date", since.toISOString())
      .order("activity_date", { ascending: false })
      .order("id", { ascending: true }) // stable order across pages
      .range(from, to),
  );
  if (error) readFailed("contact_activities", error);
  return (data ?? []).map((r) => r.activity_date);
}

/**
 * The latest runway_score_history row on or before a week before the day the
 * score was saved. Null when the score has no save time or no row is that old.
 */
async function loadScoreCompare(userId: string, settings: UserSettings | null): Promise<ScoreCompare | null> {
  const savedAt = settings?.runway_score_snapshot?.updated_at;
  const savedOn = savedAt ? localDayOf(savedAt) : null;
  if (!savedOn) return null;
  const { data, error } = await supabase
    .from("runway_score_history")
    .select("captured_on, score")
    .eq("user_id", userId)
    .lte("captured_on", addDaysISO(savedOn, -SCORE_COMPARE_DAYS))
    .order("captured_on", { ascending: false })
    .limit(1);
  if (error) readFailed("runway_score_history", error);
  const row = data?.[0];
  return row ? { captured_on: String(row.captured_on), score: Number(row.score) } : null;
}

/**
 * Maps a briefing item type → the action-button CTA. Engine items don't
 * carry `actionLabel` (it's a presentation concern), so mobile derives
 * one per type. Unknown types fall back to a neutral "Review" label so
 * future engine additions don't crash the UI.
 */
function actionLabelForType(type: string): string {
  switch (type) {
    case "vip_overdue":
    case "overdue_followup":
      return "Follow Up";
    case "uncontacted_lead":
      return "Reach Out";
    case "in_flight_stale":
      return "Check In";
    case "birthday_today":
      return "Wish";
    case "birthday_soon":
      return "Plan";
    case "closing_anniversary":
      return "Acknowledge";
    case "mortgage_renewal_window":
    case "mortgage_renewal_due":
      return "Reach Out";
    case "past_client_check_in":
      return "Check In";
    case "timeframe_approaching":
      return "Follow Up";
    case "property_value_milestone":
      return "Share";
    case "no_contact_info":
      return "Complete";
    case "possible_duplicate":
      return "Review";
    case "listing_appointment_overdue":
      return "Follow Up";
    case "listing_stale":
      return "Review";
    case "task_due_today":
      return "Do It";
    case "hot_pipeline":
      return "View";
    default:
      return "Review";
  }
}

/** Simple mutex to prevent duplicate concurrent mutations (e.g. double-tap). */
const _mutationLocks = new Set<string>();
function withMutationGuard<T>(key: string, fn: () => Promise<T>, fallback: T): Promise<T> {
  if (_mutationLocks.has(key)) return Promise.resolve(fallback);
  _mutationLocks.add(key);
  return fn().finally(() => _mutationLocks.delete(key));
}

function saveCache(state: Partial<DataStore>) {
  try {
    storage.set(CACHE_VERSION_KEY, CACHE_VERSION);
    storage.set(
      CACHE_KEY,
      JSON.stringify({
        transactions: state.transactions,
        pipeline: state.pipeline,
        listings: state.listings,
        referrals: state.referrals,
        clients: state.clients,
        clientRecords: state.clientRecords,
        tasks: state.tasks,
        settings: state.settings,
        receipts: state.receipts,
        briefings: state.briefings,
        briefingsFetchedAt: state.briefingsFetchedAt,
        morningList: state.morningList,
        outreachQueue: state.outreachQueue,
        schedule: state.schedule,
        tripsLoggedToday: state.tripsLoggedToday,
        _tripsDay: state._tripsDay,
        recentActivityDates: state.recentActivityDates,
        scoreCompare: state.scoreCompare,
      })
    );
  } catch {
    // ignore
  }
}

/**
 * The outreach queue and the dashboard's extras, from the offline copy. A trip
 * count is for the day it was read: restored on a later day it reads 0 (the
 * trips card shows, which is better than a stale count hiding it).
 */
function extrasFromCache(c: Partial<DataStore>) {
  const outreachQueue = (c.outreachQueue as OutreachItem[] | undefined) ?? [];
  const tripsToday = c._tripsDay === localISODate();
  return {
    outreachQueue,
    outreachReadyCount: outreachQueue.filter((i) => i.status === "ready").length,
    schedule: (c.schedule as ScheduleItem[] | undefined) ?? [],
    tripsLoggedToday: tripsToday ? (c.tripsLoggedToday as number | undefined) ?? 0 : 0,
    _tripsDay: tripsToday ? c._tripsDay ?? null : null,
    recentActivityDates: (c.recentActivityDates as string[] | undefined) ?? [],
    scoreCompare: (c.scoreCompare as ScoreCompare | null | undefined) ?? null,
  };
}

function apiUrl(): string {
  return process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";
}

/** The `error` text of a route's JSON reply, or null when it has none. */
function errorText(body: unknown): string | null {
  const e = (body as { error?: unknown } | null)?.error;
  return typeof e === "string" && e.trim() ? e : null;
}

/**
 * POSTs JSON to one of the assistant's routes with the Bearer token. Null when
 * signed out or the request never landed (no connection, a timeout).
 */
async function postAssistant(
  path: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; body: unknown } | null> {
  try {
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) return null;
    const res = await withTimeout(
      fetch(`${apiUrl()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      FETCH_TIMEOUT_MS,
    );
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    console.warn(`${path} failed:`, err instanceof Error ? err.message : "unknown");
    return null;
  }
}

export const useDataStore = create<DataStore>((set, get) => {
  const cached = loadCache();

  /** A ticked-off Checklist item leaves the open list. */
  const removeTask = (taskId: string) => {
    const tasks = get().tasks.filter((t) => t.id !== taskId);
    set({ tasks, nextTask: tasks[0] ?? null });
    saveCache(get());
  };

  /**
   * An activity just logged goes onto recentActivityDates at once, so the
   * streak and the day's count move before the next refresh. Returns the
   * undo, for a write the database refused.
   */
  const noteActivity = (activityDate: string) => {
    set({ recentActivityDates: [activityDate, ...get().recentActivityDates] });
    saveCache(get());
    return () => {
      const dates = [...get().recentActivityDates];
      const i = dates.indexOf(activityDate);
      if (i < 0) return;
      dates.splice(i, 1);
      set({ recentActivityDates: dates });
      saveCache(get());
    };
  };

  /**
   * After a contact or note is logged on a client: their memory profile
   * (what Flight Crew knows about them) is marked outdated, as web does, and
   * their row and activity list are re-read (the trigger moves
   * last_contact_at; their stage never changes, 00189).
   */
  const afterClientContact = async (clientId: string) => {
    noteActivity(new Date().toISOString());
    const { userId, offline } = await whoIsWriting();
    if (!userId || offline) return;
    void markMemoryStale(supabase, userId, clientId);
    set({ _clientActivitiesFetchedAt: { ...get()._clientActivitiesFetchedAt, [clientId]: 0 } });
    await rereadClient(clientId, userId);
  };

  /** One client's row, read again (the trigger moved last_contact_at, or it was archived). */
  const rereadClient = async (clientId: string, userId: string) => {
    const { data } = await supabase
      .from("clients")
      .select("*")
      .eq("id", clientId)
      .eq("user_id", userId)
      .maybeSingle();
    if (data) {
      const [row] = withWaitingClients([data as Client], useOfflineQueueStore.getState().queue.filter((m) => m.type === "addActivity"), userId);
      set({ clients: get().clients.map((c) => (c.id === clientId ? row : c)) });
      saveCache(get());
    }
  };

  /**
   * One activity on a client: saved, or kept on the phone until there is a
   * connection. True either way. False is a write the database refused (or
   * nobody signed in), with the reason on screen: the form stays open.
   */
  const logActivity = async (activity: Omit<ContactActivity, "id" | "created_at">, failure: string): Promise<boolean> => {
    const toast = useToastStore.getState();
    const id = newRecordId();

    // On the streak and the day's count at once; taken back if refused.
    const undoNote = noteActivity(activity.activity_date);

    // A blank description goes as '' (NOT NULL column).
    const out = await addRow(
      "addActivity",
      (userId) => activityRow({ ...activity, id, user_id: userId }),
      { waitFor: activity.client_id },
    );
    if (out.status === "signed_out" || out.status === "refused") {
      undoNote();
      if (out.status === "refused") toast.show(`${failure}: ${writeErrorDetail(out.error)}`, "error");
      return false;
    }
    // On their profile now, which may be open; the next read replaces it.
    const shown = get().clientActivities[activity.client_id] ?? [];
    set({
      clientActivities: {
        ...get().clientActivities,
        [activity.client_id]: [{ ...activity, id, created_at: new Date().toISOString() }, ...shown],
      },
      // Their last contact on the lists, as the database will have it: a note isn't contact.
      ...(activity.type === "note" ? {} : {
        clients: get().clients.map((c) =>
          c.id === activity.client_id && !(Date.parse(c.last_contact_at ?? "") >= Date.parse(activity.activity_date))
            ? { ...c, last_contact_at: activity.activity_date }
            : c),
      }),
    });
    saveCache(get());
    if (out.status === "waiting") return true;

    // What Flight Crew remembers about the client is now out of date.
    void markMemoryStale(supabase, out.userId, activity.client_id);

    // Invalidate activity cache for this client
    set({ _clientActivitiesFetchedAt: { ...get()._clientActivitiesFetchedAt, [activity.client_id]: 0 } });

    // Logging contact never changes the client's stage (00189).
    toast.show("Activity logged \u2713", "success");
    return true;
  };

  // A Next up card logged a contact ("already talked", the after-call sheet)
  // or moved a client to or from the Hangar: the streak and the client's row
  // follow here at once, so a new lead's card leaves once they're reached.
  onNextUpClientChange((clientId, change) => {
    const run = change === "contacted" ? afterClientContact(clientId) : get().refreshClient(clientId);
    void run.catch((err) => console.warn("refresh after Next up failed:", err));
  });

  return {
    transactions: (cached.transactions as Transaction[]) ?? [],
    pipeline: (cached.pipeline as PipelineDeal[]) ?? [],
    listings: (cached.listings as ListingAppointment[] | undefined) ?? [],
    referrals: (cached.referrals as ReferralOpportunity[] | undefined) ?? [],
    clients: (cached.clients as Client[]) ?? [],
    clientRecords: (cached.clientRecords as ClientRecord[]) ?? [],
    tasks: (cached.tasks as ContactTask[]) ?? [],
    settings: (cached.settings as UserSettings | null) ?? null,
    receipts: (cached.receipts as ReceiptExpense[]) ?? [],
    briefings: (cached.briefings as BriefingItem[]) ?? [],
    briefingsFetchedAt: (cached.briefingsFetchedAt as number | null) ?? null,
    morningList: (cached.morningList as MorningList | null | undefined) ?? null,
    clientActivities: {},
    _clientActivitiesFetchedAt: {},
    loading: false,
    isLoading: false,
    lastFetched: null,
    nextTask: (cached.tasks as ContactTask[] | undefined)?.[0] ?? null,
    ...extrasFromCache(cached),

    hydrate: () => {
      if (get().lastFetched) return;
      const c = loadCache();
      if (Object.keys(c).length === 0) return;
      set({
        transactions: (c.transactions as Transaction[]) ?? [],
        pipeline: (c.pipeline as PipelineDeal[]) ?? [],
        listings: (c.listings as ListingAppointment[] | undefined) ?? [],
        referrals: (c.referrals as ReferralOpportunity[] | undefined) ?? [],
        clients: (c.clients as Client[]) ?? [],
        clientRecords: (c.clientRecords as ClientRecord[]) ?? [],
        tasks: (c.tasks as ContactTask[]) ?? [],
        settings: (c.settings as UserSettings | null) ?? null,
        receipts: (c.receipts as ReceiptExpense[]) ?? [],
        briefings: (c.briefings as BriefingItem[]) ?? [],
        briefingsFetchedAt: (c.briefingsFetchedAt as number | null) ?? null,
        morningList: (c.morningList as MorningList | null | undefined) ?? null,
        nextTask: (c.tasks as ContactTask[] | undefined)?.[0] ?? null,
        ...extrasFromCache(c),
      });
    },

    fetchAll: async () => {
      set({ loading: true, isLoading: true });

      type Loaded = {
        transactions?: Transaction[];
        pipeline?: PipelineDeal[];
        listings?: ListingAppointment[];
        referrals?: ReferralOpportunity[];
        clients?: Client[];
        clientRecords?: ClientRecord[];
        tasks?: ContactTask[];
        settings?: UserSettings | null;
      };

      // One pass over the eight reads. A read that errors is left out of
      // `loaded` and named in `failed`: postgrest-js returns a network
      // failure as { error } instead of throwing, and writing its `[]` over
      // the store and the cache blanked the dashboard and wiped the offline
      // copy on a flaky connection. Returns null when there is no session.
      const loadOnce = async (): Promise<{ loaded: Loaded; failed: string[] } | null> => {
        // Guard against running pre-login: getSession() never throws on
        // missing session, but getUser() can throw AuthApiError on stale
        // tokens. Bail early when there's no session at all.
        const { data: sess } = await supabase.auth.getSession();
        if (!sess.session) return null;
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!user) return null;

        const currentYear = new Date().getFullYear();

        const [txRes, pipeRes, listingRes, referralRes, clientRes, recordRes, taskRes, settingsRes] =
          await withTimeout(
            Promise.all([
              supabase
                .from("transactions")
                .select("*")
                .eq("user_id", user.id)
                .gte("date", `${currentYear}-01-01`)
                .order("date", { ascending: false }),
              supabase
                .from("pipeline_deals")
                .select("*")
                .eq("user_id", user.id)
                .order("created_at", { ascending: false }),
              supabase
                .from("listing_appointments")
                .select("*")
                .eq("user_id", user.id)
                .order("created_at", { ascending: false }),
              supabase
                .from("referral_opportunities")
                .select("*")
                .eq("user_id", user.id)
                .eq("status", "open")
                .order("created_at", { ascending: false }),
              // Every client, not the first 200: search and the briefing
              // fallback read this list (found 2026-10-14 at 186 clients).
              fetchAllClientRows(user.id),
              // Deal history, for the Clients list's top clients (lifetime GCI).
              fetchAllClientRecordRows(user.id),
              // Open Checklist items, as many as web's Checklist page reads.
              supabase
                .from("contact_tasks")
                .select("*")
                .eq("user_id", user.id)
                .is("completed_at", null)
                .order("due_date", { ascending: true })
                .limit(500),
              supabase
                .from("user_settings")
                .select(
                  // Columns added 2026-05-27 for Settings parity (gap #14):
                  // communication_profile, business_identity, agent_goals,
                  // ai_voice_guide. CACHE_VERSION bumped to 4 in tandem so
                  // returning users repopulate from the wider select.
                  // 2026-10-13: gst_hst_registered, vehicle_business_use_pct
                  // (expense totals net of ITCs). CACHE_VERSION 5.
                  // 2026-10-13: home_office_business_use_pct (Home Office
                  // bills count at the workspace share). CACHE_VERSION 6.
                  // 2026-10-14: text_footer (Settings → Texts). CACHE_VERSION 8.
                  "user_id, display_name, avatar_url, goal_gci, goal_transactions, split_preset, province, experience_years, subscription_tier, cash_reserve, growth_goal_year_pcts, monthly_brokerage_fee, gst_hst_registered, vehicle_business_use_pct, home_office_business_use_pct, text_footer, runway_score_snapshot, communication_profile, business_identity, agent_goals, ai_voice_guide"
                )
                .eq("user_id", user.id)
                .single(),
            ]),
            FETCH_TIMEOUT_MS,
          );

        const loaded: Loaded = {};
        const failed: string[] = [];
        if (txRes.error) failed.push("transactions");
        else loaded.transactions = (txRes.data ?? []) as Transaction[];
        // Active deals only: a closed deal keeps its row at 'closed' (with
        // its transaction) and a lost one at 'lost' (canonical filter).
        if (pipeRes.error) failed.push("pipeline_deals");
        else loaded.pipeline = activePipelineDeals((pipeRes.data ?? []) as PipelineDeal[]);
        if (listingRes.error) failed.push("listing_appointments");
        else loaded.listings = ((listingRes.data ?? []) as ListingAppointment[]).filter((l) => !DONE_LISTING_STATUSES.includes(l.status));
        if (referralRes.error) failed.push("referral_opportunities");
        else loaded.referrals = (referralRes.data ?? []) as ReferralOpportunity[];
        if (clientRes.error) failed.push("clients");
        else loaded.clients = clientRes.data ?? [];
        if (recordRes.error) failed.push("client_records");
        else loaded.clientRecords = recordRes.data ?? [];
        if (taskRes.error) failed.push("contact_tasks");
        else loaded.tasks = (taskRes.data ?? []) as ContactTask[];
        // .single() errors with PGRST116 when a new user has no settings row
        // yet: that is "no settings", not a failed read.
        if (settingsRes.error && settingsRes.error.code !== "PGRST116") failed.push("user_settings");
        else loaded.settings = (settingsRes.data as UserSettings) ?? null;
        // What is still waiting on this phone stays on screen.
        const { queue } = useOfflineQueueStore.getState();
        if (loaded.transactions) loaded.transactions = withWaitingRows(loaded.transactions, queue, user.id, "addTransaction");
        if (loaded.pipeline) loaded.pipeline = withWaitingStages(withWaitingRows(loaded.pipeline, queue, user.id, "addBuyer"), queue, user.id);
        if (loaded.listings) loaded.listings = withWaitingRows(loaded.listings, queue, user.id, "addListing");
        if (loaded.referrals) loaded.referrals = withWaitingRows(loaded.referrals, queue, user.id, "addReferral");
        if (loaded.tasks) loaded.tasks = withWaitingRows(loaded.tasks, queue, user.id, "addTask").sort(byDueDate);
        if (loaded.clients) loaded.clients = withWaitingClients(loaded.clients, queue, user.id);
        return { loaded, failed };
      };

      let result: { loaded: Loaded; failed: string[] } | null = null;
      let lastError: unknown = null;
      // One retry after a short wait, for anything but a timeout (that has
      // already waited 15 s) or an expected auth bootstrap error.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = await loadOnce();
          if (!result) {
            set({ loading: false, isLoading: false });
            return;
          }
          if (result.failed.length === 0) {
            lastError = null;
            break;
          }
          lastError = new Error(`Query failed: ${result.failed.join(", ")}`);
        } catch (err) {
          // Stale-refresh-token / no-session bootstrap errors are expected
          // on first launch (and after a server-side rotation). Don't show
          // a scary toast — auth-context will silently sign-out + redirect
          // to /login. Just bail out of the fetch.
          if (isExpectedAuthBootstrapError(err)) {
            set({ loading: false, isLoading: false });
            return;
          }
          lastError = err;
          if (err instanceof Error && err.message === "Network timeout") break;
        }
        if (attempt === 0) await sleep(FETCH_RETRY_DELAY_MS);
      }

      // Apply what loaded; anything that failed keeps its previous value in
      // the store and in the cache.
      if (result) {
        const loaded = result.loaded;
        const newState: Partial<DataStore> = {
          ...loaded,
          loading: false,
          isLoading: false,
          ...(loaded.tasks ? { nextTask: loaded.tasks[0] ?? null } : {}),
          ...(result.failed.length === 0 ? { lastFetched: Date.now() } : {}),
        };
        set(newState);
        saveCache(get());
      } else {
        set({ loading: false, isLoading: false });
      }

      if (lastError) {
        console.error("fetchAll error:", lastError);
        recordFetchError(lastError, result?.failed ?? []);
        const toast = useToastStore.getState();
        const msg = lastError instanceof Error && lastError.message === "Network timeout"
          ? "Connection timed out — showing cached data"
          : "Couldn't reach server — showing cached data";
        toast.show(msg, "error");
        return;
      }

      // Kick off the engine briefing fetch in the background — don't
      // await it, the main UI doesn't block on Today's Focus.
      // (audit red flag #3)
      void get().fetchBriefing();
      void get().fetchMorningList();
      // The dashboard's extras and today's Next up are background reads
      // too: neither depends on the other, so both start now.
      void get().fetchDashboardExtras();
      void useNextUpStore.getState().fetchNextUp();
    },

    fetch: async () => get().fetchAll(),

    fetchDashboardExtras: async () => {
      try {
        const { data: sess } = await supabase.auth.getSession();
        if (!sess.session) return;
        const {
          data: { user },
        } = await supabase.auth.getUser();
        if (!user) return;

        const today = localISODate();
        const [schedule, trips, dates, compare] = await withTimeout(
          Promise.allSettled([
            loadSchedule(user.id, today),
            loadTripsLoggedToday(user.id, today),
            loadRecentActivityDates(user.id),
            loadScoreCompare(user.id, get().settings),
          ]),
          FETCH_TIMEOUT_MS,
        );

        // A part that failed keeps its last value, on screen and in the cache.
        const next: Partial<DataStore> = {};
        if (schedule.status === "fulfilled") {
          const waiting = withWaitingRows<ListingAppointment>([], useOfflineQueueStore.getState().queue, user.id, "addListing");
          next.schedule = withAppointments(schedule.value, waiting, today);
        }
        if (trips.status === "fulfilled") {
          next.tripsLoggedToday = trips.value;
          next._tripsDay = today;
        }
        if (dates.status === "fulfilled") next.recentActivityDates = dates.value;
        if (compare.status === "fulfilled") next.scoreCompare = compare.value;
        for (const [name, result] of [["schedule", schedule], ["trips", trips], ["activity dates", dates], ["score comparison", compare]] as const) {
          if (result.status === "rejected") console.warn(`fetchDashboardExtras: ${name} not loaded:`, result.reason);
        }
        if (Object.keys(next).length > 0) {
          set(next);
          saveCache(get());
        }
      } catch (err) {
        if (isExpectedAuthBootstrapError(err)) return;
        // Background read: the cached values keep the dashboard useful.
        console.warn("fetchDashboardExtras error:", err);
      }
    },

    fetchBriefing: async () => {
      // Engine-fetched briefing — see audit red flag #3. Calls
      // /api/mobile/briefing which runs the canonical
      // `computeIntelligenceBriefing` engine server-side and returns
      // engine-shaped items. Offline → no-op (cached briefings stay
      // visible; the local-heuristic fallback in `todayBriefing` covers
      // the cold-start offline case).
      try {
        if (!useOfflineQueueStore.getState().isOnline) return;
        const { data: sess } = await supabase.auth.getSession();
        if (!sess.session?.access_token) return;

        const API_URL =
          process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";

        const res = await withTimeout(
          fetch(`${API_URL}/api/mobile/briefing`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${sess.session.access_token}`,
            },
          }),
          FETCH_TIMEOUT_MS,
        );

        if (!res.ok) {
          // Silent failure — the UI keeps showing the last cached
          // briefing. Don't toast: this is a background fetch.
          return;
        }
        const json = await res.json();
        const items = Array.isArray(json.items)
          ? (json.items as BriefingItem[])
          : [];

        // Engine items don't carry `actionLabel` — derive it client-side
        // from the type so each row gets a sensible CTA.
        const decorated: BriefingItem[] = items.map((it) => ({
          ...it,
          actionLabel: actionLabelForType(it.type),
        }));

        const newState = {
          briefings: decorated,
          briefingsFetchedAt: Date.now(),
        };
        set(newState);
        saveCache(get());
      } catch (err) {
        if (isExpectedAuthBootstrapError(err)) return;
        // Background fetch — log but don't surface to the user. The
        // cached briefing (or local fallback) keeps the UI useful.
        console.warn("fetchBriefing error:", err);
      }
    },

    fetchMorningList: async () => {
      try {
        if (!useOfflineQueueStore.getState().isOnline) return;
        const { data: sess } = await supabase.auth.getSession();
        if (!sess.session?.access_token) return;
        const res = await withTimeout(
          fetch(`${apiUrl()}/api/assistant/morning-list`, {
            method: "GET",
            headers: { Authorization: `Bearer ${sess.session.access_token}` },
          }),
          FETCH_TIMEOUT_MS,
        );
        // Background read: a refusal keeps the last list, no toast.
        if (!res.ok) return;
        const list = toMorningList(await res.json());
        if (!list) return;
        set({ morningList: list });
        saveCache(get());
      } catch (err) {
        if (isExpectedAuthBootstrapError(err)) return;
        console.warn("fetchMorningList error:", err instanceof Error ? err.message : "unknown");
      }
    },

    answerMorningReceipt: async (q, decision, always, picked, confirm = false) => {
      const sent = await postAssistant("/api/assistant/receipt-answer", receiptAnswerBody(q, decision, always, picked, confirm));
      if (!sent) return { ok: false, error: null };
      if (sent.ok) {
        await get().fetchMorningList();
        const body = sent.body as { expenseMade?: unknown; noExpenseReason?: unknown } | null;
        return { ok: true, expenseMade: Boolean(body?.expenseMade), noExpenseReason: toNoExpenseReason(body?.noExpenseReason) };
      }
      // It may already be in Agent Runway: nothing saved, the screen asks first.
      const ask = sent.body as { needsConfirm?: unknown; reason?: unknown } | null;
      if (sent.status === 409 && ask?.needsConfirm === true && typeof ask.reason === "string") {
        return { ok: false, needsConfirm: true, reason: ask.reason };
      }
      // Answered elsewhere (the web, or a vendor rule): the list moves on.
      if (sent.status === 404) await get().fetchMorningList();
      return { ok: false, error: errorText(sent.body) };
    },

    answerMorningContact: async (contactId, trust) => {
      const sent = await postAssistant("/api/assistant/contacts/trust", { contactId, trust });
      if (!sent) return { ok: false, error: null };
      if (sent.ok) {
        await get().fetchMorningList();
        return { ok: true, error: null };
      }
      if (sent.status === 404) await get().fetchMorningList();
      return { ok: false, error: errorText(sent.body) };
    },

    dismissMorningFlag: async (flagId) => {
      const sent = await postAssistant("/api/assistant/flags/dismiss", { flagId });
      if (!sent) return { ok: false, error: null };
      // A 404 is a flag already gone: dismissed all the same.
      if (sent.ok || sent.status === 404) {
        await get().fetchMorningList();
        return { ok: true, error: null };
      }
      return { ok: false, error: errorText(sent.body) };
    },

    undoMorningEmail: async (entry) => {
      let token: string | undefined;
      try {
        token = (await supabase.auth.getSession()).data.session?.access_token;
      } catch {
        token = undefined;
      }
      if (!token) return { ok: false, message: null };
      const result = await runUndoSequence(undoSequence(entry), async (toolCallId) => {
        let res: Response;
        try {
          res = await withTimeout(
            fetch(`${apiUrl()}/api/ai-activity/undo`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
              body: JSON.stringify({ toolCallId }),
            }),
            FETCH_TIMEOUT_MS,
          );
        } catch {
          // The screen shows its own line for a request that never landed.
          return { ok: false, status: "failed", message: "" };
        }
        return undoPostResult(res.ok, await res.json().catch(() => null));
      });
      // Some parts may have been undone before a refusal: read the list either way.
      await get().fetchMorningList();
      return { ok: result.ok, message: result.ok ? null : result.message || null };
    },

    markMorningListDone: async () => {
      const sent = await postAssistant("/api/assistant/morning-list/done", {});
      if (!sent) return { ok: false, error: null };
      if (!sent.ok) return { ok: false, error: errorText(sent.body) };
      await get().fetchMorningList();
      return { ok: true, error: null };
    },

    fetchClients: async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;

      // Every client and every deal history row (paged), the same reads as
      // fetchAll, together so the top-clients order is worked out from one
      // read. On an error that list, on screen and in the cache, stays as it was.
      const [clientRes, recordRes] = await Promise.all([
        fetchAllClientRows(user.id),
        fetchAllClientRecordRows(user.id),
      ]);

      const next: Partial<DataStore> = {};
      if (clientRes.data) next.clients = withWaitingClients(clientRes.data, useOfflineQueueStore.getState().queue, user.id);
      if (recordRes.data) next.clientRecords = recordRes.data;
      if (next.clients || next.clientRecords) {
        set(next);
        saveCache(get());
      }
    },

    fetchOutreach: async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;

      const { data } = await supabase
        .from("outreach_queue")
        .select("*, clients(name, email, phone)")
        .eq("user_id", user.id)
        .in("status", ["draft", "ready"])
        .order("trigger_date", { ascending: true });

      if (data) {
        const items = data as OutreachItem[];
        set({
          outreachQueue: items,
          outreachReadyCount: items.filter((i) => i.status === "ready").length,
        });
        saveCache(get());
      }
    },

    fetchReceipts: async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;

      // Every receipt dated this year or last (and any with no date), newest
      // capture first. NOT "the last 50": the Expenses screen totals the year
      // and the month from this list, so a cap made both totals go short as
      // soon as an agent passed 50 receipts (found 2026-10-13, same bug as
      // the web Expenses page). The screen shows only the most recent ones.
      // `ocr_raw` is left out: it is large and nothing on mobile reads it.
      const year = new Date().getFullYear();
      const { data } = await supabase
        .from("receipt_expenses")
        .select("id, vendor, expense_date, total_amount, tax_amount, subtotal, currency, category_key, notes, receipt_path, ocr_confidence, created_at")
        .eq("user_id", user.id)
        .or(`expense_date.gte.${year - 1}-01-01,expense_date.is.null`)
        .order("created_at", { ascending: false })
        .limit(10000);

      if (data) {
        set({ receipts: withWaitingRows(data as ReceiptExpense[], useOfflineQueueStore.getState().queue, user.id, "addReceipt") });
        const current = get();
        saveCache(current);
      }
    },

    addTransaction: (tx) => withMutationGuard("addTransaction", async () => {
      const toast = useToastStore.getState();
      const id = newRecordId();

      // Optimistic insert, under the id the row is saved with
      const tempTx: Transaction = {
        ...tx,
        pipeline_deal_id: null,
        id,
        created_at: new Date().toISOString(),
      };
      set({ transactions: [tempTx, ...get().transactions] });
      saveCache(get());

      // address, client_name and notes are NOT NULL: a blank one goes as ''.
      const out = await addRow("addTransaction", (userId) =>
        transactionRow({ ...tx, id, user_id: userId }, { insert: true }));
      if (out.status === "waiting") return true; // on the phone; the queue sends it
      if (out.status !== "saved") {
        set({ transactions: get().transactions.filter((t) => t.id !== id) });
        saveCache(get());
        if (out.status === "refused") toast.show(`Couldn't save the deal: ${writeErrorDetail(out.error)}`, "error");
        return false;
      }

      // Refresh with real server data
      await get().fetchAll();
      toast.show("Transaction logged \u2713", "success");
      return true;
    }, false),

    updateTransaction: (id, tx) => withMutationGuard(`updateTransaction_${id}`, async () => {
      const toast = useToastStore.getState();
      const user = await userForWrite();
      if (!user) return false;
      if (!(await inDatabase("transactions", id, user.id))) return false;

      const prevTransactions = get().transactions;
      set({
        transactions: prevTransactions.map((t) => (t.id === id ? { ...t, ...tx } : t)),
      });
      saveCache(get());

      // Stamp edited_at, as web does, so a future re-import won't overwrite
      // this manual edit (00121).
      const { error } = await supabase
        .from("transactions")
        .update({ ...transactionRow({ ...tx }), edited_at: new Date().toISOString() })
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("updateTransaction error:", error.code ?? "", error.message);
        set({ transactions: prevTransactions });
        saveCache(get());
        toast.show(
          isNetworkError(error)
            ? "Couldn't save the change. Check your connection."
            : `Couldn't save the change: ${writeErrorDetail(error)}`,
          "error",
        );
        return false;
      }

      await get().fetchAll();
      toast.show("Deal updated \u2713", "success");
      return true;
    }, false),

    deleteTransaction: (id) => withMutationGuard(`deleteTransaction_${id}`, async () => {
      const toast = useToastStore.getState();
      const user = await userForWrite();
      if (!user) return false;
      if (!(await inDatabase("transactions", id, user.id))) return false;

      const { error } = await supabase
        .from("transactions")
        .delete()
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("deleteTransaction error:", error.code ?? "", error.message);
        toast.show("Couldn't remove the deal. Try again.", "error");
        return false;
      }

      set({ transactions: get().transactions.filter((t) => t.id !== id) });
      saveCache(get());
      toast.show("Deal removed", "success");
      return true;
    }, false),

    advancePipelineStage: (dealId, newStage) => withMutationGuard(`advanceStage_${dealId}`, async () => {
      const toast = useToastStore.getState();
      // Closing records the sale (a linked transaction): closePipelineDeal.
      // A bare stage write to 'closed' left GCI without the deal.
      if (newStage === "closed") return false;
      const user = await userForWrite();
      if (!user) return false;
      if (!(await inDatabase("pipeline_deals", dealId, user.id))) return false;

      // Optimistic update
      const prevPipeline = get().pipeline;
      const fromStage = prevPipeline.find((d) => d.id === dealId)?.stage ?? null;
      set({
        pipeline: prevPipeline.map((d) =>
          d.id === dealId ? { ...d, stage: newStage } : d
        ),
      });
      saveCache(get());

      // Fire Supabase update in background
      let error: { code?: string; message?: string } | null;
      try {
        ({ error } = await withTimeout(
          (async () => supabase
            .from("pipeline_deals")
            .update({ stage: newStage })
            .eq("id", dealId)
            .eq("user_id", user.id))(),
          WRITE_TIMEOUT_MS,
        ));
      } catch (err) {
        error = { message: err instanceof Error ? err.message : String(err) };
      }

      if (error) {
        console.error("advancePipelineStage error:", error.code ?? "", error.message);
        if (isNetworkError(error)) {
          // Keep optimistic data — enqueue for retry when online
          useOfflineQueueStore.getState().enqueue("advanceStage", { dealId, newStage, fromStage }, user.id);
          toast.show(tCommon("saves.waiting"), "info");
          return true; // on the phone; the queue sends it
        }
        set({ pipeline: prevPipeline });
        saveCache(get());
        toast.show(`Couldn't update the stage: ${writeErrorDetail(error)}`, "error");
        return false;
      }

      useOfflineQueueStore.getState().dropStageMoves(dealId);
      toast.show("Stage updated \u2713", "success");
      return true;
    }, false),

    addPotentialDeal: (kind, fields) => withMutationGuard("addPotentialDeal", async () => {
      const toast = useToastStore.getState();
      const id = newRecordId();
      const add = ({ listing_appointment: "addListing", buyer_prospect: "addBuyer", referral: "addReferral" } as const)[kind];
      const list = ({ addListing: "listings", addBuyer: "pipeline", addReferral: "referrals" } as const)[add];
      const row = { ...fields, ...NEW_POTENTIAL_DEAL[kind], id };
      const { client_id, referrer_client_id } = fields as { client_id?: string | null; referrer_client_id?: string | null };

      // On the Deals tab at once, under the id the row is saved with.
      const put = (rows: { id: string }[]) => {
        set({ [list]: rows } as unknown as Partial<DataStore>);
        saveCache(get());
      };
      const shown = { ...row, created_at: new Date().toISOString() };
      put([shown, ...get()[list]]);

      const out = await addRow(
        add,
        (userId) => (add === "addBuyer" ? pipelineDealRow({ ...row, user_id: userId }) : { ...row, user_id: userId }),
        { waitFor: client_id ?? referrer_client_id },
      );
      if (out.status === "waiting") {
        if (kind === "listing_appointment") {
          set({ schedule: withAppointments(get().schedule, [row as unknown as ListingAppointment], localISODate()) });
          saveCache(get());
        }
        return true; // on the phone; the queue sends it
      }
      if (out.status !== "saved") {
        put(get()[list].filter((r) => r.id !== id));
        if (out.status === "refused") toast.show(`${tCommon("saves.potentialDealRefused")} ${writeErrorDetail(out.error)}.`, "error");
        return false;
      }
      toast.show(tCommon("saves.potentialDealSaved"), "success");
      void get().fetchAll();
      return true;
    }, false),

    addTask: (task) => withMutationGuard("addTask", async () => {
      const toast = useToastStore.getState();
      const id = newRecordId();
      const now = new Date().toISOString();
      const row = contactTaskRow({ ...task, notes: null, id });
      const put = (tasks: ContactTask[]) => {
        set({ tasks, nextTask: tasks[0] ?? null });
        saveCache(get());
      };
      put([...get().tasks, { ...row, user_id: "", completed_at: null, completed_via: null, created_at: now, updated_at: now }].sort(byDueDate));

      const out = await addRow("addTask", (userId) => ({ ...row, user_id: userId }), { waitFor: task.client_id });
      if (out.status === "waiting") return true; // on the phone; the queue sends it
      if (out.status !== "saved") {
        put(get().tasks.filter((t) => t.id !== id));
        if (out.status === "refused") toast.show(`${tCommon("saves.taskRefused")} ${writeErrorDetail(out.error)}.`, "error");
        return false;
      }
      toast.show(tCommon("saves.taskSaved"), "success");
      void get().fetchAll(); // a refresh already running began before this row
      return true;
    }, false),

    closePipelineDeal: (deal, close) => withMutationGuard(`closeDeal_${deal.id}`, async () => {
      const toast = useToastStore.getState();
      // Two writes that must land together (the writer undoes the first if
      // the second fails), so this is never queued for later.
      if (!useOfflineQueueStore.getState().isOnline) {
        toast.show("You're offline. Close the deal when you're back online.", "error");
        return false;
      }
      const user = await userForWrite();
      if (!user) return false;
      if (!(await inDatabase("pipeline_deals", deal.id, user.id))) return false;

      const closed = await recordPipelineDealClose(supabase, {
        userId: user.id,
        deal: {
          id: deal.id,
          address: deal.address ?? "",
          estimated_price: deal.estimated_price,
          original_estimated_price: deal.original_estimated_price ?? null,
        },
        clientName: close.clientName,
        salePrice: close.salePrice,
        commissionPct: close.commissionPct,
        side: close.side,
        date: close.date,
      });
      if (!closed.ok) {
        console.error("closePipelineDeal error:", closed.failedAt, closed.code ?? "");
        toast.show(
          closed.failedAt === "transaction" && closed.code === "23514"
            ? "Couldn't close the deal: a value is out of the allowed range"
            : "Couldn't close the deal. Nothing was saved, so try again.",
          "error",
        );
        return false;
      }

      useOfflineQueueStore.getState().dropStageMoves(deal.id);
      // The row stays at 'closed' in the database; it leaves the active list.
      set({ pipeline: get().pipeline.filter((d) => d.id !== deal.id) });
      saveCache(get());
      // Pull the new transaction so YTD GCI and the deal count include it.
      await get().fetchAll();
      toast.show("Deal closed and recorded \u2713", "success");
      return true;
    }, false),

    markPipelineDealLost: (dealId, reason, notes) => withMutationGuard(`lostDeal_${dealId}`, async () => {
      const toast = useToastStore.getState();
      if (useOfflineQueueStore.getState().isRowWaiting(dealId)) {
        const user = await userForWrite();
        if (!user || !(await inDatabase("pipeline_deals", dealId, user.id))) return false;
      }
      // Web's Lost dialog (pipeline/components/lost-opportunity-dialog.tsx):
      // the same RPC sets stage 'lost', lost_reason and lost_at in one write.
      const { error } = await supabase.rpc("fn_mark_opportunity_lost", {
        p_id: dealId,
        p_source: "buyer_prospect",
        p_lost_reason: reason,
        p_notes: notes.trim() || null,
      });
      if (error) {
        console.error("markPipelineDealLost error:", error.code ?? "", error.message);
        toast.show(
          isNetworkError(error)
            ? "Couldn't mark it lost. Check your connection."
            : "Couldn't mark it lost. Try again.",
          "error",
        );
        return false;
      }
      useOfflineQueueStore.getState().dropStageMoves(dealId);
      set({ pipeline: get().pipeline.filter((d) => d.id !== dealId) });
      saveCache(get());
      toast.show("Marked lost", "success");
      return true;
    }, false),

    completeTaskWithContact: (task, method, note) => withMutationGuard(`task_${task.id}`, async () => {
      const toast = useToastStore.getState();
      if (!(await taskInDatabase(task.id))) return false;
      const res = await completeWithContact(supabase, task, method, note);
      if (res.status === "failed") {
        toast.show("That didn't save. Try again.", "error");
        return false;
      }
      if (task.client_id) await afterClientContact(task.client_id);
      if (res.status === "logged_not_done") {
        toast.show("Logged on their profile, but the item is still on your list. Tap it and choose Just mark done.", "error");
        return false;
      }
      removeTask(task.id);
      toast.show("Saved to their profile and ticked off.", "success");
      return true;
    }, false),

    rescheduleTaskAfterAttempt: (task, method, note) => withMutationGuard(`task_${task.id}`, async () => {
      const toast = useToastStore.getState();
      if (!(await taskInDatabase(task.id))) return false;
      const res = await logAttemptAndReschedule(supabase, task, method, note);
      if (!res.ok) {
        toast.show("That didn't save. Try again.", "error");
        return false;
      }
      if (task.client_id) await afterClientContact(task.client_id);
      const tasks = get()
        .tasks.map((t) => (t.id === task.id ? { ...t, due_date: res.dueDate } : t))
        .sort((a, b) => a.due_date.localeCompare(b.due_date));
      set({ tasks, nextTask: tasks[0] ?? null });
      saveCache(get());
      toast.show("Noted on their profile. Moved to tomorrow.", "success");
      return true;
    }, false),

    markTaskDone: (task) => withMutationGuard(`task_${task.id}`, async () => {
      const toast = useToastStore.getState();
      if (!(await taskInDatabase(task.id))) return false;
      const done = await markItemDone(supabase, task.id, "done");
      if (!done) {
        toast.show("That didn't save. Try again.", "error");
        return false;
      }
      removeTask(task.id);
      return true;
    }, false),

    reopenTask: (task) => withMutationGuard(`task_${task.id}`, async () => {
      const toast = useToastStore.getState();
      if (!(await reopenItem(supabase, task.id))) {
        toast.show("Couldn't undo. Try again.", "error");
        return false;
      }
      const tasks = [...get().tasks.filter((t) => t.id !== task.id), { ...task, completed_at: null, completed_via: null }]
        .sort((a, b) => a.due_date.localeCompare(b.due_date));
      set({ tasks, nextTask: tasks[0] ?? null });
      saveCache(get());
      return true;
    }, false),

    updatePipelineDeal: async (dealId, updates) => {
      const toast = useToastStore.getState();
      const user = await userForWrite();
      if (!user) return false;
      if (!(await inDatabase("pipeline_deals", dealId, user.id))) return false;

      // Optimistic update \u2014 mirrors `updateClient` shape exactly.
      const prevPipeline = get().pipeline;
      set({
        pipeline: prevPipeline.map((d) =>
          d.id === dealId ? { ...d, ...updates } : d
        ),
      });
      saveCache(get());

      // A blank address / client / notes goes as '' (NOT NULL columns).
      const { error } = await supabase
        .from("pipeline_deals")
        .update(pipelineDealRow({ ...updates }))
        .eq("id", dealId)
        .eq("user_id", user.id);

      if (error) {
        console.error("updatePipelineDeal error:", error);
        // Rollback \u2014 same pattern as updateClient (clear toast lets the user retry)
        set({ pipeline: prevPipeline });
        saveCache(get());
        toast.show("Failed to update deal \u2014 tap to retry", "error", () =>
          get().updatePipelineDeal(dealId, updates),
        );
        return false;
      }

      toast.show("Deal updated \u2713", "success");
      return true;
    },

    importClients: async (candidates, onProgress) => {
      const user = await userForWrite();
      if (!user) return { added: 0, skipped: 0, failed: candidates.length };
      const BATCH = 100;
      let added = 0;
      let skipped = 0;
      let failed = 0;
      for (let i = 0; i < candidates.length; i += BATCH) {
        // Every row carries every column (NOT NULL ones included): a bulk
        // insert sends null for a key one row lacks, which would override a
        // column default.
        const rows = candidates.slice(i, i + BATCH).map((c) =>
          clientRow({
            user_id: user.id,
            name: c.name,
            first_name: c.first_name,
            last_name: c.last_name,
            phone: c.phone,
            phone_type: c.phone_type,
            secondary_phone: c.secondary_phone,
            secondary_phone_type: c.secondary_phone_type,
            email: c.email,
            secondary_email: c.secondary_email,
            birthdate: c.birthdate,
            status: "cruising",
            lead_source: IMPORT_LEAD_SOURCE,
            tags: [IMPORT_TAG],
            preferred_contact: c.phone || !c.email ? "phone" : "email",
            communication_tone: "friendly",
            property_interest_type: "budget",
            country: "Canada",
          }),
        );
        const { data, error } = await supabase
          .from("clients")
          .upsert(rows, { onConflict: "user_id,name_search", ignoreDuplicates: true })
          .select("id");
        if (error) {
          console.error("importClients error:", error.code ?? "", error.message);
          failed += rows.length;
        } else {
          const n = data?.length ?? 0;
          added += n;
          skipped += rows.length - n;
        }
        onProgress?.(Math.min(i + BATCH, candidates.length));
      }
      await get().fetchClients();
      return { added, skipped, failed };
    },

    addClient: (client) => withMutationGuard("addClient", async () => {
      const toast = useToastStore.getState();
      // Apply the same defaults the web `handleAddClient` uses, so the
      // optimistic row matches what the DB will write. Anything the caller
      // passed in overrides these.
      const defaults = {
        first_name: null,
        last_name: null,
        email: null,
        phone: null,
        phone_type: "mobile" as const,
        secondary_email: null,
        secondary_phone: null,
        secondary_phone_type: "mobile" as const,
        preferred_contact: "phone" as const,
        communication_tone: "friendly" as const,
        lead_source: null,
        last_contact_at: null,
        notes: null,
        birthdate: null,
        street_address: null,
        unit_number: null,
        city: null,
        province_region: null,
        postal_code: null,
        country: "Canada",
        property_interest: null,
        property_interest_type: "budget" as const,
        timeframe: null,
        buyer_pre_approved: null,
        buyer_pre_approval_amount: null,
        buyer_financing_type: null,
        buyer_target_close_date: null,
        buyer_target_area: null,
        archived_at: null,
        archive_reason: null,
      };
      const merged: Omit<Client, "id" | "created_at"> = {
        ...defaults,
        ...client,
      };

      // Optimistic insert, under the id the row is saved with: a call logged
      // on them before they reach the database finds them there after.
      const id = newRecordId();
      const tempClient: Client = {
        ...merged,
        id,
        created_at: new Date().toISOString(),
      };
      set({ clients: [tempClient, ...get().clients] });
      saveCache(get());

      // name_search (NOT NULL, no default) follows name, as web's add does.
      const out = await addRow("addClient", (userId) => clientRow({ ...merged, id, user_id: userId }));
      if (out.status === "waiting") return true; // on the phone; the queue sends it
      if (out.status !== "saved") {
        set({ clients: get().clients.filter((c) => c.id !== id) });
        saveCache(get());
        if (out.status === "refused") {
          toast.show(
            out.error.code === "23505"
              ? `${client.name} is already in your clients`
              : `Couldn't add the client: ${writeErrorDetail(out.error)}`,
            "error",
          );
        }
        return false;
      }

      // Refresh with real server data
      await get().fetchClients();
      toast.show("Client added", "success");
      return true;
    }, false),

    addActivity: (activity) => withMutationGuard("addActivity", () =>
      logActivity(activity, "Couldn't log the activity"), false),

    addReceipt: (receipt) => withMutationGuard("addReceipt", async () => {
      const out = await addRow("addReceipt", (userId) => ({ ...receipt, user_id: userId }));
      if (out.status === "refused") {
        useToastStore.getState().show(`Couldn't save the receipt: ${writeErrorDetail(out.error)}`, "error");
      }
      if (out.status !== "saved" && out.status !== "waiting") return false;
      const { ocr_raw: _raw, ...shown } = receipt;
      set({ receipts: [{ ...shown, created_at: new Date().toISOString() }, ...get().receipts.filter((r) => r.id !== receipt.id)] });
      saveCache(get());
      if (out.status === "saved") {
        useToastStore.getState().show(tCommon("saves.receiptSaved"), "success");
        void get().fetchReceipts();
      }
      return true;
    }, false),

    updateClient: async (clientId, updates) => {
      const toast = useToastStore.getState();
      const user = await userForWrite();
      if (!user) return false;
      if (!(await inDatabase("clients", clientId, user.id))) return false;

      // Optimistic update
      const prevClients = get().clients;
      set({
        clients: prevClients.map((c) =>
          c.id === clientId ? { ...c, ...updates } : c
        ),
      });
      saveCache(get());

      // A rename recomputes name_search, as web's does, or duplicate
      // detection and imports miss the corrected name.
      const { error } = await supabase
        .from("clients")
        .update(clientRow({ ...updates }))
        .eq("id", clientId)
        .eq("user_id", user.id);

      if (error) {
        console.error("updateClient error:", error);
        // Rollback
        set({ clients: prevClients });
        saveCache(get());
        toast.show("Failed to update client \u2014 tap to retry", "error", () =>
          get().updateClient(clientId, updates)
        );
        return false;
      }

      toast.show("Client updated \u2713", "success");
      return true;
    },

    updateOutreachDraft: async (id, subject, body) => {
      const user = await userForWrite();
      if (!user) return false;

      const { error } = await supabase
        .from("outreach_queue")
        .update({
          final_subject: subject,
          final_body: body,
        })
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("updateOutreachDraft error:", error);
        useToastStore.getState().show(isNetworkError(error) ? tCommon("saves.offline") : "Couldn't save the draft. Try again.", "error");
        return false;
      }

      // Update local state without refetching
      set({
        outreachQueue: get().outreachQueue.map((item) =>
          item.id === id
            ? { ...item, final_subject: subject, final_body: body }
            : item
        ),
      });
      return true;
    },

    draftTexts: async (clientIds, purpose, note, opts) => {
      const session = (await supabase.auth.getSession()).data.session;
      if (!session) return { error: "Please sign in again." };
      const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";
      try {
        const res = await fetch(`${API_URL}/api/mobile/outreach/draft-texts`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
          body: JSON.stringify({ client_ids: clientIds, purpose, note: note ?? undefined, source: opts?.source }),
        });
        const json = (await res.json().catch(() => ({}))) as { results?: DraftTextResult[]; error?: string };
        if (!res.ok || !json.results) {
          return { error: json.error ?? "Couldn't draft the texts. Please try again." };
        }
        await get().fetchOutreach();
        return { results: json.results };
      } catch {
        return { error: "Couldn't reach Agent Runway. Check your connection and try again." };
      }
    },

    markTexted: async (id, body) => {
      const session = (await supabase.auth.getSession()).data.session;
      if (!session) return false;
      const API_URL = process.env.EXPO_PUBLIC_API_URL ?? "https://agentrunway.ca";
      try {
        const res = await fetch(`${API_URL}/api/mobile/outreach/texted`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
          body: JSON.stringify({ outreach_id: id, body }),
        });
        const json = (await res.json().catch(() => ({}))) as { ok?: boolean };
        if (!json.ok) return false;
        const queue = get().outreachQueue.filter((item) => item.id !== id);
        set({
          outreachQueue: queue,
          outreachReadyCount: queue.filter((i) => i.status === "ready").length,
        });
        // The server logged a Text activity with it.
        noteActivity(new Date().toISOString());
        return true;
      } catch {
        return false;
      }
    },

    skipOutreach: async (id) => {
      const user = await userForWrite();
      if (!user) return false;

      const { error } = await supabase
        .from("outreach_queue")
        .update({ status: "skipped" })
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("skipOutreach error:", error);
        return false;
      }

      // Remove from local queue
      const queue = get().outreachQueue.filter((item) => item.id !== id);
      set({
        outreachQueue: queue,
        outreachReadyCount: queue.filter((i) => i.status === "ready").length,
      });
      saveCache(get());
      return true;
    },

    fetchClientActivities: async (clientId: string) => {
      // Simple 60-second cache — skip if fetched recently
      const lastFetchedAt = get()._clientActivitiesFetchedAt[clientId];
      if (lastFetchedAt && Date.now() - lastFetchedAt < 60_000) return true;

      // Not auth.getUser(), which asks the server: with no signal the open
      // profile kept its spinner and never showed the call just logged
      // (found 2026-12-19).
      const { userId, offline } = await whoIsWriting();
      if (!userId) return false;

      // What the phone has goes up first: a call just logged with no signal
      // was hidden for the 7 seconds the read below takes to give up.
      const show = (rows: ContactActivity[]) => set({
        clientActivities: {
          ...get().clientActivities,
          [clientId]: withWaitingRows(
            rows, useOfflineQueueStore.getState().queue, userId, "addActivity", (a) => a.client_id === clientId,
          ),
        },
      });
      show(get().clientActivities[clientId] ?? []);

      let read: ContactActivity[] | null = null;
      if (!offline) {
        try {
          const { data } = await withTimeout(
            Promise.resolve(
              supabase
                .from("contact_activities")
                .select("*")
                .eq("user_id", userId)
                .eq("client_id", clientId)
                .order("activity_date", { ascending: false })
                .limit(20),
            ),
            WRITE_TIMEOUT_MS,
          );
          read = data as ContactActivity[] | null;
        } catch {
          // No answer in time: what the phone has is shown below.
        }
      }

      show(read ?? get().clientActivities[clientId] ?? []);
      // Unread, it is asked for again the next time the profile opens.
      if (read) set({ _clientActivitiesFetchedAt: { ...get()._clientActivitiesFetchedAt, [clientId]: Date.now() } });
      return read !== null || lastFetchedAt !== undefined;
    },

    getClientDeals: (clientName: string) => {
      const state = get();
      const q = clientName.toLowerCase();
      return {
        pipeline: state.pipeline.filter(
          (d) => d.client_name && d.client_name.toLowerCase() === q
        ),
        transactions: state.transactions.filter(
          (t) => t.client_name && t.client_name.toLowerCase() === q
        ),
      };
    },

    search: (query: string) => {
      const q = query.toLowerCase().trim();
      if (!q) return { clients: [], pipeline: [], transactions: [] };

      const state = get();

      const clients = state.clients
        .filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.email && c.email.toLowerCase().includes(q)) ||
            (c.phone && c.phone.toLowerCase().includes(q))
        )
        .slice(0, 10);

      const pipeline = state.pipeline
        .filter(
          (d) =>
            (d.address && d.address.toLowerCase().includes(q)) ||
            (d.client_name && d.client_name.toLowerCase().includes(q))
        )
        .slice(0, 10);

      const transactions = state.transactions
        .filter(
          (t) =>
            (t.address && t.address.toLowerCase().includes(q)) ||
            (t.client_name && t.client_name.toLowerCase().includes(q))
        )
        .slice(0, 10);

      return { clients, pipeline, transactions };
    },

    ytdGci: () => {
      const txs = get().transactions;
      // Canonical GCI per deal (core computeGCI), as web's Transactions tab.
      return txs
        .filter((t) => t.status === "closed")
        .reduce((sum, t) => sum + computeGCI(t), 0);
    },

    ytdDealCount: () => {
      return get().transactions.filter((t) => t.status === "closed").length;
    },

    pipelineValue: () => {
      const { pipeline, listings, referrals } = get();
      return pipeline.reduce((sum, d) => sum + d.estimated_price, 0)
        + listings.reduce((sum, l) => sum + (l.estimated_list_price ?? 0), 0)
        + referrals.reduce((sum, x) => sum + (x.estimated_price ?? 0), 0);
    },

    pipelineCount: () => {
      return get().pipeline.length + get().listings.length + get().referrals.length;
    },

    /**
     * Runway Score — reads the snapshot saved by the web dashboard to Supabase.
     * The web computes the score using seasonal weights, structured expense
     * categories, benchmark engine, and survival engine. Mobile simply displays
     * the web's computed result for guaranteed parity.
     *
     * Returns 0 if no snapshot exists yet (user hasn't loaded web dashboard).
     */
    runwayScore: (): number => {
      const snapshot = get().settings?.runway_score_snapshot;
      return snapshot?.score ?? 0;
    },

    // ── Smart Lists & Today's Briefing ──────────────────────────────────────

    todayBriefing: () => {
      const state = get();

      // Preferred path: engine-emitted briefings from /api/mobile/briefing
      // (see audit red flag #3). When we have them, supplement with the
      // mobile-only `task_due_today` + `hot_pipeline` rules that aren't
      // in the engine yet.
      if (state.briefings.length > 0) {
        const items: BriefingItem[] = [...state.briefings];
        const DAY = 86400000;

        // Mobile-only: tasks due today (engine doesn't surface tasks)
        const todayStr = localISODate();
        const dueTasks = state.tasks.filter(
          (t) => t.due_date && t.due_date.startsWith(todayStr),
        );
        for (const task of dueTasks.slice(0, 2)) {
          items.push({
            id: `task_${task.id}`,
            type: "task_due_today",
            severity: task.priority === "high" ? "urgent" : "attention",
            clientName: task.title,
            title: task.title,
            detail:
              task.priority === "high"
                ? "High priority · Due today"
                : "Due today",
            actionLabel: "Do It",
          });
        }

        // Mobile-only: hot pipeline (offer / conditional / firm)
        const hot = state.pipeline.filter(
          (d) =>
            d.stage === "offer" ||
            d.stage === "conditional" ||
            d.stage === "firm",
        );
        for (const deal of hot.slice(0, 2)) {
          const p = deal.estimated_price;
          const priceStr =
            p >= 1_000_000
              ? `$${(p / 1_000_000).toFixed(1)}M`
              : p >= 1_000
                ? `$${(p / 1_000).toFixed(0)}K`
                : `$${Math.round(p)}`;
          items.push({
            id: `hot_${deal.id}`,
            type: "hot_pipeline",
            severity: "attention",
            clientName: deal.client_name || "Pipeline Deal",
            title: deal.address || deal.client_name || "Pipeline Deal",
            detail: `${deal.stage.charAt(0).toUpperCase() + deal.stage.slice(1)} · ${priceStr}`,
            actionLabel: "View",
          });
        }

        const order: Record<string, number> = {
          urgent: 0,
          attention: 1,
          upcoming: 2,
        };
        items.sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3));
        // Silence unused-var warning from the `now`/`DAY` reservations in
        // the legacy fallback below — keep them scoped down there only.
        void DAY;
        return items.slice(0, 9);
      }

      // Fallback: legacy local heuristic. Only triggers when the engine
      // briefing hasn't loaded yet (cold start / offline first-launch).
      // Mirrors the pre-2026-05-27 behavior. See audit red flag #3.
      const items: BriefingItem[] = [];
      const now = Date.now();
      const DAY = 86400000;
      const activeStatuses = new Set(["boarding", "scheduled", "in_flight"]);

      // 1. Uncontacted leads — never contacted (urgent)
      const uncontacted = state.clients.filter(
        (cl) => cl.status === "boarding" && !cl.last_contact_at
      );
      for (const cl of uncontacted.slice(0, 3)) {
        const createdMs = safeDateMs(cl.created_at);
        const daysOld = createdMs ? Math.floor((now - createdMs) / DAY) : 0;
        items.push({
          id: `uncontacted_${cl.id}`,
          type: "uncontacted_lead",
          severity: daysOld > 2 ? "urgent" : "attention",
          clientId: cl.id,
          clientName: cl.name,
          title: cl.name,
          detail:
            daysOld === 0
              ? "New lead — never contacted"
              : `New lead — ${daysOld}d without contact`,
          actionLabel: "Reach Out",
        });
      }

      // 2. Overdue follow-ups — active clients, 14+ days since contact
      const overdue = state.clients
        .filter((cl) => {
          if (!activeStatuses.has(cl.status)) return false;
          if (!cl.last_contact_at) return false;
          return now - new Date(cl.last_contact_at).getTime() > 14 * DAY;
        })
        .sort((a, b) => {
          const aT = new Date(a.last_contact_at!).getTime();
          const bT = new Date(b.last_contact_at!).getTime();
          return aT - bT;
        });

      for (const cl of overdue.slice(0, 3)) {
        const days = Math.floor(
          (now - new Date(cl.last_contact_at!).getTime()) / DAY
        );
        const isVip = cl.tags?.some(
          (t) => t.toLowerCase() === "vip" || t.toLowerCase() === "high value"
        );
        items.push({
          id: `overdue_${cl.id}`,
          type: "overdue_followup",
          severity: days > 30 || isVip ? "urgent" : "attention",
          clientId: cl.id,
          clientName: cl.name,
          title: cl.name,
          detail: `${days}d without contact${isVip ? " · VIP" : ""}`,
          actionLabel: "Follow Up",
        });
      }

      // 3. Tasks due today
      const todayStr = localISODate();
      const dueTasks = state.tasks.filter(
        (t) => t.due_date && t.due_date.startsWith(todayStr)
      );
      for (const task of dueTasks.slice(0, 2)) {
        items.push({
          id: `task_${task.id}`,
          type: "task_due_today",
          severity: task.priority === "high" ? "urgent" : "attention",
          clientName: task.title,
          title: task.title,
          detail:
            task.priority === "high"
              ? "High priority · Due today"
              : "Due today",
          actionLabel: "Do It",
        });
      }

      // 4. Hot pipeline — offer / conditional / firm
      const hot = state.pipeline.filter(
        (d) =>
          d.stage === "offer" ||
          d.stage === "conditional" ||
          d.stage === "firm"
      );
      for (const deal of hot.slice(0, 2)) {
        const p = deal.estimated_price;
        const priceStr =
          p >= 1_000_000
            ? `$${(p / 1_000_000).toFixed(1)}M`
            : p >= 1_000
              ? `$${(p / 1_000).toFixed(0)}K`
              : `$${Math.round(p)}`;
        items.push({
          id: `hot_${deal.id}`,
          type: "hot_pipeline",
          severity: "attention",
          clientName: deal.client_name || "Pipeline Deal",
          title: deal.address || deal.client_name || "Pipeline Deal",
          detail: `${deal.stage.charAt(0).toUpperCase() + deal.stage.slice(1)} · ${priceStr}`,
          actionLabel: "View",
        });
      }

      // 5. Birthdays this week
      // Whole calendar days on the phone's own day, the same count the
      // server briefing uses (nextYearlyDate). Parsing the date-only
      // birthdate as a Date gives UTC midnight, the evening before here, and
      // flooring the hours left dropped a birthday on the day itself.
      let bdayCount = 0;
      for (const cl of state.clients) {
        if (bdayCount >= 2) break;
        if (!cl.birthdate) continue;
        const birthday = nextYearlyDate(cl.birthdate);
        if (!birthday) continue;
        const { daysUntil } = birthday;
        if (daysUntil <= 7) {
          items.push({
            id: `bday_${cl.id}`,
            type: "birthday_soon",
            severity: daysUntil === 0 ? "attention" : "upcoming",
            clientId: cl.id,
            clientName: cl.name,
            title: cl.name,
            detail:
              daysUntil === 0
                ? "Birthday today!"
                : daysUntil === 1
                  ? "Birthday tomorrow"
                  : `Birthday in ${daysUntil} days`,
            actionLabel: daysUntil === 0 ? "Wish" : "Plan",
          });
          bdayCount++;
        }
      }

      // Sort: urgent → attention → upcoming
      const order: Record<string, number> = {
        urgent: 0,
        attention: 1,
        upcoming: 2,
      };
      items.sort((a, b) => order[a.severity] - order[b.severity]);

      return items.slice(0, 7);
    },

    // Counted from the lists themselves, so a count is what its list shows.
    smartListCounts: () => {
      const overdue = get().overdueFollowupClients();
      const uncontacted = get().uncontactedLeadClients();
      return {
        overdueFollowups: overdue.length,
        hotPipeline: get().hotPipelineDeals().length,
        uncontactedLeads: uncontacted.length,
        needFollowUp: new Set([...overdue, ...uncontacted].map((cl) => cl.id)).size,
      };
    },

    overdueFollowupClients: () => {
      const state = get();
      const now = Date.now();
      const DAY = 86400000;
      const activeStatuses = new Set([
        "boarding",
        "scheduled",
        "in_flight",
      ]);
      return state.clients
        .filter((cl) => {
          if (!activeStatuses.has(cl.status)) return false;
          if (!cl.last_contact_at) return cl.status === "boarding";
          const ms = safeDateMs(cl.last_contact_at);
          return ms ? now - ms > 14 * DAY : false;
        })
        .sort((a, b) => {
          const aT = safeDateMs(a.last_contact_at) ?? 0;
          const bT = safeDateMs(b.last_contact_at) ?? 0;
          return aT - bT;
        });
    },

    uncontactedLeadClients: () => {
      return get().clients.filter(
        (cl) => cl.status === "boarding" && !cl.last_contact_at
      );
    },

    hotPipelineDeals: () => {
      return get().pipeline.filter(
        (d) =>
          d.stage === "offer" ||
          d.stage === "conditional" ||
          d.stage === "firm"
      );
    },

    // ── Activity Tracking ───────────────────────────────────────────────────

    // Both read recentActivityDates (the last 60 days, every client), not
    // clientActivities, which fills one client at a time when a profile is
    // opened. activity_date is a UTC timestamp: its day is the phone's
    // calendar day (lib/activity-streak), and so is "today". On the UTC day
    // the count restarted at 9 pm Atlantic and the streak filed an evening's
    // activity under the next day.
    todayActivityCount: () => activitiesOnDay(get().recentActivityDates, localISODate()),

    contactStreak: () => activityStreak(activityDays(get().recentActivityDates), localISODate()),

    clientPipelineContext: (clientName: string) => {
      const state = get();
      const q = clientName.toLowerCase();
      const deals = state.pipeline.filter(
        (d) => d.client_name && d.client_name.toLowerCase() === q
      );
      if (deals.length === 0) return null;

      const deal = deals[0];
      const stage =
        deal.stage.charAt(0).toUpperCase() + deal.stage.slice(1);
      const price =
        deal.estimated_price >= 1_000_000
          ? `$${(deal.estimated_price / 1_000_000).toFixed(1)}M`
          : deal.estimated_price >= 1_000
            ? `$${(deal.estimated_price / 1_000).toFixed(0)}K`
            : `$${Math.round(deal.estimated_price)}`;
      const addr = deal.address ? ` at ${deal.address}` : "";
      return `${stage} deal${addr} · ${price}`;
    },

    refreshClient: async (clientId) => {
      const { data: sess } = await supabase.auth.getSession();
      const userId = sess.session?.user?.id;
      if (!userId) return;
      set({ _clientActivitiesFetchedAt: { ...get()._clientActivitiesFetchedAt, [clientId]: 0 } });
      await rereadClient(clientId, userId);
    },

    quickLogActivity: (clientId, type) =>
      // contact_activities.description is NOT NULL: '' for a plain call or text.
      logActivity(
        {
          client_id: clientId,
          type: type === "voicemail" ? "call" : type,
          description: type === "voicemail" ? "Left voicemail" : type === "email" ? "Sent email" : "",
          activity_date: new Date().toISOString(),
        },
        "Couldn't log it",
      ),
  };
});
