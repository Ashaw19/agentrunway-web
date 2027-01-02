/**
 * Reply drafts and phone alerts for new mail (email assistant part 5, piece 2).
 *
 * Per user with an Outlook connection (skipped silently without one), and
 * only for inbox mail that owes a reply, received since the inbox sync began
 * and in the last 14 days, in this order, stopping at the deadline:
 *  1. Replied: Andrew's own reply in Sent (same conversation, later) sets
 *     replied_at and clears that email's reply and unanswered alerts (a sent
 *     event is deleted; a pending row is cleared without a Graph call).
 *  2. Drafts: an email that owes a reply gets one Outlook draft (never sent),
 *     then a reply alert ("Reply needed", with no link, when drafting
 *     failed). The row is claimed ('requesting') before Graph is asked, so
 *     two runs can't both draft, and a claim left by a run that died looks in
 *     Drafts before creating another.
 *  3. Unanswered: two business days on with no reply, one more alert (making
 *     the draft first if it is missing). Such an email gets no reply alert.
 *  4. Notices: each email from a notice-only service (notice-senders.ts:
 *     Touchbase), received since the inbox sync began and in the last 14
 *     days, gets one "notice" alert saying it came in, with no draft link.
 *     Such mail never gets a draft or a reply or unanswered alert.
 *  5. Open discrepancy and condition_email flags and 'ask' receipts created
 *     since ALERTS_START get one alert each; a flag only when it came from
 *     mail received since the inbox sync began (never from backfilled mail,
 *     never without an email).
 * A draft never goes to anyone but the person its text is written to. For an
 * email naming a lead: from a lead source (lead-sources.ts) with the lead's
 * email address, the draft is addressed to the lead and its alerts say "New
 * lead: <name>"; written by the lead themselves (their address is the
 * sender's), it is drafted as usual; otherwise there is no draft ('skipped')
 * but still a "New lead: <name>" alert, with no draft link. The same lead
 * often arrives twice (a notice and a forward): a lead email addressed to a
 * lead (same email address) already drafted, or being drafted, from mail
 * received within 7 days of it is marked 'skipped', with no draft and no alert.
 * An alert row is inserted first (the unique key stops duplicates), then the
 * event is created. At most 30 alerts are created per user per Atlantic day
 * (sent ones, cleared ones included).
 * Push (lib/push): with the APNs key set and a phone registered for the
 * user, an alert is a 'push' row instead of a calendar event: sent at once
 * in the day, at 7:30 at night, three tries two minutes apart. A push that
 * can't be sent (no phone left, three failed tries, push switched off)
 * becomes a pending calendar alert and goes on the Outlook calendar as before.
 * A push already sent can't be taken back; one still waiting is cleared.
 * A Graph 429 (throttled) is not counted against a draft's or an alert's
 * three tries, and it ends that user's run: no more Graph calls until the
 * next 5-minute run. A new draft (lookup, create, set text: up to ~45 s) is
 * not started with under 50 s of the run budget left.
 * Logs carry ids and status codes only. The runner never throws.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { APP_TIME_ZONE, atlanticDayStart, atlanticISODate } from "@agent-runway/core/lib/local-date";
import type { AssistantAlertKind, AssistantAlertStatus, MailMessage } from "@agent-runway/core/types/database";
import type { AlertInput, createAlert, deleteAlert } from "@/lib/microsoft/alert-calendar";
import type { createReplyDraft, findDraftInConversation } from "@/lib/microsoft/mail-client";
import { smsLink } from "@/lib/microsoft/alert-calendar";
import type { ApnsKey, ApnsPost } from "@/lib/push/apns";
import { activePushDevices, type PushDevice } from "@/lib/push/devices";
import { sendPushToDevices } from "@/lib/push/deliver";
import { showingForMail } from "./booked-showings";
import { isLeadSource, readTrustedForwarders } from "./lead-sources";
import { NOTICE_ONLY_SENDERS, noticeSenderLabel } from "./notice-senders";
import { normaliseUnderstanding } from "./review-display";
import {
  alertAt, displayName, leadAlertTitle, needsDraft, noticeAlertTitle, receiptQuestionTitle, replyAlertTitle, replyNeededTitle, unansweredDue,
  unansweredTitle,
} from "./reply-rules";
import type { MailUnderstanding } from "./understanding";

/** Flags and receipt questions created before this never alert. */
export const ALERTS_START = new Date("2026-12-11T00:00:00Z");

const AR_URL = "https://agentrunway.ca/assistant";
const FLAG_WHAT = "Agent Runway noticed this in an email. Open the Assistant page to look.";
const RECEIPT_WHAT = "Agent Runway needs to know if this receipt is for the business.";
const FLAG_KINDS = ["discrepancy", "condition_email"];
const MAX_DRAFT_ATTEMPTS = 3;
const MAX_ALERT_ATTEMPTS = 3;
const DAILY_ALERT_CAP = 30;
const DRAFT_BATCH = 10;
const UNANSWERED_BATCH = 10;
const OTHER_BATCH = 20;
const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
/** Two emails for the same lead within this long of each other get one draft. */
const LEAD_DUPLICATE_MS = 7 * 24 * 60 * 60 * 1000;
const LEAD_SUBJECT = "Thanks for reaching out";
/** A draft can take three 15 s Graph calls; don't start one with less left than this. */
const DRAFT_BUDGET_MS = 50_000;
/** A pending alert younger than this may still be mid-call in another run. */
const RETRY_AFTER_MS = 2 * 60 * 1000;
const ROW_LIMIT = 500;
const CHUNK = 100;
/** Conversation ids are long; 20 keeps the Sent lookup URL short. */
const CONV_CHUNK = 20;
const LOG = "[drafts-alerts]";

