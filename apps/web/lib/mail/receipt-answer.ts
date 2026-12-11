/**
 * Andrew's answer to a receipt question (a mail_receipts row the assistant
 * left at decision 'ask'): "Business" or "Personal", with "Always for this
 * vendor" ticked by default.
 *
 * Business needs a category: the one Andrew picked (from
 * RECEIPT_CATEGORY_GROUPS), else the receipt's stored category_key. It makes
 * the expense exactly as the automatic path does (createReceiptExpense in
 * apply-receipt.ts), except that only a true duplicate holds it back: an
 * expense already in AR on the same day with the same total. For the softer
 * signs (a recurring entry, the same vendor and total within 35 days) his
 * answer wins. A true duplicate still settles the question, with no second
 * expense; the result's expenseMade says whether an expense is there for it.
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
 * With "always", once the claim is won, vendor_rules is upserted on
 * (user_id, vendor_key) and every other unanswered 'ask' receipt of the same
 * vendor_key is settled the same way, claim first, each with its own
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
import { createReceiptExpense } from "./apply-receipt";
import { clearAlerts } from "./clear-alerts";

export const RECEIPT_NOT_FOUND = "That receipt question wasn't found.";
export const ALREADY_ANSWERED = "That question was already answered.";
export const PICK_CATEGORY = "Pick a category for this expense.";
export const NO_TOTAL = "This receipt has no total Agent Runway could read. Add the expense by hand.";

const LOG = "[receipt-answer]";
/** Other unanswered questions of one vendor settled by one "always" answer. */
const OTHERS_LIMIT = 200;
const RECEIPT_COLUMNS = "id, user_id, mail_message_id, vendor, vendor_key, total, hst, receipt_date, category_key, decision, decided_by, expense_id";

export interface AnswerReceiptDeps {
  admin: SupabaseClient;
  userId: string;
  tokenForUser: (userId: string) => Promise<string | null>;
  deleteAlert: typeof deleteAlert;
  /** Outlook attachment download; the real Graph call when left out. */
  graph?: { getAttachmentBytes: typeof getAttachmentBytes };
}

export interface AnswerReceiptInput {
  receiptId: string;
  decision: "business" | "personal";
  always: boolean;
  categoryKey?: string;
}

export type AnswerReceiptResult = { ok: true; settled: number; expenseMade: boolean } | { ok: false; error: string };

type Row = Record<string, unknown>;
type Settle = { settled: true; expenseMade: boolean } | { settled: false };

