/**
 * Acting on a receipt found in an email: one mail_receipts row per message,
 * and for a business decision one receipt_expenses row (plus the attachment
 * in the receipts bucket). Personal and ask decisions write the mail_receipts
 * row only.
 *
 * Ids are deterministic (deterministicId from the Graph id), so a retry after
 * a row landed but its ledger row did not finds the row and records it rather
 * than writing a second one. The mail_receipts insert is recorded under the
 * part "receipt" and the expense insert under "expense", so the expense can be
 * undone alone (mail_receipts is not undoable). The link back onto
 * mail_receipts.expense_id is not recorded.
 *
 * A business receipt turns to ask (no expense) when it may already be in AR:
 * a receipt from another email or an expense with the same vendor key and
 * total within 35 days; an expense with the same day and total from any
 * vendor (a statement line names vendors its own way); or an active
 * recurring expense with the same amount or the same vendor key. HST is only
 * the printed figure, never computed.
 *
 * The file kept with an expense is the email's attachment, else a PDF of the
 * email (receipt-file.ts). A bill that a recurring expense certainly counts
 * already (certainRecurringMatch: the same total, to the cent, and a shared
 * distinctive word in the names) is settled business with no expense and its
 * file filed in filed_receipts (fileCountedReceipt), asking nothing. No
 * expense total reads filed_receipts.
 *
 * The receipt date is used only when it falls within the 60 days before the
 * Atlantic day the email arrived (that day included); otherwise the received
 * day. An expense recorded on an earlier run and undone since is never made
 * again. Logs carry ids and error codes only, never vendor names, quotes or
 * amounts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import { receiptExpenseRow } from "@agent-runway/core/lib/write-rows";
import type { MailMessage } from "@agent-runway/core/types/database";
import { vendorKey } from "./apply-plan";
import { deterministicId, type ApplyReceiptInput } from "./apply-message";
import { partRecorded, recordAssistantWrites } from "./assistant-writes";
import { shortDay } from "./plain-format";
import { receiptFileFor, storeReceiptFile } from "./receipt-file";

type Row = Record<string, unknown>;
type DbError = { code?: string; message?: string } | null;

/** Days either side of the receipt date in which the same vendor and total is the same bill. */
const SAME_BILL_DAYS = 35;
/** Oldest receipt date kept, in days before the email arrived. */
const RECEIPT_DATE_MAX_AGE_DAYS = 60;
const DAY_MS = 86_400_000;

function fail(step: string, error: DbError): Error {
  return new Error(`[apply-receipt] ${step} failed: ${error?.code || "refused"}`);
}

/** "$1,234.50" or "CAD 12" to a positive number with at most 2 decimals, else null. */
function parseAmount(raw: string | null | undefined, allowZero = false): number | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/cad/gi, "").replace(/[$\s,]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return n > 0 || (allowZero && n === 0) ? n : null;
}

function isUniqueViolation(error: DbError): boolean {
  return error?.code === "23505";
}




async function readOne(admin: SupabaseClient, step: string, table: string, userId: string, match: Record<string, string>): Promise<Row | null> {
  let q = admin.from(table).select("*").eq("user_id", userId);
  for (const [k, v] of Object.entries(match)) q = q.eq(k, v);
  const { data, error } = await q.maybeSingle();
  if (error) throw fail(step, error as DbError);
  return (data as Row | null) ?? null;
}

/** Stores the receipt's file (its attachment, else a PDF of the email) as `<user>/<name>.<ext>`; the path, or null. */
async function storeReceipt(
  input: Pick<ReceiptExpenseInput, "admin" | "userId" | "graph" | "accessToken" | "message">,
  vendor: string,
  name: string,
  fallbackWhenAttachmentFails = false,
): Promise<string | null> {
  const file = await receiptFileFor({
    admin: input.admin,
    userId: input.userId,
    message: input.message,
    vendor,
    graph: input.graph,
    accessToken: input.accessToken,
    fallbackWhenAttachmentFails,
  });
  return file ? storeReceiptFile(input.admin, input.userId, name, file) : null;
}

/** Words too common in vendor and expense names to say two are the same company. */
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  "inc", "ltd", "limited", "corp", "corporation", "company", "canada", "canadian", "the", "and", "monthly", "annual",
  "yearly", "subscription", "plan", "bill", "billing", "payment", "invoice", "receipt", "services", "service", "online",
  "store", "shop", "account", "group", "solutions", "systems", "technologies", "international",
  "insurance", "power", "mobile", "mobility", "wireless", "internet", "phone", "energy", "hydro", "bank", "card",
]);

