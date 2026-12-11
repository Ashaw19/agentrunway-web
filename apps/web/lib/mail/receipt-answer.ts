/**
 * Andrew's answer to a receipt question (a mail_receipts row the assistant
 * left at decision 'ask'): "Business" or "Personal", with "Always for this
 * vendor" ticked by default.
 *
 * Business needs a category: the one Andrew picked (from
 * RECEIPT_CATEGORY_GROUPS), else the receipt's stored category_key. It makes
 * the expense exactly as the automatic path does (createReceiptExpense in
 * apply-receipt.ts). A true duplicate (an expense already in AR on the same
 * day with the same total) settles the question with no second expense. Any
 * softer sign (a recurring entry, the same vendor and total within 35 days)
 * gives the claim back and returns needsConfirm with a plain reason, so the
 * screen can ask "Add it anyway?"; the same answer sent again with confirm
 * true overrides the softer signs (never the true duplicate). A receipt with
 * no readable total settles as business with no expense, for Andrew to add by
 * hand. The result's expenseMade says whether an expense is there for it, and
 * noExpenseReason why not (duplicate, undone, no_total).
 *
 * Claim first: one conditional update (still 'ask', decided_by as read) sets
 * decided_by 'andrew', so of two answers racing only one goes on; the other
 * gets ALREADY_ANSWERED. A Personal claim is the whole answer. For Business
 * the winner then makes the expense and sets the decision (expense_id is
 * linked by createReceiptExpense). If anything after the claim throws, the
 * claim is given back (decided_by as it was) and the error rethrown, so the
 * question can be answered again; the expense id is deterministic, so a
 * second try never makes a second expense.
 *
 * "Already counted" (the bill is in AR already: a recurring expense, a
 * statement line, an expense typed by hand) settles the receipt as business
 * with no expense and files it in filed_receipts with its file, linked to the
 * recurring expense when one certainly matches. A business answer that ends
 * with no expense (a true duplicate, or no total) files the receipt too, so
 * every business receipt from email has its file in Agent Runway.
 *
 * A claim older than 2 minutes counts as open (receipt-claim.ts): an answer
 * that died part way never leaves a question stuck.
 *
 * With "always", once the answer lands, vendor_rules is upserted on
 * (user_id, vendor_key) (a failure is logged by id and leaves the answer
 * saved) and every other unanswered 'ask' receipt of the same vendor_key (at
 * most 25) is settled the same way, claim first, each with its own
 * category (a business one without a category or a total stays a question).
 * Those get the full checks, as new mail under a vendor rule does: any sign
 * that the bill may already be in AR gives the claim back and leaves it a
 * question. A failure on one of them is logged by id, leaves it a question,
 * and never fails the answer.
 *
 * Each settled receipt's 'receipt_question' phone alert is removed (clearAlerts,
 * in a finally, for whatever was settled): a sent one
 * is deleted from Outlook (404 is fine) then marked cleared; a pending one is
 * cleared without Outlook. A missing token or an Outlook failure leaves that
 * alert as it is, logged by id, and never fails the answer.
 *
 * Server only: mail_receipts, vendor_rules and assistant_alerts are written
 * with the admin client, always scoped by the signed-in user's id. Logs carry
 * ids and status codes only, never vendor names, quotes or amounts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isReceiptCategoryKey } from "@agent-runway/core/lib/expense-items";
import type { MailMessage } from "@agent-runway/core/types/database";
import type { deleteAlert } from "@/lib/microsoft/alert-calendar";
import { getAttachmentBytes } from "@/lib/microsoft/mail-client";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import { certainRecurringMatch, createReceiptExpense, fileCountedReceipt, type CountedIn } from "./apply-receipt";
import { clearAlerts } from "./clear-alerts";
import { isOpenReceipt } from "./receipt-claim";

export const RECEIPT_NOT_FOUND = "That receipt question wasn't found.";
export const ALREADY_ANSWERED = "That question was already answered.";
export const PICK_CATEGORY = "Pick a category for this expense.";

const LOG = "[receipt-answer]";
/** Other unanswered questions of one vendor settled by one "always" answer. */
const OTHERS_LIMIT = 25;
const RECEIPT_COLUMNS =
  "id, user_id, mail_message_id, vendor, vendor_key, total, hst, receipt_date, category_key, decision, decided_by, expense_id, updated_at";

export interface AnswerReceiptDeps {
  admin: SupabaseClient;
  userId: string;
  tokenForUser: (userId: string) => Promise<string | null>;
  deleteAlert: typeof deleteAlert;
  /** Outlook attachment download; the real Graph call when left out. */
  graph?: { getAttachmentBytes: typeof getAttachmentBytes };
  /** The clock, for a claim's age; the real one when left out. */
  now?: () => Date;
}

