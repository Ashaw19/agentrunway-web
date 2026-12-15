/**
 * The morning list ("What I did since yesterday"): questions waiting on
 * Andrew, then what the email assistant changed, one entry per email, with
 * the parts that can still be undone. Read from the assistant's own ledger
 * rows (tool_name 'emailAssistant'), unanswered receipts, open flags and the
 * emails themselves. Never reads or returns an email's body.
 *
 * The changes cover 24 hours or since Andrew last pressed Done
 * (user_settings.assistant_list_done_at), whichever starts earlier, and
 * never more than 7 days back. Each line says what was done (morning-list-
 * lines.ts, from the ledger's own writes). Questions (receipts, people the
 * assistant saved who could change a closing date, flags)
 * stay until answered or dismissed, whenever they were raised. Every query
 * is scoped to the user: the caller passes the admin client.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { actionUndoBlocker, groupWritesIntoActions, type AIAction } from "@agent-runway/core/lib/ai-activity";
import type { MorningEmailEntry, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
import type { AiRunWrite, DraftState } from "@agent-runway/core/types/database";
import { assistantToolCallId, type AssistantWritePart } from "./assistant-writes";
import { displayName, receiptQuestionTitle } from "./reply-rules";
import { emailLineItems, shortDay } from "./morning-list-lines";
import { isOpenReceipt } from "./receipt-claim";
import { TRUSTED_WORK_ROLES, workContactRoleLabel } from "@agent-runway/core/lib/work-contacts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The list never reaches back further than this, however long ago Done was pressed. */
const MAX_WINDOW_MS = 7 * DAY_MS;
/** The API returns at most 1,000 rows per request (max_rows). */
const WRITE_LIMIT = 1000;
const PAGE_SIZE = 1000;
/** tool_call_ids per ledger read: hashed ids are 48+ characters, so keep the URL short. */
const TOOL_CALL_CHUNK = 25;
const QUESTION_LIMIT = 50;
/** Open flags read before keeping those from new mail. */
const FLAG_READ_LIMIT = 1000;
const IN_CHUNK = 100;

const PARTS: ReadonlySet<string> = new Set<AssistantWritePart>([
  "documents", "people", "flags", "reading", "client", "timeline", "memory", "deal", "receipt", "expense",
]);

/** Undo order: a created client goes last, after everything hung on it. */
const UNDO_ORDER: readonly AssistantWritePart[] = ["expense", "memory", "timeline", "deal", "people", "client"];

/** Parts that touch a client, so the email is about that client. */
const CLIENT_PARTS: ReadonlySet<string> = new Set(["client", "timeline", "memory"]);
/** Tables whose rows carry the client they belong to. */
const CLIENT_LINKED_TABLES: ReadonlySet<string> = new Set(["contact_activities", "client_notes", "contact_tasks"]);
/** A write to these makes an email tax related. */
const TAX_TABLES: ReadonlySet<string> = new Set(["transactions", "receipt_expenses"]);

const FLAG_KINDS = ["unsure_match", "discrepancy", "condition_email", "signing_link"] as const;

const HASHED = /^m:[0-9a-f]{40}:[a-z]+$/;

/** The email assistant part a tool_call_id was recorded under, or null. */
export function assistantPartOf(toolCallId: string): AssistantWritePart | null {
  const i = toolCallId.lastIndexOf(":");
  if (i <= 0) return null;
  const part = toolCallId.slice(i + 1);
  return PARTS.has(part) ? (part as AssistantWritePart) : null;
}

/**
 * The Graph message id an assistant tool_call_id belongs to. A plain id
 * (`<graphId>:<part>`) gives it directly; a hashed one (`m:<sha40>:<part>`,
 * for long ids) is matched against `graphIds` with assistantToolCallId.
 * Null when it is not an assistant id or no candidate matches.
 */
export function graphIdForToolCall(toolCallId: string, graphIds: Iterable<string>): string | null {
  const part = assistantPartOf(toolCallId);
  if (!part) return null;
  if (HASHED.test(toolCallId)) {
    for (const g of graphIds) if (assistantToolCallId(g, part) === toolCallId) return g;
    return null;
  }
  return toolCallId.slice(0, toolCallId.length - part.length - 1);
}