export interface DraftsAlertsDeps {
  admin: SupabaseClient;
  now: () => Date;
  tokenForUser: (userId: string) => Promise<string | null>;
  graph: {
    createReplyDraft: typeof createReplyDraft;
    findDraftInConversation: typeof findDraftInConversation;
    createAlert: typeof createAlert;
    deleteAlert: typeof deleteAlert;
  };
  /**
   * Push to the iPhone app (lib/push). Set when the APNs key is configured;
   * a user with a registered phone then gets alerts by push, not calendar.
   */
  push?: { key: ApnsKey; post?: ApnsPost } | null;
}

export interface DraftsAlertsResult {
  drafts: number;
  alerts: number;
  cleared: number;
  errors: number;
}

type MailRow = Pick<
  MailMessage,
  | "id" | "graph_id" | "conversation_id" | "folder" | "from_name" | "from_address" | "subject" | "received_at"
  | "applied_at" | "understanding" | "draft_state" | "draft_graph_id" | "draft_web_link" | "draft_attempts"
>;
const MAIL_COLUMNS =
  "id, graph_id, conversation_id, folder, from_name, from_address, subject, received_at, " +
  "applied_at, understanding, draft_state, draft_graph_id, draft_web_link, draft_attempts";

interface AlertRow {
  id: string;
  kind: AssistantAlertKind;
  source_id: string;
  event_id: string | null;
  status: AssistantAlertStatus;
  attempts: number;
  updated_at: string;
  channel: "calendar" | "push";
  alert_at: string;
  push_title: string | null;
  push_body: string | null;
  push_url: string | null;
}
const ALERT_COLUMNS =
  "id, kind, source_id, event_id, status, attempts, updated_at, channel, alert_at, push_title, push_body, push_url";

type Lead = NonNullable<MailUnderstanding["lead"]>;
/**
 * draft: "toLead", addressed to the lead (a lead source with the lead's
 * email); "normal", a reply to the sender; "none", no draft at all (a lead
 * that can't be reached by replying or addressing). lead: set when the
 * alerts are titled by the lead ("toLead" and "none").
 */
type Worthy = { m: MailRow; u: MailUnderstanding; lead: Lead | null; draft: "toLead" | "normal" | "none" };
type Content = Omit<AlertInput, "at">;

interface Ctx {
  deps: DraftsAlertsDeps;
  userId: string;
  token: string;
  deadlineMs: number;
  out: DraftsAlertsResult;
  sentToday: number;
  /** Graph answered 429: no more Graph calls for this user this run. */
  throttled: boolean;
  /** The user's phones that take push; empty when push is off or there are none. */
  devices: PushDevice[];
}

/** A database error as a thrown Error carrying only its code (messages can quote row values). */
function dbError(label: string, error: { code?: string }): Error {
  return Object.assign(new Error(`${label} failed`), { status: error.code ?? "db" });
}

function statusOf(err: unknown): string {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" || typeof s === "string" ? String(s) : "no status";
}

/** Graph throttled the call: try again later without counting it as a try. */
const throttled = (err: unknown) => (err as { status?: unknown } | null)?.status === 429;

function fail(ctx: Ctx, what: string, id: string, err: unknown): void {
  if (throttled(err)) ctx.throttled = true;
  ctx.out.errors++;
  console.warn(LOG, what, id, statusOf(err));
}

/** Past the deadline, or Graph throttled this user: start nothing more. */
const stopped = (ctx: Ctx) => ctx.throttled || ctx.deps.now().getTime() > ctx.deadlineMs;
/** Enough of the run left to make a whole draft. */
const draftTime = (ctx: Ctx) => ctx.deadlineMs - ctx.deps.now().getTime() >= DRAFT_BUDGET_MS;
const key = (kind: AssistantAlertKind, id: string) => `${kind}:${id}`;
const noDashes = (s: string) => s.replace(/[\u2013\u2014]/g, "-");