export interface AnswerReceiptInput {
  receiptId: string;
  decision: "business" | "personal" | "already_counted";
  always: boolean;
  categoryKey?: string;
  /** Andrew saw the reason it may already be in AR and said add it anyway. */
  confirm?: boolean;
}

/** Why a business answer made no expense: a true duplicate, one Andrew undid, no total to make it from, or he said it was already counted. */
export type NoExpenseReason = "duplicate" | "undone" | "no_total" | "already_counted";

export type AnswerReceiptResult =
  | { ok: true; settled: number; expenseMade: boolean; noExpenseReason: NoExpenseReason | null }
  | { ok: false; error: string }
  | { ok: false; needsConfirm: true; reason: string };

type Row = Record<string, unknown>;
type Settle =
  | { settled: true; expenseMade: boolean; noExpenseReason: NoExpenseReason | null }
  | { settled: false; reason?: string };

interface Ctx {
  deps: AnswerReceiptDeps;
  now: Date;
  /** The Outlook token, asked for once and only when needed; null when there is none. */
  token: () => Promise<string | null>;
}

/** A database error carrying only its code (messages can quote row values). */
function dbError(step: string, error: { code?: string } | null): Error {
  return new Error(`${LOG} ${step} failed: ${error?.code || "refused"}`);
}

function statusOf(err: unknown): string {
  const s = (err as { status?: unknown } | null)?.status;
  if (typeof s === "number" || typeof s === "string") return String(s);
  // Our own errors carry only a step and a code.
  return err instanceof Error && /^\[(receipt-answer|apply-receipt)\]/.test(err.message) ? err.message : err instanceof Error ? err.name : "unknown";
}


function lazyToken(deps: AnswerReceiptDeps): () => Promise<string | null> {
  let pending: Promise<string | null> | null = null;
  return () =>
    (pending ??= deps.tokenForUser(deps.userId).catch((err) => {
      console.warn(LOG, "no Outlook token for", deps.userId, statusOf(err));
      return null;
    }));
}

/**
 * Claims an open receipt for Andrew: one conditional update that only one
 * request can win. A Personal claim is the whole answer. False when another
 * answer (or a change by the assistant) got there first.
 */