/** The distinctive words of a name: its vendor key's words of 4+ letters, generic ones left out. */
export function distinctiveWords(name: string): Set<string> {
  return new Set(vendorKey(name).split(" ").filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w)));
}

/**
 * The one active recurring expense that certainly counts this bill already:
 * running on the bill's day, the same amount to the cent, and a distinctive
 * word shared by the two names ("QuickBooks" and "Intuit QuickBooks Self
 * Employed"). Null when none or more than one fits: then Andrew is asked.
 */
export async function certainRecurringMatch(
  admin: SupabaseClient,
  userId: string,
  bill: { vendor: string; total: number; day: string },
): Promise<string | null> {
  const { data, error } = await admin
    .from("recurring_expenses")
    .select("id, name, amount, start_date, end_date")
    .eq("user_id", userId)
    .eq("is_active", true);
  if (error) throw fail("recurring match", error as DbError);
  const words = distinctiveWords(bill.vendor);
  if (words.size === 0) return null;
  const fits = ((data as Row[] | null) ?? []).filter((r) => {
    if (r.end_date != null && String(r.end_date) < bill.day) return false;
    if (r.start_date != null && String(r.start_date) > bill.day) return false;
    if (!(Math.abs(Number(r.amount) - bill.total) <= 0.005001)) return false;
    return [...distinctiveWords(String(r.name ?? ""))].some((w) => words.has(w));
  });
  return fits.length === 1 ? String(fits[0]!.id) : null;
}

export type { CountedIn } from "@agent-runway/core/lib/filed-receipts";
import type { CountedIn } from "@agent-runway/core/lib/filed-receipts";

/**
 * Files a business receipt that gets no expense (a recurring expense counts
 * it, it is already in AR, or there was no total to make one from): its file
 * and figures in filed_receipts, one row per email, never counted. The insert
 * is recorded under the part "receipt" when it lands now. Returns the row's id.
 */
export async function fileCountedReceipt(input: {
  admin: SupabaseClient;
  userId: string;
  graph: ReceiptExpenseInput["graph"];
  accessToken: () => Promise<string | null>;
  message: ReceiptExpenseInput["message"];
  receipt: Row;
  countedIn: CountedIn;
  recurringExpenseId: string | null;
  /** Settle for a PDF of the email when its attachment can't be read (the catch-up's last try). */
  fallbackWhenAttachmentFails?: boolean;
}): Promise<string | null> {
  const { admin, userId, message, receipt: mr } = input;
  const id = deterministicId(message.graph_id, "filed", 0);
  const existing = await readOne(admin, "filed read", "filed_receipts", userId, { mail_message_id: message.id });
  if (existing) {
    await markFiled(admin, userId, mr);
    return String(existing.id);
  }
  const path = await storeReceipt(input, String(mr.vendor ?? ""), `filed-${id}`, input.fallbackWhenAttachmentFails);
  // No file, no row: the receipt catch-up tries again later.
  if (!path) return null;
  const total = Number(mr.total);
  const row = {
    id,
    user_id: userId,
    mail_message_id: message.id,
    mail_receipt_id: mr.id == null ? null : String(mr.id),
    vendor: String(mr.vendor ?? "") || "Unknown vendor",
    receipt_date: typeof mr.receipt_date === "string" ? mr.receipt_date : atlanticISODate(new Date(Date.parse(message.received_at))),
    total: total > 0 ? total : null,
    hst: mr.hst == null ? null : Number(mr.hst),
    file_path: path,
    counted_in: input.countedIn,
    recurring_expense_id: input.recurringExpenseId,
  };
  const { data, error } = await admin.from("filed_receipts").insert(row).select("*").single();
  if (error && !isUniqueViolation(error as DbError)) throw fail("filed insert", error as DbError);
  if (data && !error) {
    await recordAssistantWrites(admin, userId, message.graph_id, "receipt", [
      { table: "filed_receipts", rowId: id, action: "insert", before: null, after: data as Row },
    ]);
  }
  await markFiled(admin, userId, mr);
  const again = data && !error ? null : await readOne(admin, "filed read", "filed_receipts", userId, { mail_message_id: message.id });
  return data && !error ? id : again ? String(again.id) : id;
}

/** The receipt's file is in Agent Runway: the catch-up skips it from now on. */
async function markFiled(admin: SupabaseClient, userId: string, mr: Row): Promise<void> {
  if (mr.id == null) return;
  const { error } = await admin
    .from("mail_receipts")
    .update({ filed_at: new Date().toISOString() })
    .eq("id", String(mr.id))
    .eq("user_id", userId)
    .is("filed_at", null);
  if (error) throw fail("mail_receipts filed", error as DbError);
}