function chunks<T>(list: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export async function runDraftsAndAlerts(
  deps: DraftsAlertsDeps,
  opts: { deadlineMs?: number } = {},
): Promise<DraftsAlertsResult> {
  const out: DraftsAlertsResult = { drafts: 0, alerts: 0, cleared: 0, errors: 0 };
  const deadlineMs = opts.deadlineMs ?? Number.POSITIVE_INFINITY;
  try {
    const { data, error } = await deps.admin.from("mail_sync_state").select("user_id, started_at").eq("folder", "inbox");
    if (error) throw dbError("mail_sync_state", error);
    for (const s of (data ?? []) as Array<{ user_id: string; started_at: string }>) {
      if (deps.now().getTime() > deadlineMs) break;
      const ctx: Ctx = { deps, userId: s.user_id, token: "", deadlineMs, out, sentToday: 0, throttled: false, devices: [] };
      try {
        const token = await deps.tokenForUser(s.user_id);
        if (!token) continue;
        ctx.token = token;
        await runForUser(ctx, s.started_at);
      } catch (err) {
        fail(ctx, "user run failed", s.user_id, err);
      }
    }
  } catch (err) {
    out.errors++;
    console.warn(LOG, "run failed", statusOf(err));
  }
  return out;
}

async function runForUser(ctx: Ctx, startedAt: string): Promise<void> {
  const { admin } = ctx.deps;
  const now = ctx.deps.now();

  const dayStart = atlanticDayStart(atlanticISODate(now)).toISOString();
  // Alerts created today that reached the phone: sent, or sent then cleared.
  const { data: sentRows, error: capError } = await admin
    .from("assistant_alerts").select("id")
    .eq("user_id", ctx.userId).in("status", ["sent", "cleared"]).gte("created_at", dayStart)
    .limit(DAILY_ALERT_CAP);
  if (capError) throw dbError("assistant_alerts cap", capError);
  // Pushes made today and waiting for their time (night) count too.
  const { data: waitingRows, error: waitError } = await admin
    .from("assistant_alerts").select("id")
    .eq("user_id", ctx.userId).eq("channel", "push").eq("status", "pending").gte("created_at", dayStart)
    .limit(DAILY_ALERT_CAP);
  if (waitError) throw dbError("assistant_alerts cap", waitError);
  ctx.sentToday = (sentRows ?? []).length + (waitingRows ?? []).length;


  // Only mail that owes a reply, so other mail never crowds it out of the
  // limit; newest first for the same reason, then worked oldest first.
  const cutoff = new Date(Math.max(Date.parse(startedAt), now.getTime() - LOOKBACK_MS)).toISOString();
  const { data, error } = await admin
    .from("mail_messages").select(MAIL_COLUMNS)
    .eq("user_id", ctx.userId).eq("folder", "inbox").is("replied_at", null).not("applied_at", "is", null)
    .eq("understanding->>replyOwed", "true")
    .gte("received_at", cutoff).order("received_at", { ascending: false }).limit(ROW_LIMIT);
  if (error) throw dbError("mail_messages", error);
  const inbox = ((data ?? []) as unknown as MailRow[]).reverse();

  const replied = await findReplied(ctx, inbox, cutoff);
  await clearReplied(ctx, replied);
  if (stopped(ctx)) return;

  // After clearing, so a push waiting for 7:30 for mail answered since is never sent.
  if (ctx.deps.push) {
    try {
      ctx.devices = await activePushDevices(admin, ctx.userId);
    } catch (err) {
      // Phones unknown this run: alerts go on the calendar, as before push.
      fail(ctx, "push devices read failed", ctx.userId, err);
    }
  }
  try {
    await pushDueStep(ctx);
  } catch (err) {
    fail(ctx, "push sends failed", ctx.userId, err);
  }

  let worthy: Worthy[] = [];
  for (const m of inbox) {
    if (replied.has(m.id)) continue;
    const u = normaliseUnderstanding(m.understanding);
    if (u && needsDraft({ folder: m.folder, from_address: m.from_address, applied_at: m.applied_at, draft_state: "none", understanding: u })) {
      worthy.push({ m, u, lead: null, draft: "normal" });
    }
  }
  // The lead wrote in themselves: the usual reply goes to them.
  const leadIsSender = (w: Worthy) => {
    const email = w.u.lead?.email?.trim().toLowerCase();
    return !!email && email === w.m.from_address?.trim().toLowerCase();
  };
  // Who Andrew trusts to forward a lead: read once, and only when there is a lead.
  if (worthy.some((w) => w.u.lead && !leadIsSender(w))) {
    let forwarders: Set<string> | null = null;
    try {
      forwarders = await readTrustedForwarders(admin, ctx.userId);
    } catch (err) {
      // Not known who is trusted: leave every lead email as it is until the next run.
      fail(ctx, "trusted forwarders read failed", ctx.userId, { status: (err as { code?: string } | null)?.code ?? "db" });
      worthy = worthy.filter((w) => !w.u.lead || leadIsSender(w));
    }
    for (const w of forwarders ? worthy : []) {
      const lead = w.u.lead;
      if (!lead || leadIsSender(w)) continue;
      const email = lead.email?.trim() || null;
      if (email && isLeadSource(w.m, forwarders!)) Object.assign(w, { lead, draft: "toLead" });
      // A reply would reach the service or colleague, not the lead.
      else Object.assign(w, { lead, draft: "none" });
    }
  }
  const alerts = await existingAlerts(ctx, ["reply", "unanswered"], worthy.map((w) => w.m.id));
  const due = (w: Worthy) => unansweredDue(w.m.received_at, now);
  await draftsStep(ctx, worthy.filter((w) => !due(w)), alerts);
  await unansweredStep(ctx, worthy.filter(due), alerts);
  try {
    await noticesStep(ctx, cutoff);
  } catch (err) {
    fail(ctx, "notices failed", ctx.userId, err);
  }
  try {
    await flagsAndReceipts(ctx, startedAt);
  } catch (err) {
    fail(ctx, "flags and receipts failed", ctx.userId, err);
  }
}

/**
 * Inbox ids with Andrew's later reply in the same conversation, to the reply's
 * time. A lead draft has its subject and recipients changed; it is assumed
 * (not documented by Graph) to keep the notice's conversationId, so its sent
 * reply is still found here.
 */
async function findReplied(ctx: Ctx, inbox: MailRow[], cutoff: string): Promise<Map<string, string>> {
  const convs = [...new Set(inbox.map((m) => m.conversation_id).filter((c): c is string => !!c))];
  const sentBy = new Map<string, number[]>();
  for (const part of chunks(convs, CONV_CHUNK)) {
    const { data, error } = await ctx.deps.admin
      .from("mail_messages").select("conversation_id, received_at")
      .eq("user_id", ctx.userId).eq("folder", "sent").in("conversation_id", part).gte("received_at", cutoff);
    if (error) throw dbError("mail_messages sent", error);
    for (const s of (data ?? []) as Array<{ conversation_id: string; received_at: string }>) {
      const list = sentBy.get(s.conversation_id) ?? [];
      list.push(Date.parse(s.received_at));
      sentBy.set(s.conversation_id, list);
    }
  }
  const replied = new Map<string, string>();
  for (const m of inbox) {
    const t = Date.parse(m.received_at);
    const later = (sentBy.get(m.conversation_id ?? "") ?? []).filter((s) => s > t);
    if (later.length) replied.set(m.id, new Date(Math.min(...later)).toISOString());
  }
  return replied;
}

/** Clear the replied emails' alerts, then stamp replied_at (left empty to retry when a clear failed). */
async function clearReplied(ctx: Ctx, replied: Map<string, string>): Promise<void> {
  if (!replied.size) return;
  const { admin, graph } = ctx.deps;
  const alerts = await existingAlerts(ctx, ["reply", "unanswered"], [...replied.keys()]);
  const notCleared = new Set<string>();
  for (const a of alerts.values()) {
    if (a.status !== "pending" && a.status !== "sent") continue;
    if (stopped(ctx)) return;
    try {
      if (a.status === "sent" && a.event_id) await graph.deleteAlert(ctx.token, a.event_id);
      const { data, error } = await admin
        .from("assistant_alerts").update({ status: "cleared" })
        .eq("id", a.id).eq("user_id", ctx.userId).eq("status", a.status).select("id");
      if (error) throw dbError("assistant_alerts clear", error);
      if (!data?.length) {
        notCleared.add(a.source_id);
        continue;
      }
      ctx.out.cleared++;
    } catch (err) {
      notCleared.add(a.source_id);
      fail(ctx, "alert clear failed", a.id, err);
    }
  }
  for (const [id, at] of replied) {
    if (notCleared.has(id)) continue;
    const { error } = await admin
      .from("mail_messages").update({ replied_at: at })
      .eq("id", id).eq("user_id", ctx.userId).is("replied_at", null);
    if (error) fail(ctx, "replied_at save failed", id, dbError("mail_messages replied", error));
  }
}

async function existingAlerts(ctx: Ctx, kinds: AssistantAlertKind[], ids: string[]): Promise<Map<string, AlertRow>> {
  const found = new Map<string, AlertRow>();
  for (const part of chunks(ids)) {
    const { data, error } = await ctx.deps.admin
      .from("assistant_alerts").select(ALERT_COLUMNS)
      .eq("user_id", ctx.userId).in("kind", kinds).in("source_id", part);
    if (error) throw dbError("assistant_alerts", error);
    for (const a of (data ?? []) as AlertRow[]) found.set(key(a.kind, a.source_id), a);
  }
  return found;
}

/** No alert row yet, or a pending one that may be tried again now. */
function alertWanted(ctx: Ctx, a: AlertRow | undefined): boolean {
  if (!a) return true;
  // Push alerts are sent, retried and turned back into calendar ones by pushDueStep.
  if (a.channel === "push") return false;
  if (a.status !== "pending" || a.attempts >= MAX_ALERT_ATTEMPTS) return false;
  return ctx.deps.now().getTime() - Date.parse(a.updated_at) >= RETRY_AFTER_MS;
}

const subjectOf = (m: MailRow) => m.subject?.trim() || "no subject";
const nameOf = (m: MailRow) => displayName(m.from_name, m.from_address);
const draftFields = (m: MailRow, u: MailUnderstanding): Content => ({
  title: "",
  what: "",
  draftText: u.draftReply ?? undefined,
  draftWebLink: m.draft_state === "created" ? m.draft_web_link ?? undefined : undefined,
  arUrl: AR_URL,
});

/** "Fri 11 Dec", Atlantic. */
function wroteOn(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TIME_ZONE, weekday: "short", day: "numeric", month: "short" })
    .formatToParts(new Date(iso));
  const get = (t: string) => (parts.find((p) => p.type === t)?.value ?? "").replace(/\./g, "");
  return `${get("weekday")} ${get("day")} ${get("month")}`;
}