async function claim(ctx: Ctx, row: Row, decision: "business" | "personal"): Promise<boolean> {
  const { admin, userId } = ctx.deps;
  const patch: Row = { decided_by: "andrew" };
  if (decision === "personal") patch.decision = "personal";
  let q = admin
    .from("mail_receipts")
    .update(patch)
    .eq("id", String(row.id))
    .eq("user_id", userId)
    .eq("decision", "ask")
    .eq("decided_by", String(row.decided_by));
  // Taking over a stale claim: only while it is the claim that was read (the trigger moves updated_at).
  if (row.decided_by === "andrew") q = q.eq("updated_at", String(row.updated_at));
  const { data, error } = await q.select("id");
  if (error) throw dbError("mail_receipts claim", error);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Gives a claim back: a question again, decided_by as it was (the assistant's,
 * when it was a stale claim taken over). A Personal claim set the decision
 * too; a finished Business answer is never undone here. Logs and swallows its
 * own failure.
 */
async function release(ctx: Ctx, row: Row): Promise<void> {
  const { admin, userId } = ctx.deps;
  try {
    const { error } = await admin
      .from("mail_receipts")
      .update({ decision: "ask", decided_by: row.decided_by === "andrew" ? "assistant" : row.decided_by })
      .eq("id", String(row.id))
      .eq("user_id", userId)
      .in("decision", ["ask", "personal"])
      .eq("decided_by", "andrew");
    if (error) throw dbError("mail_receipts release", error);
  } catch (err) {
    console.warn(LOG, "claim not given back", String(row.id), statusOf(err));
  }
}

type ReceiptMessage = Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">;

/** The receipt's email (user-scoped), for its Graph id and attachment. */
async function readMessage(ctx: Ctx, row: Row): Promise<ReceiptMessage> {
  const { data: msg, error } = await ctx.deps.admin
    .from("mail_messages")
    .select("id, graph_id, received_at, attachments")
    .eq("id", String(row.mail_message_id))
    .eq("user_id", ctx.deps.userId)
    .maybeSingle();
  if (error) throw dbError("mail_messages read", error);
  if (!msg) throw dbError("mail_messages read", null);
  return msg as ReceiptMessage;
}

/** Keeps the receipt's file in filed_receipts (no expense). */
async function fileReceipt(ctx: Ctx, row: Row, msg: ReceiptMessage, countedIn: CountedIn, recurringId: string | null): Promise<void> {
  await fileCountedReceipt({
    admin: ctx.deps.admin,
    userId: ctx.deps.userId,
    graph: ctx.deps.graph ?? { getAttachmentBytes },
    accessToken: ctx.token,
    message: msg,
    receipt: row,
    countedIn,
    recurringExpenseId: recurringId,
  });
}

/**
 * "Already counted": files the claimed receipt (with the recurring expense
 * that certainly counts it, when one does) and settles it as business with
 * no expense. Throws after giving the claim back.
 */
async function finishCounted(ctx: Ctx, row: Row): Promise<void> {
  const { admin, userId } = ctx.deps;
  try {
    const msg = await readMessage(ctx, row);
    const total = Number(row.total);
    const day = typeof row.receipt_date === "string" ? row.receipt_date : atlanticISODate(new Date(Date.parse(msg.received_at)));
    const recurringId = total > 0 ? await certainRecurringMatch(admin, userId, { vendor: String(row.vendor ?? ""), total, day }) : null;
    const { error } = await admin
      .from("mail_receipts")
      .update({ decision: "business" })
      .eq("id", String(row.id))
      .eq("user_id", userId)
      .eq("decision", "ask")
      .eq("decided_by", "andrew");
    if (error) throw dbError("mail_receipts answer", error);
    // The answer has landed; the file follows. A failure here leaves it to
    // the receipt catch-up, never a filed row on a receipt still asking.
    try {
      await fileReceipt(ctx, row, msg, recurringId ? "recurring" : "already_in_ar", recurringId);
    } catch (err) {
      console.warn(LOG, "receipt not filed yet", String(row.id), statusOf(err));
    }
  } catch (err) {
    await release(ctx, row);
    throw err;
  }
}

/**
 * The expense for a claimed business receipt, then the decision on the row.
 *   "answer"     the receipt Andrew answered: a true duplicate settles it with
 *                no expense; any softer sign gives the claim back with its
 *                reason, for him to confirm.
 *   "confirmed"  his answer again, after "Add it anyway": only a true
 *                duplicate holds the expense back (and still settles it).
 *   "other"      receipts settled by "always", like new mail under a vendor
 *                rule: any sign holds it back, and a held one is given back
 *                and stays a question.
 * A receipt with no readable total settles with no expense. Throws after
 * giving the claim back.
 */
async function finishBusiness(ctx: Ctx, row: Row, category: string, mode: "answer" | "confirmed" | "other"): Promise<Settle> {
  const { admin, userId } = ctx.deps;
  const settle = async (made: { expenseMade: boolean; noExpenseReason: NoExpenseReason | null }): Promise<Settle> => {
    const { error: answerError } = await admin
      .from("mail_receipts")
      .update({ decision: "business", category_key: category })
      .eq("id", String(row.id))
      .eq("user_id", userId)
      .eq("decision", "ask")
      .eq("decided_by", "andrew");
    if (answerError) throw dbError("mail_receipts answer", answerError);
    return { settled: true, ...made };
  };
  try {
    const msg = await readMessage(ctx, row);
    if (!(Number(row.total) > 0)) {
      await fileReceipt(ctx, row, msg, "not_added", null);
      return await settle({ expenseMade: false, noExpenseReason: "no_total" });
    }
    const made = await createReceiptExpense({
      admin,
      userId,
      graph: ctx.deps.graph ?? { getAttachmentBytes },
      accessToken: ctx.token,
      message: msg,
      receipt: { ...row, category_key: category },
      holdBackOn: mode === "confirmed" ? "same_bill" : "any_sign",
    });
    const trueDuplicate = made.status === "held" && made.reason?.kind === "same_day";
    if (mode === "other" && (made.status === "held" || made.status === "incomplete")) {
      await release(ctx, row);
      return { settled: false };
    }
    if (made.status === "held" && !trueDuplicate) {
      await release(ctx, row);
      return { settled: false, reason: made.reason?.text };
    }
    if (made.status === "made" || made.status === "exists") return await settle({ expenseMade: true, noExpenseReason: null });
    const why: NoExpenseReason = made.status === "undone" ? "undone" : made.status === "incomplete" ? "no_total" : "duplicate";
    // Undone is Andrew's own call: nothing is filed for it.
    if (why !== "undone") await fileReceipt(ctx, row, msg, why === "duplicate" ? "already_in_ar" : "not_added", null);
    return await settle({ expenseMade: false, noExpenseReason: why });
  } catch (err) {
    await release(ctx, row);
    throw err;
  }
}

/** The stored category of a receipt, or null. */
function storedCategory(row: Row): string | null {
  return typeof row.category_key === "string" && row.category_key ? row.category_key : null;
}

/**
 * Settles another open receipt of the same vendor ("always"). Never throws:
 * a failure is logged by id and leaves it a question.
 */
async function settleOther(ctx: Ctx, other: Row, decision: "business" | "personal"): Promise<boolean> {
  try {
    const category = storedCategory(other);
    // Andrew picks a category per receipt: one without stays a question.
    if (decision === "business" && (!category || !(Number(other.total) > 0))) return false;
    if (!(await claim(ctx, other, decision))) return false;
    if (decision === "personal") return true;
    return (await finishBusiness(ctx, other, category!, "other")).settled;
  } catch (err) {
    console.warn(LOG, "other receipt not settled", String(other.id), statusOf(err));
    return false;
  }
}

export async function answerReceipt(deps: AnswerReceiptDeps, input: AnswerReceiptInput): Promise<AnswerReceiptResult> {
  const { admin, userId } = deps;
  const { data: found, error } = await admin
    .from("mail_receipts")
    .select(RECEIPT_COLUMNS)
    .eq("id", input.receiptId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw dbError("mail_receipts read", error);
  const row = found as Row | null;
  if (!row) return { ok: false, error: RECEIPT_NOT_FOUND };
  const now = deps.now?.() ?? new Date();
  if (!isOpenReceipt(row, now)) return { ok: false, error: ALREADY_ANSWERED };

  let category: string | null = null;
  if (input.decision === "business") {
    if (input.categoryKey !== undefined) {
      if (!isReceiptCategoryKey(input.categoryKey)) return { ok: false, error: PICK_CATEGORY };
      category = input.categoryKey;
    } else {
      category = storedCategory(row);
    }
    if (!category) return { ok: false, error: PICK_CATEGORY };
  }

  const ctx: Ctx = { deps, now, token: lazyToken(deps) };
  // "Already counted" is a business answer: the vendor's standing rule is business.
  const ruleDecision: "business" | "personal" = input.decision === "personal" ? "personal" : "business";
  const vendorKey = String(row.vendor_key);
  const settled: string[] = [];
  try {
    // ── the receipt Andrew answered: claim it, or someone else did ──
    if (!(await claim(ctx, row, input.decision === "personal" ? "personal" : "business"))) return { ok: false, error: ALREADY_ANSWERED };
    let expenseMade = false;
    let noExpenseReason: NoExpenseReason | null = null;
    if (input.decision === "already_counted") {
      await finishCounted(ctx, row);
      noExpenseReason = "already_counted";
    } else if (input.decision === "business") {
      const out = await finishBusiness(ctx, row, category!, input.confirm ? "confirmed" : "answer");
      if (!out.settled) {
        return { ok: false, needsConfirm: true, reason: out.reason ?? "something like it" };
      }
      expenseMade = out.expenseMade;
      noExpenseReason = out.noExpenseReason;
    }
    settled.push(String(row.id));

    // ── the answer has landed: the vendor rule, then the vendor's other open questions; never fail the answer ──
    if (input.always) {
      const { error: ruleError } = await admin
        .from("vendor_rules")
        .upsert({ user_id: userId, vendor_key: vendorKey, decision: ruleDecision }, { onConflict: "user_id,vendor_key" });
      if (ruleError) console.warn(LOG, "vendor rule not saved for", String(row.id), statusOf(dbError("vendor_rules upsert", ruleError)));
      try {
        const { data: others, error: othersError } = await admin
          .from("mail_receipts")
          .select(RECEIPT_COLUMNS)
          .eq("user_id", userId)
          .eq("vendor_key", vendorKey)
          .eq("decision", "ask")
          .neq("id", String(row.id))
          .order("created_at", { ascending: true })
          .limit(OTHERS_LIMIT);
        if (othersError) throw dbError("mail_receipts same vendor", othersError);
        for (const other of (others ?? []) as unknown as Row[]) {
          // An answer under way on it (a fresh claim) is left to finish.
          if (!isOpenReceipt(other, now)) continue;
          if (await settleOther(ctx, other, ruleDecision)) settled.push(String(other.id));
        }
      } catch (err) {
        console.warn(LOG, "other receipts not read for", String(row.id), statusOf(err));
      }
    }
    return { ok: true, settled: settled.length, expenseMade, noExpenseReason };
  } finally {
    // Outlook's error text never reaches the log: only its status.
    const deleteAlert = (token: string, eventId: string) =>
      deps.deleteAlert(token, eventId).catch((err: unknown) => {
        throw new Error(`Outlook alert delete ${statusOf(err)}`);
      });
    await clearAlerts(admin, userId, "receipt_question", settled, ctx.token, deleteAlert);
  }
}
