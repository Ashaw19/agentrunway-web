/**
 * Catch-up for receipt files (run by the 5-minute mail cron after the mail
 * run): every business receipt from email gets its file in Agent Runway,
 * including ones settled before files were kept (design 2026-12-11).
 *
 * It reads only business receipts still to file (mail_receipts.filed_at
 * null, file_attempts under 3), oldest first, so filed ones never crowd the
 * window. For each:
 *   - With an expense: its file is attached when it has none (the
 *     attachment, else a PDF of the email), recorded in the AI ledger as an
 *     update under the expense's own part so undo still matches it. An
 *     expense that already has a file, or is gone, just marks it filed.
 *   - With no expense:
 *       Andrew's own answer: filed in filed_receipts, "recurring" with the
 *       recurring expense that certainly counts it, else "already_in_ar"
 *       when it has a total (a true duplicate), else "not_added".
 *       The assistant's own decision: filed only once its email has been
 *       acted on (applied_at set) and a recurring expense certainly counts
 *       it; any other one is an expense the run never made, so the catch-up
 *       leaves it alone (marked given up) rather than call it counted.
 *       One whose expense the assistant made and Andrew undid is his call:
 *       marked filed, nothing kept.
 * Each try counts (file_attempts); the third try settles for a PDF of the
 * email when the attachment still can't be read, and after it the receipt
 * is left. At most `limit` tries a run (5), inside the deadline. A failure on
 * one is logged by id and never stops the rest. Every query is scoped by the
 * row's user id; the admin client is the caller's.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import type { MailMessage } from "@agent-runway/core/types/database";
import type { getAttachmentBytes } from "@/lib/microsoft/mail-client";
import { certainRecurringMatch, fileCountedReceipt, type CountedIn } from "./apply-receipt";
import { assistantToolCallId, partRecorded, recordAssistantWrites } from "./assistant-writes";
import { receiptFileFor, storeReceiptFile } from "./receipt-file";

const LOG = "[receipt-catchup]";
const READ_LIMIT = 50;
export const MAX_FILE_ATTEMPTS = 3;

type Row = Record<string, unknown>;
type Message = Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments"> & {
  applied_at?: string | null;
  apply_attempts?: number | null;
};
/** mail-sync gives up acting on an email after this many tries (MAX_APPLY_ATTEMPTS there). */
const APPLY_GAVE_UP_AT = 3;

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

function fail(step: string, error: { code?: string } | null): Error {
  return new Error(`${LOG} ${step} failed: ${error?.code ?? "refused"}`);
}

async function readMessage(admin: SupabaseClient, userId: string, id: string): Promise<Message | null> {
  const { data, error } = await admin
    .from("mail_messages")
    .select("id, graph_id, received_at, attachments, applied_at, apply_attempts")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw fail("mail_messages read", error);
  return (data as Message | null) ?? null;
}

async function setReceipt(admin: SupabaseClient, mr: Row, patch: Row): Promise<void> {
  const { error } = await admin.from("mail_receipts").update(patch).eq("id", String(mr.id)).eq("user_id", String(mr.user_id));
  if (error) throw fail("mail_receipts update", error);
}