type MailRow = {
  id: string;
  graph_id: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  received_at: string;
  draft_state: DraftState;
  understanding: unknown;
};
const MAIL_COLUMNS = "id, graph_id, subject, from_name, from_address, received_at, draft_state, understanding";

type Result = { data: unknown; error: { message?: string } | null };

function rowsOf<T>(res: Result, what: string): T[] {
  if (res.error) throw new Error(`morning list: reading ${what} failed`);
  return (res.data ?? []) as T[];
}

function chunks<T>(list: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** When the inbox sync began: only mail received since is "new mail". Null when it never started. */
async function inboxSyncStart(admin: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await admin
    .from("mail_sync_state")
    .select("started_at")
    .eq("user_id", userId)
    .eq("folder", "inbox")
    .maybeSingle();
  if (error) throw new Error("morning list: reading the mail sync state failed");
  return (data as { started_at?: string | null } | null)?.started_at ?? null;
}

/** "Fri 11 Dec" for a date-only receipt date, Atlantic; null when there is none. */
function receiptDay(date: string | null): string | null {
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? shortDay(date) : null;
}

async function listSince(admin: SupabaseClient, userId: string, now: Date): Promise<string> {
  const dayAgo = now.getTime() - DAY_MS;
  let doneAt: number | null = null;
  try {
    const { data, error } = await admin
      .from("user_settings")
      .select("assistant_list_done_at")
      .eq("user_id", userId)
      .maybeSingle();
    const raw = !error ? (data as { assistant_list_done_at?: string | null } | null)?.assistant_list_done_at : null;
    const t = raw ? Date.parse(raw) : NaN;
    doneAt = Number.isFinite(t) ? t : null;
  } catch {
    doneAt = null;
  }
  const start = doneAt !== null && doneAt < dayAgo ? doneAt : dayAgo;
  return new Date(Math.max(start, now.getTime() - MAX_WINDOW_MS)).toISOString();
}

async function receiptQuestions(admin: SupabaseClient, userId: string, now: Date): Promise<MorningQuestion[]> {
  // Held receipts stay until answered, however old: the list is the only place to answer them.
  // One being answered right now (a fresh claim) is left out; a claim left behind shows again.
  type ReceiptRow = {
    id: string;
    vendor: string;
    total: number | string;
    receipt_date: string | null;
    category_key: string | null;
    decision: string;
    decided_by: string;
    updated_at?: string | null;
  };
  const rows = rowsOf<ReceiptRow>(
    await admin
      .from("mail_receipts")
      .select("id, vendor, total, receipt_date, category_key, decision, decided_by, updated_at, created_at")
      .eq("user_id", userId)
      .eq("decision", "ask")
      .order("created_at", { ascending: false })
      .limit(QUESTION_LIMIT),
    "receipts",
  );
  return rows.filter((r) => isOpenReceipt(r, now)).map((r) => ({
    kind: "receipt" as const,
    id: r.id,
    title: receiptQuestionTitle(r.vendor, Number(r.total)),
    detail: receiptDay(r.receipt_date),
    categoryKey: r.category_key ?? null,
    vendor: r.vendor,
  }));
}

/**
 * People the email assistant saved with a closing-date role and an email
 * address, not yet answered: "Let Lee Lawyer (Lawyer) update closing dates?".
 * Until Andrew says Yes, a closing date they email about stays a note for him.
 * Oldest first, however old, until answered.
 */
async function contactQuestions(admin: SupabaseClient, userId: string): Promise<MorningQuestion[]> {
  const rows = rowsOf<{ id: string; name: string | null; role: string; email: string | null; company: string | null }>(
    await admin
      .from("work_contacts")
      .select("id, name, role, email, company, created_at")
      .eq("user_id", userId)
      .is("confirmed_at", null)
      .is("trust_declined_at", null)
      .not("email", "is", null)
      .in("role", [...TRUSTED_WORK_ROLES])
      .order("created_at", { ascending: true })
      .limit(QUESTION_LIMIT),
    "work contacts",
  );
  return rows
    .filter((c) => !!c.email?.trim())
    .map((c) => {
      const name = c.name?.trim() || c.email!.trim();
      const company = c.company?.trim();
      return {
        kind: "contact" as const,
        id: c.id,
        title: `Let ${name} (${workContactRoleLabel(c.role)}) update closing dates?`,
        detail: `${c.email!.trim()}${company ? `, ${company}` : ""}. Saved from an email.`,
        categoryKey: null,
        vendor: null,
      };
    });
}

/**
 * Open flags of the four kinds, however old, until dismissed: but only flags
 * raised from new mail (received since the inbox sync began), the rule the
 * phone alerts use, so the deal backfill's flags never crowd the list.
 */
async function flagQuestions(admin: SupabaseClient, userId: string, startedAt: string | null): Promise<MorningQuestion[]> {
  if (!startedAt) return [];
  // A flag from new mail is raised after that mail arrived, so after the sync began.
  const rows = rowsOf<{ id: string; kind: (typeof FLAG_KINDS)[number]; title: string; details: Record<string, unknown> | null; mail_message_id: string }>(
    await admin
      .from("assistant_flags")
      .select("id, kind, title, details, mail_message_id, created_at")
      .eq("user_id", userId)
      .eq("status", "open")
      .in("kind", [...FLAG_KINDS])
      .not("mail_message_id", "is", null)
      .gte("created_at", startedAt)
      .order("created_at", { ascending: false })
      .limit(FLAG_READ_LIMIT),
    "flags",
  );
  const fresh = new Set<string>();
  for (const chunk of chunks([...new Set(rows.map((f) => f.mail_message_id))])) {
    const found = rowsOf<{ id: string }>(
      await admin.from("mail_messages").select("id").eq("user_id", userId).in("id", chunk).gte("received_at", startedAt),
      "email",
    );
    for (const m of found) fresh.add(m.id);
  }
  return rows
    .filter((f) => fresh.has(f.mail_message_id))
    .slice(0, QUESTION_LIMIT)
    .map((f) => ({
      kind: f.kind,
      id: f.id,
      title: f.title,
      detail: typeof f.details?.quote === "string" ? f.details.quote : null,
      categoryKey: null,
      vendor: null,
    }));
}

/**
 * Every write of each assistant action that wrote in the window (an action
 * can straddle the start). `truncated` when the window held more writes than
 * one read returns, so older actions may be missing.
 */
async function windowActions(
  admin: SupabaseClient,
  userId: string,
  since: string,
): Promise<{ actions: AIAction[]; truncated: boolean }> {
  const recent = rowsOf<AiRunWrite>(
    await admin
      .from("ai_run_writes")
      .select("*")
      .eq("user_id", userId)
      .eq("tool_name", "emailAssistant")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(WRITE_LIMIT),
    "the AI ledger",
  );
  const ids = [...new Set(recent.map((w) => w.tool_call_id))].filter((id) => {
    const part = assistantPartOf(id);
    return part !== null && part !== "reading";
  });
  const all = new Map<string, AiRunWrite>();
  for (const chunk of chunks(ids, TOOL_CALL_CHUNK)) {
    // Paged, so no action's writes are cut off at the API's row cap.
    for (let from = 0; ; from += PAGE_SIZE) {
      const rows = rowsOf<AiRunWrite>(
        await admin
          .from("ai_run_writes")
          .select("*")
          .eq("user_id", userId)
          .eq("tool_name", "emailAssistant")
          .in("tool_call_id", chunk)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1),
        "the AI ledger",
      );
      for (const w of rows) all.set(w.id, w);
      if (rows.length < PAGE_SIZE) break;
    }
  }
  const actions = groupWritesIntoActions([...all.values()]).filter(
    (a) => !a.undone && a.writes.some((w) => w.outcome === "ok"),
  );
  return { actions, truncated: recent.length >= WRITE_LIMIT };
}