/** Whole days from one YYYY-MM-DD to another (b minus a). */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** The receipt date when it is a real day within the 60 days up to the received day, else null. */
function usableReceiptDate(date: unknown, receivedDay: string): string | null {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return null;
  const age = daysBetween(date, receivedDay);
  return age >= 0 && age <= RECEIPT_DATE_MAX_AGE_DAYS ? date : null;
}

/**
 * Why a bill may already be in AR, as a lower-case fragment that reads on
 * from "This may already be in Agent Runway: " (then ". Add it anyway?").
 * `same_day` is a true duplicate: an expense on the same day with the same
 * total.
 */
export interface HoldReason {
  kind: "same_day" | "recurring" | "vendor_expense" | "vendor_receipt";
  text: string;
}

export const SAME_DAY_TEXT = "an expense for the same amount on the same day";

/**
 * Why this bill may already be in AR, so a business expense would count it
 * twice, or null. Our own rows (this email's receipt and expense) never count.
 * The true duplicate (an expense on the same day with the same total, from any
 * vendor: a statement line names vendors its own way) is checked first. With
 * holdBackOn "same_bill" it is the only check; the softer signs (a recurring
 * entry, the same vendor and total within 35 days) are left out.
 */
async function mayAlreadyBeInAR(
  admin: SupabaseClient,
  userId: string,
  bill: { key: string; total: number; day: string; messageId: string; receiptId: string; expenseId: string },
  holdBackOn: ReceiptExpenseInput["holdBackOn"] = "any_sign",
): Promise<HoldReason | null> {
  const near = (day: unknown) => typeof day === "string" && Math.abs(daysBetween(bill.day, day.slice(0, 10))) <= SAME_BILL_DAYS;

  const { data: expenses, error: expenseError } = await admin
    .from("receipt_expenses")
    .select("id, vendor, expense_date")
    .eq("user_id", userId)
    .eq("total_amount", bill.total);
  if (expenseError) throw fail("expense duplicate check", expenseError as DbError);
  const others = ((expenses as Row[] | null) ?? []).filter((r) => r.id !== bill.expenseId);
  if (others.some((r) => String(r.expense_date ?? "").slice(0, 10) === bill.day)) return { kind: "same_day", text: SAME_DAY_TEXT };
  if (holdBackOn === "same_bill") return null;

  const { data: recurring, error: recurringError } = await admin
    .from("recurring_expenses")
    .select("name, amount, end_date")
    .eq("user_id", userId)
    .eq("is_active", true);
  if (recurringError) throw fail("recurring check", recurringError as DbError);
  const active = ((recurring as Row[] | null) ?? []).filter((r) => r.end_date == null || String(r.end_date) >= bill.day);
  const billWords = distinctiveWords(bill.key);
  if (
    active.some(
      (r) => vendorKey(String(r.name ?? "")) === bill.key || [...distinctiveWords(String(r.name ?? ""))].some((w) => billWords.has(w)),
    )
  ) {
    // Any amount: a price change on a recurring bill is still that bill.
    return { kind: "recurring", text: "a recurring expense for this vendor" };
  }
  if (active.some((r) => Math.abs(Number(r.amount) - bill.total) <= 0.010001)) {
    return { kind: "recurring", text: "a recurring expense for the same amount" };
  }

  for (const r of others) {
    if (vendorKey(String(r.vendor ?? "")) === bill.key && near(r.expense_date)) {
      const day = shortDay(String(r.expense_date ?? "").slice(0, 10));
      return {
        kind: "vendor_expense",
        text: `an expense from this vendor for the same amount${day ? `, dated ${day}` : ""}`,
      };
    }
  }

  const { data: receipts, error: receiptError } = await admin
    .from("mail_receipts")
    .select("id, mail_message_id, vendor_key, receipt_date, created_at")
    .eq("user_id", userId)
    .eq("total", bill.total);
  if (receiptError) throw fail("mail_receipts duplicate check", receiptError as DbError);
  for (const r of (receipts as Row[] | null) ?? []) {
    if (r.id === bill.receiptId || r.mail_message_id === bill.messageId) continue;
    if (r.vendor_key !== bill.key) continue;
    const created = typeof r.created_at === "string" ? atlanticISODate(new Date(Date.parse(r.created_at))) : null;
    const day = r.receipt_date ?? created;
    if (near(day)) {
      // When it came in: the day its email was read, else its printed date.
      const shown = shortDay(created ?? String(r.receipt_date));
      return { kind: "vendor_receipt", text: `a receipt from this vendor for the same amount${shown ? ` on ${shown}` : ""}` };
    }
  }
  return null;
}