/** Attaches a file to the receipt's expense; true when it is there now (or the expense is gone). */
async function attachToExpense(deps: ReceiptCatchupDeps, mr: Row, msg: Message, token: () => Promise<string | null>, lastTry: boolean): Promise<"done" | "attached" | "retry"> {
  const { admin } = deps;
  const userId = String(mr.user_id);
  const { data: expense, error } = await admin
    .from("receipt_expenses")
    .select("*")
    .eq("id", String(mr.expense_id))
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw fail("receipt_expenses read", error);
  const before = expense as Row | null;
  if (!before) return "done"; // undone or deleted: nothing to attach to
  if (typeof before.receipt_path === "string" && before.receipt_path !== "") return "done";

  const file = await receiptFileFor({
    admin,
    userId,
    message: msg,
    vendor: String(before.vendor ?? mr.vendor ?? ""),
    graph: deps.graph,
    accessToken: token,
    fallbackWhenAttachmentFails: lastTry,
  });
  const path = file ? await storeReceiptFile(admin, userId, String(before.id), file) : null;
  if (!path) return "retry";
  const { data: after, error: updateError } = await admin
    .from("receipt_expenses")
    .update({ receipt_path: path })
    .eq("id", String(before.id))
    .eq("user_id", userId)
    .is("receipt_path", null)
    .select("*")
    .maybeSingle();
  if (updateError) throw fail("receipt_path update", updateError);
  if (after) {
    // Recorded after the expense's own insert, so its undo matches the row as it is now.
    const { count } = await admin
      .from("ai_run_writes")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId)
      .eq("tool_call_id", assistantToolCallId(msg.graph_id, "expense"));
    await recordAssistantWrites(
      admin,
      userId,
      msg.graph_id,
      "expense",
      [{ table: "receipt_expenses", rowId: String(before.id), action: "update", before, after: after as Row }],
      typeof count === "number" ? count : 1,
    );
  }
  return "attached";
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
  const nowIso = () => deps.now().toISOString();

  const { data, error } = await admin
    .from("mail_receipts")
    .select("id, user_id, mail_message_id, vendor, vendor_key, total, hst, receipt_date, category_key, decision, decided_by, expense_id, filed_at, file_attempts")
    .eq("decision", "business")
    .is("filed_at", null)
    .lt("file_attempts", MAX_FILE_ATTEMPTS)
    .order("created_at", { ascending: true })
    .limit(READ_LIMIT);
  if (error) throw fail("mail_receipts read", error);

  let tries = 0;
  for (const mr of (data ?? []) as Row[]) {
    if (tries >= limit || past()) break;
    const userId = String(mr.user_id);
    try {
      const msg = await readMessage(admin, userId, String(mr.mail_message_id));
      if (!msg) {
        await setReceipt(admin, mr, { file_attempts: MAX_FILE_ATTEMPTS });
        continue;
      }
      const attempts = Number(mr.file_attempts ?? 0);
      const lastTry = attempts + 1 >= MAX_FILE_ATTEMPTS;

      if (mr.expense_id) {
        // Only an expense still without a file counts as a try.
        const { data: has, error: hasError } = await admin
          .from("receipt_expenses")
          .select("receipt_path")
          .eq("id", String(mr.expense_id))
          .eq("user_id", userId)
          .maybeSingle();
        if (hasError) throw fail("receipt_expenses read", hasError);
        const path = (has as Row | null)?.receipt_path;
        if (!has || (typeof path === "string" && path !== "")) {
          await setReceipt(admin, mr, { filed_at: nowIso() });
          continue;
        }
        tries++;
        await setReceipt(admin, mr, { file_attempts: attempts + 1 });
        const out = await attachToExpense(deps, mr, msg, tokenFor(userId), lastTry);
        if (out !== "retry") await setReceipt(admin, mr, { filed_at: nowIso() });
        if (out === "attached") result.attached++;
        continue;
      }

      // No expense. One the assistant made and Andrew undid: his call.
      if (await partRecorded(admin, userId, msg.graph_id, "expense")) {
        await setReceipt(admin, mr, { filed_at: nowIso() });
        continue;
      }
      const total = Number(mr.total);
      const day = typeof mr.receipt_date === "string" ? mr.receipt_date : atlanticISODate(new Date(Date.parse(msg.received_at)));
      const recurringId = total > 0 ? await certainRecurringMatch(admin, userId, { vendor: String(mr.vendor ?? ""), total, day }) : null;
      let countedIn: CountedIn;
      if (mr.decided_by === "andrew") {
        countedIn = recurringId ? "recurring" : total > 0 ? "already_in_ar" : "not_added";
      } else {
        if (!msg.applied_at) {
          // The mail run gave up on this email: its expense was never made.
          if (Number(msg.apply_attempts ?? 0) >= APPLY_GAVE_UP_AT) await setReceipt(admin, mr, { file_attempts: MAX_FILE_ATTEMPTS });
          continue; // else still being acted on: next run
        }
        if (!recurringId) {
          // An expense the run never made: not ours to call counted.
          await setReceipt(admin, mr, { file_attempts: MAX_FILE_ATTEMPTS });
          continue;
        }
        countedIn = "recurring";
      }
      tries++;
      await setReceipt(admin, mr, { file_attempts: attempts + 1 });
      const filedId = await fileCountedReceipt({
        admin,
        userId,
        graph: deps.graph,
        accessToken: tokenFor(userId),
        message: msg,
        receipt: mr,
        countedIn,
        recurringExpenseId: recurringId,
        fallbackWhenAttachmentFails: lastTry,
      });
      if (filedId) result.filed++;
    } catch (err) {
      result.errors++;
      console.warn(LOG, "receipt not filed", String(mr.id), codeOf(err));
    }
  }
  return result;
}