type MailRef = { id: string; graph_id: string };

/**
 * The emails the actions belong to, by Graph id, and each action's Graph id.
 * A plain tool_call_id names its email. A hashed one (long Graph ids) is
 * matched through one map of every candidate's hashed ids, built once: the
 * candidates are the mail the assistant acted on in the window (newest first,
 * ids only, at most one read's worth; `truncated` when that read was full),
 * the mail it began acting on in the window but never finished (applied_at
 * null after an attempt: its writes so far still show, read the same way),
 * and the emails of receipts whose answer was recorded since. Only the
 * matched emails are then read in full.
 */
async function emailsFor(
  admin: SupabaseClient,
  userId: string,
  since: string,
  actions: readonly AIAction[],
): Promise<{ mails: Map<string, MailRow>; graphOf: Map<string, string>; truncated: boolean }> {
  const graphOf = new Map<string, string>();
  for (const a of actions) {
    if (HASHED.test(a.toolCallId)) continue;
    const g = graphIdForToolCall(a.toolCallId, []);
    if (g) graphOf.set(a.toolCallId, g);
  }

  let truncated = false;
  const hashed = actions.filter((a) => HASHED.test(a.toolCallId));
  if (hashed.length > 0) {
    const candidates = new Set<string>();
    // The mail the assistant acted on in the window, newest first.
    const applied = rowsOf<MailRef>(
      await admin
        .from("mail_messages")
        .select("id, graph_id")
        .eq("user_id", userId)
        .gte("applied_at", since)
        .order("applied_at", { ascending: false })
        .limit(WRITE_LIMIT),
      "email",
    );
    if (applied.length >= WRITE_LIMIT) truncated = true;
    for (const m of applied) candidates.add(m.graph_id);
    // Mail whose apply failed part way: some writes landed, applied_at never set.
    const halfApplied = rowsOf<MailRef>(
      await admin
        .from("mail_messages")
        .select("id, graph_id")
        .eq("user_id", userId)
        .is("applied_at", null)
        .gt("apply_attempts", 0)
        .gte("received_at", since)
        .order("received_at", { ascending: false })
        .limit(WRITE_LIMIT),
      "email",
    );
    if (halfApplied.length >= WRITE_LIMIT) truncated = true;
    for (const m of halfApplied) candidates.add(m.graph_id);

    // An older email's receipt answered since: found through its receipt.
    const expenseIds = hashed.filter((a) => assistantPartOf(a.toolCallId) === "expense").flatMap((a) => a.writes.map((w) => w.row_id));
    const receiptIds = hashed.filter((a) => assistantPartOf(a.toolCallId) === "receipt").flatMap((a) => a.writes.map((w) => w.row_id));
    const messageIds = new Set<string>();
    for (const [column, values] of [["expense_id", expenseIds], ["id", receiptIds]] as const) {
      for (const chunk of chunks(values.filter((v): v is string => !!v))) {
        const rows = rowsOf<{ mail_message_id: string }>(
          await admin.from("mail_receipts").select("mail_message_id").eq("user_id", userId).in(column, chunk),
          "receipts",
        );
        for (const r of rows) messageIds.add(r.mail_message_id);
      }
    }
    for (const chunk of chunks([...messageIds])) {
      const rows = rowsOf<MailRef>(await admin.from("mail_messages").select("id, graph_id").eq("user_id", userId).in("id", chunk), "email");
      for (const m of rows) candidates.add(m.graph_id);
    }

    // One map from hashed id to Graph id, for the parts the actions use.
    const parts = new Set(hashed.map((a) => assistantPartOf(a.toolCallId)).filter((p): p is AssistantWritePart => p !== null));
    const byHash = new Map<string, string>();
    for (const g of candidates) for (const part of parts) byHash.set(assistantToolCallId(g, part), g);
    for (const a of hashed) {
      const g = byHash.get(a.toolCallId);
      if (g) graphOf.set(a.toolCallId, g);
    }
  }

  const mails = new Map<string, MailRow>();
  for (const chunk of chunks([...new Set(graphOf.values())])) {
    const rows = rowsOf<MailRow>(await admin.from("mail_messages").select(MAIL_COLUMNS).eq("user_id", userId).in("graph_id", chunk), "email");
    for (const m of rows) mails.set(m.graph_id, m);
  }
  return { mails, graphOf, truncated };
}