export interface ReceiptExpenseInput {
  admin: SupabaseClient;
  userId: string;
  graph: ApplyReceiptInput["graph"];
  /** The Outlook token for the attachment; null makes the expense without it. */
  accessToken: () => Promise<string | null>;
  /** The receipt's email (user-scoped): its Graph id makes the expense id and the ledger key. */
  message: Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">;
  /** The stored mail_receipts row; its category_key is the expense's category. */
  receipt: Row;
  /**
   * Which signs that the bill may already be in AR hold the expense back.
   * "any_sign" (the assistant's or a vendor rule's decision): any of them.
   * "same_bill" (Andrew's own "Business"): only an expense already in AR on
   * the same day with the same total, a true duplicate; for a recurring entry
   * or the same vendor and total within 35 days his answer wins.
   */
  holdBackOn: "any_sign" | "same_bill";
}

export type ReceiptExpenseStatus =
  /** The expense was inserted now. */
  | "made"
  /** The expense was already there (an earlier run or answer). */
  | "exists"
  /** Recorded earlier and gone now: Andrew undid it. Left undone. */
  | "undone"
  /** The stored row has no total or no category. */
  | "incomplete"
  /** The bill may already be in AR (see holdBackOn): no expense. */
  | "held";

/**
 * The expense for a business receipt, one per email: deterministic id
 * (`expense`/0 from the Graph id), HST only as printed, notes "From email",
 * never source or statement_line_id, the attachment in the receipts bucket,
 * re-read after the insert, recorded under the part "expense" so it undoes
 * alone, and linked back onto mail_receipts.expense_id. Used by applyReceipt
 * and by Andrew's answer to a receipt question (receipt-answer.ts).
 */
export async function createReceiptExpense(
  input: ReceiptExpenseInput,
): Promise<{ status: ReceiptExpenseStatus; expenseId: string; reason?: HoldReason }> {
  const { admin, userId, message, receipt: mr } = input;
  const expenseId = deterministicId(message.graph_id, "expense", 0);
  const receivedDay = atlanticISODate(new Date(Date.parse(message.received_at)));
  let status: ReceiptExpenseStatus = "exists";

  const expenseRecorded = await partRecorded(admin, userId, message.graph_id, "expense");
  let expense = await readOne(admin, "expense read", "receipt_expenses", userId, { id: expenseId });
  if (!expense) {
    // Recorded on an earlier run and gone now: Andrew undid it. Leave it undone.
    if (expenseRecorded) return { status: "undone", expenseId };
    const storedTotal = Number(mr.total);
    if (!(storedTotal > 0) || !mr.category_key) return { status: "incomplete", expenseId };
    const storedTax = mr.hst == null ? null : Number(mr.hst);
    const storedDay = usableReceiptDate(mr.receipt_date, receivedDay) ?? receivedDay;
    const storedKey = String(mr.vendor_key);
    const bill = { key: storedKey, total: storedTotal, day: storedDay, messageId: message.id, receiptId: String(mr.id), expenseId };
    const reason = await mayAlreadyBeInAR(admin, userId, bill, input.holdBackOn);
    if (reason) return { status: "held", expenseId, reason };

    const path = await storeReceipt(input, String(mr.vendor ?? ""), expenseId);
    const row = receiptExpenseRow({
      id: expenseId,
      user_id: userId,
      vendor: String(mr.vendor),
      expense_date: storedDay,
      total_amount: storedTotal,
      tax_amount: storedTax,
      category_key: String(mr.category_key),
      notes: "From email",
    });
    if (path) row.receipt_path = path;
    const { data, error } = await admin.from("receipt_expenses").insert(row).select("*").single();
    if (error && !isUniqueViolation(error as DbError)) throw fail("expense insert", error as DbError);
    // Re-read: a statement-line trigger may have changed the row on insert.
    expense = (await readOne(admin, "expense read", "receipt_expenses", userId, { id: expenseId })) ?? (data as Row | null);
    if (!expense) throw fail("expense read", null);
    status = "made";
  }

  if (!expenseRecorded) {
    await recordAssistantWrites(admin, userId, message.graph_id, "expense", [
      { table: "receipt_expenses", rowId: expenseId, action: "insert", before: null, after: expense },
    ]);
  }

  const filedNow = typeof expense.receipt_path === "string" && expense.receipt_path !== "" && !mr.filed_at;
  if (mr.expense_id !== expenseId || filedNow) {
    const patch: Row = { expense_id: expenseId };
    if (filedNow) patch.filed_at = new Date().toISOString();
    const { error } = await admin.from("mail_receipts").update(patch).eq("id", String(mr.id)).eq("user_id", userId);
    if (error) throw fail("mail_receipts link", error as DbError);
  }
  return { status, expenseId };
}

