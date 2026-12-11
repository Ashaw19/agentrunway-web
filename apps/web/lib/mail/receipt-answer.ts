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
 * expense.
 *
 * The row becomes decided_by 'andrew'. With "always", vendor_rules is
 * upserted on (user_id, vendor_key) and every other unanswered 'ask' receipt
 * of the same vendor_key is settled the same way, each with its own category
 * (a business one without a category, or without a total, stays a question).
 * The expense is made before its row is marked, so a failure part way leaves
 * the question open to answer again; the expense id is deterministic, so a
 * second try never makes a second expense.
 *
 * Each settled receipt's 'receipt_question' phone alert is removed: a sent one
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
  now: () => Date;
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

export type AnswerReceiptResult = { ok: true; settled: number } | { ok: false; error: string };

type Row = Record<string, unknown>;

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
  return typeof s === "number" || typeof s === "string" ? String(s) : err instanceof Error ? err.name : "unknown";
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
 * Settles one open receipt: for business, the expense first (unless a true
 * duplicate is already in AR), then the row. False when the row was answered
 * meanwhile.
 */
async function settle(ctx: Ctx, row: Row, decision: "business" | "personal", category: string | null): Promise<boolean> {
  const { admin, userId } = ctx.deps;
  if (decision === "business") {
    const { data: msg, error } = await admin
      .from("mail_messages")
      .select("id, graph_id, received_at, attachments")
      .eq("id", String(row.mail_message_id))
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw dbError("mail_messages read", error);
    if (!msg) throw dbError("mail_messages read", null);
    await createReceiptExpense({
      admin,
      userId,
      graph: ctx.deps.graph ?? { getAttachmentBytes },
      accessToken: ctx.token,
      message: msg as Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">,
      receipt: { ...row, category_key: category },
      holdBackOn: "same_bill",
    });
  }
  const patch: Row = { decision, decided_by: "andrew" };
  if (decision === "business") patch.category_key = category;
  const { data, error } = await admin
    .from("mail_receipts")
    .update(patch)
    .eq("id", String(row.id))
    .eq("user_id", userId)
    .eq("decision", "ask")
    .neq("decided_by", "andrew")
    .select("id");
  if (error) throw dbError("mail_receipts answer", error);
  return Array.isArray(data) && data.length > 0;
}

/** Removes and clears the settled receipts' phone alerts. Never throws. */
async function clearAlerts(ctx: Ctx, receiptIds: string[]): Promise<void> {
  const { admin, userId } = ctx.deps;
  let alerts: Array<{ id: string; event_id: string | null; status: string }> = [];
  try {
    const { data, error } = await admin
      .from("assistant_alerts")
      .select("id, event_id, status")
      .eq("user_id", userId)
      .eq("kind", "receipt_question")
      .in("source_id", receiptIds)
      .in("status", ["pending", "sent"]);
    if (error) throw dbError("assistant_alerts read", error);
    alerts = (data ?? []) as typeof alerts;
  } catch (err) {
    console.warn(LOG, "alerts not read for", userId, statusOf(err));
    return;
  }
  for (const a of alerts) {
    try {
      if (a.status === "sent" && a.event_id) {
        const token = await ctx.token();
        if (!token) {
          console.warn(LOG, "alert left without an Outlook token", a.id);
          continue;
        }
        await ctx.deps.deleteAlert(token, a.event_id);
      }
      const { error } = await admin
        .from("assistant_alerts")
        .update({ status: "cleared" })
        .eq("id", a.id)
        .eq("user_id", userId)
        .eq("status", a.status);
      if (error) throw dbError("assistant_alerts clear", error);
    } catch (err) {
      console.warn(LOG, "alert clear failed", a.id, statusOf(err));
    }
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
      category = typeof row.category_key === "string" && row.category_key ? row.category_key : null;
    }
    if (!category) return { ok: false, error: PICK_CATEGORY };
    if (!(Number(row.total) > 0)) return { ok: false, error: NO_TOTAL };
  }

  const ctx: Ctx = { deps, token: lazyToken(deps) };
  const vendorKey = String(row.vendor_key);

  // The rule first: it is safe to repeat, and an answer that fails part way can be given again.
  if (input.always) {
    const { error: ruleError } = await admin
      .from("vendor_rules")
      .upsert({ user_id: userId, vendor_key: vendorKey, decision: input.decision }, { onConflict: "user_id,vendor_key" });
    if (ruleError) throw dbError("vendor_rules upsert", ruleError);
  }

  if (!(await settle(ctx, row, input.decision, category))) return { ok: false, error: ALREADY_ANSWERED };
  const settled = [String(row.id)];

  if (input.always) {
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
      let otherCategory: string | null = null;
      if (input.decision === "business") {
        otherCategory = typeof other.category_key === "string" && other.category_key ? other.category_key : null;
        // Andrew picks a category per receipt: one without stays a question.
        if (!otherCategory || !(Number(other.total) > 0)) continue;
      }
      if (await settle(ctx, other, input.decision, otherCategory)) settled.push(String(other.id));
    }
  }

  await clearAlerts(ctx, settled);
  return { ok: true, settled: settled.length };
}