interface Ctx {
  deps: AnswerReceiptDeps;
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

/** Still Andrew's to answer: the assistant asked, and nobody has answered. */
function isOpen(row: Row): boolean {
  return row.decision === "ask" && row.decided_by !== "andrew";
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
  const { data, error } = await admin
    .from("mail_receipts")
    .update(patch)
    .eq("id", String(row.id))
    .eq("user_id", userId)
    .eq("decision", "ask")
    .eq("decided_by", String(row.decided_by))
    .select("id");
  if (error) throw dbError("mail_receipts claim", error);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Gives a claim back: a question again, decided_by as it was. A Personal
 * claim set the decision too; a finished Business answer is never undone
 * here. Logs and swallows its own failure.
 */
async function release(ctx: Ctx, row: Row): Promise<void> {
  const { admin, userId } = ctx.deps;
  try {
    const { error } = await admin
      .from("mail_receipts")
      .update({ decision: "ask", decided_by: row.decided_by })
      .eq("id", String(row.id))
      .eq("user_id", userId)
      .in("decision", ["ask", "personal"])
      .eq("decided_by", "andrew");
    if (error) throw dbError("mail_receipts release", error);
  } catch (err) {
    console.warn(LOG, "claim not given back", String(row.id), statusOf(err));
  }
}

/**
 * The expense for a claimed business receipt, then the decision on the row.
 * holdBackOn "same_bill" (the receipt Andrew answered): a true duplicate
 * settles it with no expense. "any_sign" (receipts settled by "always", like
 * new mail under a vendor rule): any sign holds it back, and a held one is
 * given back and stays a question. Throws after giving the claim back.
 */
async function finishBusiness(ctx: Ctx, row: Row, category: string, holdBackOn: "same_bill" | "any_sign"): Promise<Settle> {
  const { admin, userId } = ctx.deps;
  try {
    const { data: msg, error } = await admin
      .from("mail_messages")
      .select("id, graph_id, received_at, attachments")
      .eq("id", String(row.mail_message_id))
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw dbError("mail_messages read", error);
    if (!msg) throw dbError("mail_messages read", null);
    const made = await createReceiptExpense({
      admin,
      userId,
      graph: ctx.deps.graph ?? { getAttachmentBytes },
      accessToken: ctx.token,
      message: msg as Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">,
      receipt: { ...row, category_key: category },
      holdBackOn,
    });
    if (holdBackOn === "any_sign" && (made.status === "held" || made.status === "incomplete")) {
      await release(ctx, row);
      return { settled: false };
    }
    const { error: answerError } = await admin
      .from("mail_receipts")
      .update({ decision: "business", category_key: category })
      .eq("id", String(row.id))
      .eq("user_id", userId)
      .eq("decision", "ask")
      .eq("decided_by", "andrew");
    if (answerError) throw dbError("mail_receipts answer", answerError);
    return { settled: true, expenseMade: made.status === "made" || made.status === "exists" };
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
    return (await finishBusiness(ctx, other, category!, "any_sign")).settled;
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
  if (!isOpen(row)) return { ok: false, error: ALREADY_ANSWERED };

  let category: string | null = null;
  if (input.decision === "business") {
    if (input.categoryKey !== undefined) {
      if (!isReceiptCategoryKey(input.categoryKey)) return { ok: false, error: PICK_CATEGORY };
      category = input.categoryKey;
    } else {
      category = storedCategory(row);
    }
    if (!category) return { ok: false, error: PICK_CATEGORY };
    if (!(Number(row.total) > 0)) return { ok: false, error: NO_TOTAL };
  }

  const ctx: Ctx = { deps, token: lazyToken(deps) };
  const vendorKey = String(row.vendor_key);
  const settled: string[] = [];
  try {
    // ── the receipt Andrew answered: claim it, or someone else did ──
    if (!(await claim(ctx, row, input.decision))) return { ok: false, error: ALREADY_ANSWERED };
    if (input.always) {
      const { error: ruleError } = await admin
        .from("vendor_rules")
        .upsert({ user_id: userId, vendor_key: vendorKey, decision: input.decision }, { onConflict: "user_id,vendor_key" });
      if (ruleError) {
        await release(ctx, row);
        throw dbError("vendor_rules upsert", ruleError);
      }
    }
    let expenseMade = false;
    if (input.decision === "business") {
      const out = await finishBusiness(ctx, row, category!, "same_bill");
      expenseMade = out.settled && out.expenseMade;
    }
    settled.push(String(row.id));

    // ── the vendor's other open questions: never fail the answer ──
    if (input.always) {
      try {
        const { data: others, error: othersError } = await admin
          .from("mail_receipts")
          .select(RECEIPT_COLUMNS)
          .eq("user_id", userId)
          .eq("vendor_key", vendorKey)
          .eq("decision", "ask")
          .neq("decided_by", "andrew")
          .neq("id", String(row.id))
          .order("created_at", { ascending: true })
          .limit(OTHERS_LIMIT);
        if (othersError) throw dbError("mail_receipts same vendor", othersError);
        for (const other of (others ?? []) as unknown as Row[]) {
          if (await settleOther(ctx, other, input.decision)) settled.push(String(other.id));
        }
      } catch (err) {
        console.warn(LOG, "other receipts not read for", String(row.id), statusOf(err));
      }
    }
    return { ok: true, settled: settled.length, expenseMade };
  } finally {
    // Outlook's error text never reaches the log: only its status.
    const deleteAlert = (token: string, eventId: string) =>
      deps.deleteAlert(token, eventId).catch((err: unknown) => {
        throw new Error(`Outlook alert delete ${statusOf(err)}`);
      });
    await clearAlerts(admin, userId, "receipt_question", settled, ctx.token, deleteAlert);
  }
}