/** Names of the work contacts the actions link by id only. */
async function contactNamesFor(admin: SupabaseClient, userId: string, actions: readonly AIAction[]): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const a of actions) {
    if (assistantPartOf(a.toolCallId) !== "people") continue;
    const own = new Set(a.writes.filter((w) => w.table_name === "work_contacts").map((w) => w.row_id));
    for (const w of pendingOk(a)) {
      const id = w.table_name === "deal_parties" ? w.after_image?.work_contact_id : null;
      if (typeof id === "string" && id && !own.has(id)) ids.add(id);
    }
  }
  const names = new Map<string, string>();
  for (const chunk of chunks([...ids])) {
    const rows = rowsOf<{ id: string; name: string | null }>(
      await admin.from("work_contacts").select("id, name").eq("user_id", userId).in("id", chunk),
      "work contacts",
    );
    for (const c of rows) if (c.name?.trim()) names.set(c.id, c.name.trim());
  }
  return names;
}

function pendingOk(action: AIAction): AiRunWrite[] {
  return action.writes.filter((w) => w.outcome === "ok" && w.undone_at === null);
}

/** The client an email's changes touched, or null. */
function clientIdOf(actions: readonly AIAction[], mail: MailRow): string | null {
  for (const a of actions) {
    for (const w of pendingOk(a)) {
      if (w.table_name === "clients" && w.row_id) return w.row_id;
      if (CLIENT_LINKED_TABLES.has(w.table_name)) {
        const id = (w.after_image ?? w.before_image)?.client_id;
        if (typeof id === "string" && id) return id;
      }
    }
  }
  if (!actions.some((a) => CLIENT_PARTS.has(assistantPartOf(a.toolCallId) ?? ""))) return null;
  const u = mail.understanding as { contact?: { matchedClientId?: unknown } } | null;
  const matched = u?.contact?.matchedClientId;
  return typeof matched === "string" && matched ? matched : null;
}