/**
 * A draft state that may alert: made, failed, or (for a lead with no draft
 * possible) skipped. A lead email skipped as a second copy never alerts.
 */
const settled = (w: Worthy, state: MailRow["draft_state"] | "lost") =>
  state === "created" || state === "failed" || (state === "skipped" && w.draft === "none");

async function draftsStep(ctx: Ctx, rows: Worthy[], alerts: Map<string, AlertRow>): Promise<void> {
  let drafted = 0;
  for (const w of rows) {
    const { m, u, lead } = w;
    if (stopped(ctx)) return;
    if (m.draft_state === "none" || m.draft_state === "requesting") {
      if (drafted >= DRAFT_BATCH || !draftTime(ctx)) continue;
      drafted++;
      const state = await draftRow(ctx, w);
      if (!settled(w, state)) continue;
    } else if (!settled(w, m.draft_state)) {
      continue;
    }
    const existing = alerts.get(key("reply", m.id));
    if (!alertWanted(ctx, existing)) continue;
    const name = nameOf(m);
    await raiseAlert(ctx, "reply", m.id, existing, {
      ...draftFields(m, u),
      title: lead ? leadAlertTitle(lead.name) : m.draft_state === "created" ? replyAlertTitle(name) : replyNeededTitle(name),
      what: `Email from ${name}: ${subjectOf(m)}`,
    });
  }
}

