/**
 * Catch-up for receipt files (run by the 5-minute mail cron after the mail
 * run): every business receipt from email gets its file in Agent Runway,
 * including ones settled before files were kept (design 2026-12-11).
 *
 *   1. A business receipt with no expense and no filed_receipts row is filed
 *      (fileCountedReceipt): "recurring" with the recurring expense that
 *      certainly counts it, else "already_in_ar" when it has a total (a true
 *      duplicate, or Andrew's own answer), else "not_added". One whose expense
 *      the assistant made and Andrew undid is left alone.
 *   2. An expense made from an email (notes "From email", linked from
 *      mail_receipts.expense_id) with no file gets one: the attachment, else
 *      a PDF of the email. Only receipt_path changes; undo ignores it
 *      (UNDO_IGNORED_COLUMNS), so the expense can still be undone.
 *
 * At most `limit` receipts a run (5), oldest first, inside the deadline. A
 * failure on one is logged by id and never stops the rest. Every query is
 * scoped by user id; the admin client is the caller's.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import type { MailMessage } from "@agent-runway/core/types/database";
import type { getAttachmentBytes } from "@/lib/microsoft/mail-client";
import { certainRecurringMatch, fileCountedReceipt, type CountedIn } from "./apply-receipt";
import { partRecorded } from "./assistant-writes";
import { receiptFileFor, storeReceiptFile } from "./receipt-file";

const LOG = "[receipt-catchup]";
const READ_LIMIT = 50;

type Row = Record<string, unknown>;
type Message = Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">;

export interface ReceiptCatchupDeps {
  admin: SupabaseClient;
  tokenForUser: (userId: string) => Promise<string | null>;
  graph: { getAttachmentBytes: typeof getAttachmentBytes };
  now: () => Date;
}

export interface ReceiptCatchupResult {
  filed: number;
  attached: number;
  errors: number;
}

function codeOf(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 120) : "unknown";
}

async function readMessage(admin: SupabaseClient, userId: string, id: string): Promise<Message | null> {
  const { data, error } = await admin
    .from("mail_messages")
    .select("id, graph_id, received_at, attachments")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`${LOG} mail_messages read failed: ${error.code ?? "refused"}`);
  return (data as Message | null) ?? null;
}

export async function fileMissingReceipts(
  deps: ReceiptCatchupDeps,
  opts: { deadlineMs?: number; limit?: number } = {},
): Promise<ReceiptCatchupResult> {
  const { admin } = deps;
  const limit = opts.limit ?? 5;
  const deadline = opts.deadlineMs ?? Number.POSITIVE_INFINITY;
  const past = () => deps.now().getTime() >= deadline;
  const result: ReceiptCatchupResult = { filed: 0, attached: 0, errors: 0 };
  const tokens = new Map<string, Promise<string | null>>();
  const tokenFor = (userId: string) => () => {
    if (!tokens.has(userId)) tokens.set(userId, deps.tokenForUser(userId).catch(() => null));
    return tokens.get(userId)!;
  };
  let done = 0;

  // ── 1. business receipts with no expense and no file ──
  const { data: open, error: openError } = await admin
    .from("mail_receipts")
    .select("id, user_id, mail_message_id, vendor, vendor_key, total, hst, receipt_date, category_key, decision, decided_by, expense_id")
    .eq("decision", "business")
    .is("expense_id", null)
    .order("created_at", { ascending: true })
    .limit(READ_LIMIT);
  if (openError) throw new Error(`${LOG} mail_receipts read failed: ${openError.code ?? "refused"}`);
  const rows = (open ?? []) as Row[];
  const filedIds = new Set<string>();
  if (rows.length > 0) {
    const { data: filed, error: filedError } = await admin
      .from("filed_receipts")
      .select("mail_message_id")
      .in("mail_message_id", rows.map((r) => String(r.mail_message_id)));
    if (filedError) throw new Error(`${LOG} filed_receipts read failed: ${filedError.code ?? "refused"}`);
    for (const f of (filed ?? []) as Row[]) filedIds.add(String(f.mail_message_id));
  }
  for (const mr of rows) {
    if (done >= limit || past()) break;
    if (filedIds.has(String(mr.mail_message_id))) continue;
    const userId = String(mr.user_id);
    try {
      const msg = await readMessage(admin, userId, String(mr.mail_message_id));
      if (!msg) continue;
      // Made by the assistant and undone by Andrew: his call, nothing filed.
      if (await partRecorded(admin, userId, msg.graph_id, "expense")) continue;
      done++;
      const total = Number(mr.total);
      const day = typeof mr.receipt_date === "string" ? mr.receipt_date : atlanticISODate(new Date(Date.parse(msg.received_at)));
      const recurringId = total > 0 ? await certainRecurringMatch(admin, userId, { vendor: String(mr.vendor ?? ""), total, day }) : null;
      const countedIn: CountedIn = recurringId ? "recurring" : total > 0 ? "already_in_ar" : "not_added";
      await fileCountedReceipt({
        admin,
        userId,
        graph: deps.graph,
        accessToken: tokenFor(userId),
        message: msg,
        receipt: mr,
        countedIn,
        recurringExpenseId: recurringId,
      });
      result.filed++;
    } catch (err) {
      result.errors++;
      console.warn(LOG, "receipt not filed", String(mr.id), codeOf(err));
    }
  }

  // ── 2. expenses made from email with no file ──
  if (done < limit && !past()) {
    const { data: expenses, error: expenseError } = await admin
      .from("receipt_expenses")
      .select("id, user_id, vendor")
      .eq("notes", "From email")
      .is("receipt_path", null)
      .order("created_at", { ascending: true })
      .limit(READ_LIMIT);
    if (expenseError) throw new Error(`${LOG} receipt_expenses read failed: ${expenseError.code ?? "refused"}`);
    for (const e of (expenses ?? []) as Row[]) {
      if (done >= limit || past()) break;
      const userId = String(e.user_id);
      try {
        const { data: link, error: linkError } = await admin
          .from("mail_receipts")
          .select("mail_message_id")
          .eq("user_id", userId)
          .eq("expense_id", String(e.id))
          .maybeSingle();
        if (linkError) throw new Error(`${LOG} mail_receipts link read failed: ${linkError.code ?? "refused"}`);
        if (!link) continue;
        const msg = await readMessage(admin, userId, String((link as Row).mail_message_id));
        if (!msg) continue;
        done++;
        const file = await receiptFileFor({
          admin,
          userId,
          message: msg,
          vendor: String(e.vendor ?? ""),
          graph: deps.graph,
          accessToken: tokenFor(userId),
        });
        const path = file ? await storeReceiptFile(admin, userId, String(e.id), file) : null;
        if (!path) continue;
        const { error: updateError } = await admin
          .from("receipt_expenses")
          .update({ receipt_path: path })
          .eq("id", String(e.id))
          .eq("user_id", userId)
          .is("receipt_path", null);
        if (updateError) throw new Error(`${LOG} receipt_path update failed: ${updateError.code ?? "refused"}`);
        result.attached++;
      } catch (err) {
        result.errors++;
        console.warn(LOG, "expense file not attached", String(e.id), codeOf(err));
      }
    }
  }
  return result;
}