export async function applyReceipt(input: ApplyReceiptInput): Promise<void> {
  const { admin, userId, message, receipt } = input;

  // ── Read what the email printed, and settle the decision ──
  let decision = input.decision;
  const total = parseAmount(receipt.total);
  if (total === null) decision = "ask";
  let tax: number | null = null;
  if (receipt.hst !== null) {
    tax = parseAmount(receipt.hst, true);
    if (tax === null) decision = "ask";
  }
  if (tax !== null && total !== null && tax > total) {
    tax = null;
    decision = "ask";
  }
  const key = vendorKey(receipt.vendor);
  const receivedDay = atlanticISODate(new Date(Date.parse(message.received_at)));
  const receiptDate = usableReceiptDate(receipt.receiptDate, receivedDay);
  const day = receiptDate ?? receivedDay;

  // A bill a recurring expense certainly counts already: business, filed, no
  // expense and no question (a category is then not needed).
  const recurringId =
    decision === "business" && total !== null
      ? await certainRecurringMatch(admin, userId, { vendor: receipt.vendor, total, day })
      : null;
  if (decision === "business" && !receipt.categoryKey && !recurringId) decision = "ask";

  // ── mail_receipts ──
  const receiptId = deterministicId(message.graph_id, "receipt", 0);
  const expenseId = deterministicId(message.graph_id, "expense", 0);
  let mr = await readOne(admin, "mail_receipts read", "mail_receipts", userId, { mail_message_id: message.id });
  // A bill that may already be in AR (by hand, a statement, a recurring entry
  // or another email) is Andrew's to answer: an expense would double it.
  if (
    !mr &&
    decision === "business" &&
    !recurringId &&
    total !== null &&
    (await mayAlreadyBeInAR(admin, userId, { key, total, day, messageId: message.id, receiptId, expenseId })) !== null
  ) {
    decision = "ask";
  }

  if (!mr) {
    const { data, error } = await admin
      .from("mail_receipts")
      .insert({
        id: receiptId,
        user_id: userId,
        mail_message_id: message.id,
        vendor: receipt.vendor,
        vendor_key: key,
        total: total ?? 0,
        hst: tax,
        receipt_date: receiptDate,
        category_key: receipt.categoryKey,
        quote: receipt.quote,
        decision,
        decided_by: input.decidedBy,
      })
      .select("*")
      .single();
    if (error && !isUniqueViolation(error as DbError)) throw fail("mail_receipts insert", error as DbError);
    mr = (data as Row | null) ?? (await readOne(admin, "mail_receipts read", "mail_receipts", userId, { mail_message_id: message.id }));
  }
  if (!mr) throw fail("mail_receipts read", null);
  if (!(await partRecorded(admin, userId, message.graph_id, "receipt"))) {
    await recordAssistantWrites(admin, userId, message.graph_id, "receipt", [
      { table: "mail_receipts", rowId: String(mr.id), action: "insert", before: null, after: mr },
    ]);
  }

  // ── the expense (only for what the stored row decided) ──
  if (mr.decision !== "business") return;

  // Counted already by a recurring expense: filed, never an expense.
  if (recurringId && !mr.expense_id) {
    await fileCountedReceipt({
      admin,
      userId,
      graph: input.graph,
      accessToken: async () => input.accessToken,
      message,
      receipt: mr,
      countedIn: "recurring",
      recurringExpenseId: recurringId,
    });
    return;
  }

  const made = await createReceiptExpense({
    admin,
    userId,
    graph: input.graph,
    accessToken: async () => input.accessToken,
    message,
    receipt: mr,
    holdBackOn: "any_sign",
  });
  if (made.status === "held") {
    // Only a decision the assistant or a vendor rule made: never Andrew's own answer.
    const { error } = await admin
      .from("mail_receipts")
      .update({ decision: "ask", decided_by: "assistant" })
      .eq("id", String(mr.id))
      .eq("user_id", userId)
      .eq("decision", "business")
      .in("decided_by", ["assistant", "vendor_rule"]);
    if (error) throw fail("mail_receipts ask", error as DbError);
  }
}