export async function buildMorningList(admin: SupabaseClient, userId: string, now: Date): Promise<MorningList> {
  const [since, startedAt] = await Promise.all([listSince(admin, userId, now), inboxSyncStart(admin, userId)]);
  const [receipts, contacts, flags, { actions, truncated }] = await Promise.all([
    receiptQuestions(admin, userId, now),
    contactQuestions(admin, userId),
    flagQuestions(admin, userId, startedAt),
    windowActions(admin, userId, since),
  ]);
  const { mails, graphOf, truncated: tooManyEmails } = await emailsFor(admin, userId, since, actions);

  const groups = new Map<string, { mail: MailRow; actions: AIAction[] }>();
  for (const a of actions) {
    const graphId = graphOf.get(a.toolCallId);
    const mail = graphId ? mails.get(graphId) : undefined;
    if (!graphId || !mail) continue;
    // New mail only, the flags' rule: the deal backfill's writes on older mail never show.
    if (!startedAt || Date.parse(mail.received_at) < Date.parse(startedAt)) continue;
    const g = groups.get(graphId) ?? { mail, actions: [] };
    g.actions.push(a);
    groups.set(graphId, g);
  }

  const clientIds = new Map<string, string | null>();
  for (const [graphId, g] of groups) clientIds.set(graphId, clientIdOf(g.actions, g.mail));
  const names = new Map<string, string>();
  const wanted = [...new Set([...clientIds.values()].filter((v): v is string => !!v))];
  for (const chunk of chunks(wanted)) {
    const rows = rowsOf<{ id: string; name: string | null }>(
      await admin.from("clients").select("id, name").eq("user_id", userId).in("id", chunk),
      "clients",
    );
    for (const c of rows) if (c.name?.trim()) names.set(c.id, c.name.trim());
  }

  const contactNames = await contactNamesFor(admin, userId, [...groups.values()].flatMap((g) => g.actions));

  const emails: MorningEmailEntry[] = [];
  for (const [graphId, { mail, actions: list }] of groups) {
    const ordered = [...list].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    const byPart = new Map(ordered.map((a) => [assistantPartOf(a.toolCallId), a]));
    const clientId = clientIds.get(graphId);
    emails.push({
      graphId,
      who: (clientId && names.get(clientId)) || displayName(mail.from_name, mail.from_address),
      subject: mail.subject?.trim() || "no subject",
      receivedAt: mail.received_at,
      lines: emailLineItems(ordered, contactNames, clientId ?? null),
      replyDrafted: mail.draft_state === "created",
      taxRelated: ordered.some((a) => pendingOk(a).some((w) => TAX_TABLES.has(w.table_name))),
      undoParts: UNDO_ORDER.flatMap((part) => {
        const a = byPart.get(part);
        return a && actionUndoBlocker(a, now) === null ? [a.toolCallId] : [];
      }),
    });
  }
  emails.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || (a.graphId < b.graphId ? -1 : 1));

  return { since, questions: [...receipts, ...contacts, ...flags], emails, ...(truncated || tooManyEmails ? { truncated: true } : {}) };
}