async function unansweredStep(ctx: Ctx, rows: Worthy[], alerts: Map<string, AlertRow>): Promise<void> {
  let done = 0;
  for (const w of rows) {
    const { m, u, lead } = w;
    if (done >= UNANSWERED_BATCH || stopped(ctx)) return;
    // A second email for a lead already drafted: no draft, no alert.
    if (m.draft_state === "skipped" && w.draft !== "none") continue;
    const existing = alerts.get(key("unanswered", m.id));
    if (!alertWanted(ctx, existing)) continue;
    const needsDraftFirst = m.draft_state === "none" || m.draft_state === "requesting";
    if (needsDraftFirst && !draftTime(ctx)) continue;
    done++;
    // Wait for a settled draft: alert with the link once made, without it only when drafting failed.
    if (needsDraftFirst) {
      const state = await draftRow(ctx, w);
      if (!settled(w, state)) continue;
    }
    const name = nameOf(m);
    await raiseAlert(ctx, "unanswered", m.id, existing, {
      ...draftFields(m, u),
      title: lead ? leadAlertTitle(lead.name) : unansweredTitle(name),
      // A lead's notice came from a service or colleague: name the lead, never them as the writer.
      what: lead
        ? `${lead.name} reached out on ${wroteOn(m.received_at)}: ${lead.property?.trim() || subjectOf(m)}`
        : `${name} wrote on ${wroteOn(m.received_at)}: ${subjectOf(m)}`,
    });
  }
}

/**
 * Draft one row. A lead that no draft can reach is marked 'skipped'. A lead
 * with an email address from a lead source is drafted to the lead; before a
 * first try (state 'none') it is marked 'skipped' instead when the same lead
 * is already drafted from other mail. A claim ('requesting') was checked
 * before it was made, so it goes straight on.
 */
async function draftRow(ctx: Ctx, w: Worthy): Promise<MailRow["draft_state"] | "lost"> {
  const { m, u, lead } = w;
  if (w.draft === "none") return skipDraft(ctx, m);
  const to = lead?.email?.trim();
  if (w.draft !== "toLead" || !to) return makeDraft(ctx, m, u.draftReply ?? "");
  if (m.draft_state === "none") {
    let drafted: boolean;
    try {
      drafted = await leadAlreadyDrafted(ctx, m, to);
    } catch (err) {
      fail(ctx, "lead check failed", m.id, err);
      return "lost";
    }
    if (drafted) return skipDraft(ctx, m);
  }
  return makeDraft(ctx, m, u.draftReply ?? "", { to, subject: lead!.property?.trim() || LEAD_SUBJECT });
}

/**
 * True when other inbox mail of this user, received within 7 days of this
 * one, carries the same lead email (ignoring case) and has a draft made or
 * being made.
 */
async function leadAlreadyDrafted(ctx: Ctx, m: MailRow, email: string): Promise<boolean> {
  const t = Date.parse(m.received_at);
  const { data, error } = await ctx.deps.admin
    .from("mail_messages").select("id")
    .eq("user_id", ctx.userId).eq("folder", "inbox").in("draft_state", ["requesting", "created"])
    .ilike("understanding->lead->>email", likeLiteral(email))
    .neq("id", m.id)
    .gte("received_at", new Date(t - LEAD_DUPLICATE_MS).toISOString())
    .lt("received_at", new Date(t + LEAD_DUPLICATE_MS).toISOString())
    .limit(1);
  if (error) throw dbError("mail_messages lead check", error);
  return (data ?? []).length > 0;
}

/** Text matched as itself by ilike: the LIKE wildcards and the escape character escaped. */
export function likeLiteral(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Mark a row with no draft yet 'skipped' (only while its state is unchanged). Returns the state now stored, or 'lost'. */
async function skipDraft(ctx: Ctx, m: MailRow): Promise<MailRow["draft_state"] | "lost"> {
  const { data, error } = await ctx.deps.admin
    .from("mail_messages").update({ draft_state: "skipped" })
    .eq("id", m.id).eq("user_id", ctx.userId).eq("draft_state", m.draft_state)
    .select("id");
  if (error) {
    fail(ctx, "draft skip failed", m.id, dbError("mail_messages skip", error));
    return "lost";
  }
  if (!data?.length) return "lost";
  m.draft_state = "skipped";
  return "skipped";
}

/**
 * Claim the row, then draft. A claim left by a dead run ('requesting') looks
 * in Drafts first. A Graph refusal (4xx) puts the row back to 'none'; no
 * answer or a 5xx leaves it 'requesting' so the next run looks first. A 429
 * puts the row back as it was before the claim (state and attempts), so
 * throttling never uses up a try. After the third try it is 'failed'.
 * Returns the state now stored, or 'lost' when another run holds the row.
 * Never throws.
 */
async function makeDraft(
  ctx: Ctx,
  m: MailRow,
  text: string,
  address?: { to: string; subject: string },
): Promise<MailRow["draft_state"] | "lost"> {
  const { admin, graph } = ctx.deps;
  const before = { draft_state: m.draft_state, draft_attempts: m.draft_attempts };
  const stale = m.draft_state === "requesting";
  const attempts = m.draft_attempts + 1;
  try {
    const { data, error } = await admin
      .from("mail_messages").update({ draft_state: "requesting", draft_attempts: attempts })
      .eq("id", m.id).eq("user_id", ctx.userId).eq("draft_state", m.draft_state).eq("draft_attempts", m.draft_attempts)
      .select("id");
    if (error) throw dbError("mail_messages claim", error);
    if (!data?.length) return "lost";
  } catch (err) {
    fail(ctx, "draft claim failed", m.id, err);
    return "lost";
  }
  Object.assign(m, { draft_state: "requesting", draft_attempts: attempts });

  let draft: { id: string; webLink: string | null } | null = null;
  try {
    // A lead draft is adopted only when it is addressed to the lead alone.
    if (stale && m.conversation_id) {
      draft = address
        ? await graph.findDraftInConversation(ctx.token, m.conversation_id, { to: address.to })
        : await graph.findDraftInConversation(ctx.token, m.conversation_id);
    }
    if (!draft && attempts > MAX_DRAFT_ATTEMPTS) return await saveDraft(ctx, m, { draft_state: "failed" });
    if (!draft) {
      draft = address
        ? await graph.createReplyDraft(ctx.token, m.graph_id, text, address)
        : await graph.createReplyDraft(ctx.token, m.graph_id, text);
      ctx.out.drafts++;
    }
  } catch (err) {
    fail(ctx, "draft failed", m.id, err);
    if (throttled(err)) return saveDraft(ctx, m, before);
    const status = (err as { status?: unknown }).status;
    const refused = typeof status === "number" && status >= 400 && status < 500;
    if (attempts >= MAX_DRAFT_ATTEMPTS) return saveDraft(ctx, m, { draft_state: "failed" });
    return refused ? saveDraft(ctx, m, { draft_state: "none" }) : "requesting";
  }
  return saveDraft(ctx, m, { draft_state: "created", draft_graph_id: draft.id, draft_web_link: draft.webLink });
}

async function saveDraft(
  ctx: Ctx,
  m: MailRow,
  patch: Partial<Pick<MailRow, "draft_state" | "draft_graph_id" | "draft_web_link" | "draft_attempts">> & { draft_state: MailRow["draft_state"] },
): Promise<MailRow["draft_state"]> {
  Object.assign(m, patch);
  const { error } = await ctx.deps.admin
    .from("mail_messages").update(patch)
    .eq("id", m.id).eq("user_id", ctx.userId).eq("draft_state", "requesting");
  if (error) fail(ctx, "draft save failed", m.id, dbError("mail_messages draft", error));
  return patch.draft_state;
}

/**
 * Insert the alert row (or claim a pending one for a retry), then create the
 * event (the row id as Graph's transactionId) and store its id. A 409 means
 * an earlier attempt made it: sent, with no id. A 429 leaves the row pending
 * with its attempts put back (throttling is not a try). Any other Graph error
 * leaves the row pending; the third failure marks it failed. Skipped past the
 * daily cap.
 */
async function raiseAlert(ctx: Ctx, kind: AssistantAlertKind, sourceId: string, existing: AlertRow | undefined, content: Content): Promise<void> {
  if (ctx.sentToday >= DAILY_ALERT_CAP || stopped(ctx)) return;
  if (ctx.deps.push && ctx.devices.length) return raisePush(ctx, kind, sourceId, existing, content);
  const { admin, graph } = ctx.deps;
  const at = alertAt(ctx.deps.now());
  let row: AlertRow | undefined;
  try {
    const { data, error } = existing
      ? await admin
          .from("assistant_alerts").update({ attempts: existing.attempts + 1, alert_at: at.toISOString() })
          .eq("id", existing.id).eq("user_id", ctx.userId).eq("status", "pending").eq("attempts", existing.attempts)
          .select(ALERT_COLUMNS)
      : await admin
          .from("assistant_alerts")
          .upsert(
            { user_id: ctx.userId, kind, source_id: sourceId, alert_at: at.toISOString(), status: "pending", attempts: 1 },
            { onConflict: "user_id,kind,source_id", ignoreDuplicates: true },
          )
          .select(ALERT_COLUMNS);
    if (error) throw dbError("assistant_alerts write", error);
    row = (data as AlertRow[] | null)?.[0];
  } catch (err) {
    fail(ctx, "alert row failed", sourceId, err);
    return;
  }
  // Another run made or claimed it first: it is theirs.
  if (!row) return;

  // The row id as transactionId on every attempt: Graph won't make the event twice.
  let eventId: string;
  try {
    const event = await graph.createAlert(ctx.token, {
      ...content,
      title: noDashes(content.title),
      what: noDashes(content.what),
      at,
      transactionId: row.id,
    });
    eventId = event.id;
  } catch (err) {
    if ((err as { status?: unknown }).status === 409) {
      // An earlier attempt made the event: it is sent, its id unknown. No more tries.
      return storeSent(ctx, row.id, null);
    }
    fail(ctx, "alert create failed", row.id, err);
    if (throttled(err)) {
      const { error } = await admin
        .from("assistant_alerts").update({ attempts: row.attempts - 1 })
        .eq("id", row.id).eq("user_id", ctx.userId).eq("status", "pending").eq("attempts", row.attempts);
      if (error) fail(ctx, "alert attempts restore failed", row.id, dbError("assistant_alerts attempts", error));
      return;
    }
    if (row.attempts >= MAX_ALERT_ATTEMPTS) {
      const { error } = await admin
        .from("assistant_alerts").update({ status: "failed" }).eq("id", row.id).eq("user_id", ctx.userId).eq("status", "pending");
      if (error) fail(ctx, "alert fail-mark failed", row.id, dbError("assistant_alerts failed", error));
    }
    return;
  }
  return storeSent(ctx, row.id, eventId);
}

async function storeSent(ctx: Ctx, rowId: string, eventId: string | null): Promise<void> {
  const { admin, graph } = ctx.deps;
  ctx.sentToday++;
  const { data, error } = await admin
    .from("assistant_alerts").update({ status: "sent", event_id: eventId })
    .eq("id", rowId).eq("user_id", ctx.userId).eq("status", "pending").select("id");
  if (error) {
    fail(ctx, "alert save failed", rowId, dbError("assistant_alerts sent", error));
    return;
  }
  if (!data?.length) {
    // Cleared while the event was being made (Andrew replied): take it back.
    try {
      if (eventId) await graph.deleteAlert(ctx.token, eventId);
    } catch (err) {
      fail(ctx, "alert take-back failed", rowId, err);
    }
    return;
  }
  ctx.out.alerts++;
}

/**
 * One "notice" alert per inbox email from a notice-only service, received
 * since `cutoff` (the inbox sync's start, at most 14 days back), oldest
 * first. Mail skipped at intake (before notice senders were kept) never
 * alerts. No draft text or link: nothing is drafted for these.
 */
async function noticesStep(ctx: Ctx, cutoff: string): Promise<void> {
  if (stopped(ctx) || ctx.sentToday >= DAILY_ALERT_CAP) return;
  // Newest first, so a pile of old notices can't crowd new ones out of the limit.
  const { data, error } = await ctx.deps.admin
    .from("mail_messages").select("id, from_address, subject, received_at")
    .eq("user_id", ctx.userId).eq("folder", "inbox").in("from_address", [...NOTICE_ONLY_SENDERS.keys()])
    .neq("status", "skipped").gte("received_at", cutoff)
    .order("received_at", { ascending: false }).limit(ROW_LIMIT);
  if (error) throw dbError("mail_messages notices", error);
  const rows = ((data ?? []) as Array<{ id: string; from_address: string | null; subject: string | null }>).reverse();
  const existing = await existingAlerts(ctx, ["notice"], rows.map((r) => r.id));
  let done = 0;
  for (const r of rows) {
    if (done >= OTHER_BATCH || stopped(ctx) || ctx.sentToday >= DAILY_ALERT_CAP) return;
    const prior = existing.get(key("notice", r.id));
    if (!alertWanted(ctx, prior)) continue;
    done++;
    const label = noticeSenderLabel(r.from_address) ?? "Notice";
    await raiseAlert(ctx, "notice", r.id, prior, {
      title: noticeAlertTitle(label, r.subject),
      what: `A ${label} notice came in. Open Outlook to see it.`,
    });
  }
}

/** The ids of this user's mail received since the inbox sync began, from those given. */
async function newMailIds(ctx: Ctx, ids: string[], startedAt: string): Promise<Set<string>> {
  const found = new Set<string>();
  const receivedSince = new Date(startedAt).toISOString();
  for (const part of chunks([...new Set(ids)])) {
    const { data, error } = await ctx.deps.admin
      .from("mail_messages").select("id")
      .eq("user_id", ctx.userId).in("id", part).gte("received_at", receivedSince);
    if (error) throw dbError("mail_messages flag mail", error);
    for (const r of (data ?? []) as Array<{ id: string }>) found.add(r.id);
  }
  return found;
}

async function flagsAndReceipts(ctx: Ctx, startedAt: string): Promise<void> {
  const { admin } = ctx.deps;
  const since = ALERTS_START.toISOString();
  // Newest first, so a pile of backfill flags can't crowd new ones out of the limit.
  const { data: flagRows, error: flagError } = await admin
    .from("assistant_flags").select("id, title, created_at, mail_message_id")
    .eq("user_id", ctx.userId).eq("status", "open").in("kind", FLAG_KINDS).gte("created_at", since)
    .not("mail_message_id", "is", null)
    .order("created_at", { ascending: false }).limit(ROW_LIMIT);
  if (flagError) throw dbError("assistant_flags", flagError);
  // Only flags from mail received since the inbox sync began: never backfilled mail.
  const withMail = (flagRows ?? []) as Array<{ id: string; title: string; created_at: string; mail_message_id: string }>;
  const fresh = await newMailIds(ctx, withMail.map((f) => f.mail_message_id), startedAt);
  const flags = withMail.filter((f) => fresh.has(f.mail_message_id));
  const { data: receipts, error: receiptError } = await admin
    .from("mail_receipts").select("id, vendor, total, created_at")
    .eq("user_id", ctx.userId).eq("decision", "ask").gte("created_at", since)
    .order("created_at", { ascending: true }).limit(ROW_LIMIT);
  if (receiptError) throw dbError("mail_receipts", receiptError);

  const items: Array<{ kind: AssistantAlertKind; id: string; createdAt: string; content: Content }> = [
    ...((flags ?? []) as Array<{ id: string; title: string; created_at: string }>).map((f) => ({
      kind: "flag" as const, id: f.id, createdAt: f.created_at,
      content: { title: f.title, what: FLAG_WHAT, arUrl: AR_URL },
    })),
    ...((receipts ?? []) as Array<{ id: string; vendor: string; total: number; created_at: string }>).map((r) => ({
      kind: "receipt_question" as const, id: r.id, createdAt: r.created_at,
      content: { title: receiptQuestionTitle(r.vendor, Number(r.total)), what: RECEIPT_WHAT, arUrl: AR_URL },
    })),
  ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  const existing = new Map([
    ...(await existingAlerts(ctx, ["flag"], items.filter((i) => i.kind === "flag").map((i) => i.id))),
    ...(await existingAlerts(ctx, ["receipt_question"], items.filter((i) => i.kind === "receipt_question").map((i) => i.id))),
  ]);
  let done = 0;
  for (const item of items) {
    if (done >= OTHER_BATCH || stopped(ctx) || ctx.sentToday >= DAILY_ALERT_CAP) return;
    const prior = existing.get(key(item.kind, item.id));
    if (!alertWanted(ctx, prior)) continue;
    done++;
    await raiseAlert(ctx, item.kind, item.id, prior, item.content);
  }
}

// ── Push ────────────────────────────────────────────────────────────────────

const MINUTE_MS = 60 * 1000;
const PUSH_DUE_BATCH = 50;

/** Now in the day; at night, 7:30 the next morning (the calendar alerts' quiet hours). */
export function pushAt(now: Date): Date {
  const at = alertAt(now);
  return at.getTime() - now.getTime() <= 5 * MINUTE_MS + 1000 ? now : at;
}

/** What a tap opens: the Outlook draft, a text to the person, Outlook for a notice, else the Assistant page. */
function pushUrl(kind: AssistantAlertKind, content: Content): string | null {
  if (content.draftWebLink) return content.draftWebLink;
  if (content.textTo) {
    const link = smsLink(content.textTo.phone, content.draftText ?? "");
    if (link) return link;
  }
  if (kind === "notice") return "ms-outlook://";
  return content.arUrl ?? null;
}

/**
 * The push version of raiseAlert: one 'push' row with what to show and when,
 * sent now in the day, at 7:30 by pushDueStep at night. A pending calendar
 * row being tried again becomes a push row.
 */
async function raisePush(ctx: Ctx, kind: AssistantAlertKind, sourceId: string, existing: AlertRow | undefined, content: Content): Promise<void> {
  const { admin } = ctx.deps;
  const now = ctx.deps.now();
  const at = pushAt(now);
  const fields = {
    channel: "push" as const,
    alert_at: at.toISOString(),
    push_title: noDashes(content.title).slice(0, 200),
    push_body: noDashes(content.what).slice(0, 500),
    push_url: pushUrl(kind, content),
  };
  let row: AlertRow | undefined;
  try {
    const { data, error } = existing
      ? await admin
          .from("assistant_alerts").update({ ...fields, attempts: 0 })
          .eq("id", existing.id).eq("user_id", ctx.userId).eq("status", "pending").eq("attempts", existing.attempts)
          .select(ALERT_COLUMNS)
      : await admin
          .from("assistant_alerts")
          .upsert(
            { user_id: ctx.userId, kind, source_id: sourceId, status: "pending", attempts: 0, ...fields },
            { onConflict: "user_id,kind,source_id", ignoreDuplicates: true },
          )
          .select(ALERT_COLUMNS);
    if (error) throw dbError("assistant_alerts push write", error);
    row = (data as AlertRow[] | null)?.[0];
  } catch (err) {
    fail(ctx, "push row failed", sourceId, err);
    return;
  }
  if (!row) return;
  ctx.sentToday++;
  if (at.getTime() <= now.getTime()) await sendPushRow(ctx, row);
}

/**
 * Due push rows: sent, tried again two minutes after a failed try, or turned
 * into calendar alerts when push is off, the user has no phone left, or three
 * tries failed. Runs before the steps, so a row turned back is raised on the
 * calendar by them (after the usual two-minute wait). Runs after replied
 * mail is cleared.
 */
async function pushDueStep(ctx: Ctx): Promise<void> {
  const { admin } = ctx.deps;
  const now = ctx.deps.now();
  const { data, error } = await admin
    .from("assistant_alerts").select(ALERT_COLUMNS)
    .eq("user_id", ctx.userId).eq("channel", "push").eq("status", "pending").lte("alert_at", now.toISOString())
    .order("alert_at", { ascending: true }).limit(PUSH_DUE_BATCH);
  if (error) throw dbError("assistant_alerts push due", error);
  for (const row of (data ?? []) as AlertRow[]) {
    if (stopped(ctx)) return;
    if (!ctx.deps.push || !ctx.devices.length) {
      await toCalendar(ctx, row);
      continue;
    }
    if (row.attempts > 0 && now.getTime() - Date.parse(row.updated_at) < RETRY_AFTER_MS) continue;
    await sendPushRow(ctx, row);
  }
}

async function sendPushRow(ctx: Ctx, row: AlertRow): Promise<void> {
  const { admin, push } = ctx.deps;
  if (!push) return;
  // Claim the try, so two runs never send the same row.
  const { data, error } = await admin
    .from("assistant_alerts").update({ attempts: row.attempts + 1 })
    .eq("id", row.id).eq("user_id", ctx.userId).eq("status", "pending").eq("channel", "push").eq("attempts", row.attempts)
    .select("id");
  if (error) return fail(ctx, "push claim failed", row.id, dbError("assistant_alerts push claim", error));
  if (!data?.length) return;

  let outcome: Awaited<ReturnType<typeof sendPushToDevices>>;
  try {
    // A confirmed showing rides along, so the phone knows it before the drive.
    const showing = row.kind === "notice" ? await showingForMail(admin, ctx.userId, row.source_id) : null;
    outcome = await sendPushToDevices(
      { admin, key: push.key, post: push.post, now: ctx.deps.now },
      ctx.devices,
      {
        title: row.push_title ?? "Agent Runway", body: row.push_body ?? "", url: row.push_url ?? undefined, collapseId: row.id,
        ...(showing ? { showing } : {}),
      },
    );
  } catch (err) {
    outcome = "retry";
    fail(ctx, "push send failed", row.id, err);
  }
  if (outcome === "sent") {
    const { data: done, error: doneError } = await admin
      .from("assistant_alerts").update({ status: "sent" })
      .eq("id", row.id).eq("user_id", ctx.userId).eq("status", "pending").select("id");
    if (doneError) return fail(ctx, "push save failed", row.id, dbError("assistant_alerts push sent", doneError));
    if (done?.length) ctx.out.alerts++;
    return;
  }
  ctx.out.errors++;
  if (outcome === "noDevices" || row.attempts + 1 >= MAX_ALERT_ATTEMPTS) await toCalendar(ctx, row);
}

/** Push can't take it: a pending calendar alert, raised by the steps like any other. */
async function toCalendar(ctx: Ctx, row: AlertRow): Promise<void> {
  const { error } = await ctx.deps.admin
    .from("assistant_alerts").update({ channel: "calendar", attempts: 0 })
    .eq("id", row.id).eq("user_id", ctx.userId).eq("status", "pending").eq("channel", "push");
  if (error) fail(ctx, "push to calendar failed", row.id, dbError("assistant_alerts to calendar", error));
}
