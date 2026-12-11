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
 * An expense is not inserted when the user already has one with the same date,
 * total and vendor key (entered by hand or from a statement). HST is only the
 * printed figure, never computed. Logs carry ids and error codes only, never
 * vendor names, quotes or amounts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import { receiptExpenseRow } from "@agent-runway/core/lib/write-rows";
import type { MailAttachmentMeta } from "@agent-runway/core/types/database";
import { vendorKey } from "./apply-plan";
import { deterministicId, type ApplyReceiptInput } from "./apply-message";
import { partRecorded, recordAssistantWrites } from "./assistant-writes";

type Row = Record<string, unknown>;
type DbError = { code?: string; message?: string } | null;

const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
const EXT_BY_TYPE: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/webp": "webp",
};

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

function isAlreadyStored(err: { message?: string; statusCode?: string | number; status?: number }): boolean {
  const text = `${err.message ?? ""}`.toLowerCase();
  return String(err.statusCode ?? err.status ?? "") === "409" || text.includes("already exists") || text.includes("duplicate");
}

function mimeOf(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

/** The first non-inline PDF or image of at most 10 MB, or null. */
function pickAttachment(list: MailAttachmentMeta[] | null | undefined): MailAttachmentMeta | null {
  for (const a of list ?? []) {
    if (a.isInline) continue;
    if (!EXT_BY_TYPE[mimeOf(a.contentType ?? "")]) continue;
    if (!(a.size <= MAX_RECEIPT_BYTES)) continue;
    return a;
  }
  return null;
}

async function readOne(admin: SupabaseClient, step: string, table: string, userId: string, match: Record<string, string>): Promise<Row | null> {
  let q = admin.from(table).select("*").eq("user_id", userId);
  for (const [k, v] of Object.entries(match)) q = q.eq(k, v);
  const { data, error } = await q.maybeSingle();
  if (error) throw fail(step, error as DbError);
  return (data as Row | null) ?? null;
}

/** Stores the receipt attachment; returns its path, or null on any failure (logged without content). */
async function storeAttachment(input: ApplyReceiptInput, expenseId: string): Promise<string | null> {
  const att = pickAttachment(input.message.attachments);
  if (!att) return null;
  const type = mimeOf(att.contentType);
  const path = `${input.userId}/${expenseId}.${EXT_BY_TYPE[type]}`;
  try {
    const { bytes } = await input.graph.getAttachmentBytes(input.accessToken, input.message.graph_id, att.id);
    if (bytes.length > MAX_RECEIPT_BYTES) return null;
    const { error } = await input.admin.storage
      .from("receipts")
      .upload(path, bytes, { contentType: type, cacheControl: "3600", upsert: false });
    if (error && !isAlreadyStored(error as { message?: string; statusCode?: string | number })) {
      console.warn(`[apply-receipt] upload failed for ${input.message.id}: ${(error as { statusCode?: string | number }).statusCode ?? "refused"}`);
      return null;
    }
    return path;
  } catch (err) {
    console.warn(`[apply-receipt] attachment not stored for ${input.message.id}: ${err instanceof Error ? err.name : "unknown"}`);
    return null;
  }
}

/** True when an active recurring expense (not ended by the receipt's day) has this vendor key as its name. */
async function hasActiveRecurring(admin: SupabaseClient, userId: string, key: string, day: string): Promise<boolean> {
  const { data, error } = await admin.from("recurring_expenses").select("name, end_date").eq("user_id", userId).eq("is_active", true);
  if (error) throw fail("recurring check", error as DbError);
  return ((data as Row[] | null) ?? []).some((r) => (r.end_date == null || String(r.end_date) >= day) && vendorKey(String(r.name ?? "")) === key);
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
  if (decision === "business" && !receipt.categoryKey) decision = "ask";

  const key = vendorKey(receipt.vendor);
  const day = receipt.receiptDate ?? atlanticISODate(new Date(Date.parse(message.received_at)));

  // ── mail_receipts ──
  const receiptId = deterministicId(message.graph_id, "receipt", 0);
  let mr = await readOne(admin, "mail_receipts read", "mail_receipts", userId, { mail_message_id: message.id });
  // A bill from a vendor Andrew already has a recurring expense for is his to
  // answer, whatever the amount: the recurring entry would double it.
  if (!mr && decision === "business" && (await hasActiveRecurring(admin, userId, key, day))) decision = "ask";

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
        receipt_date: receipt.receiptDate,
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
  const expenseId = deterministicId(message.graph_id, "expense", 0);

  let expense = await readOne(admin, "expense read", "receipt_expenses", userId, { id: expenseId });
  if (!expense) {
    const storedTotal = Number(mr.total);
    if (!(storedTotal > 0) || !mr.category_key) return;
    const storedTax = mr.hst == null ? null : Number(mr.hst);
    const storedDay = (mr.receipt_date as string | null) ?? day;
    const storedKey = String(mr.vendor_key);
    const { data: same, error: dupError } = await admin
      .from("receipt_expenses")
      .select("id, vendor")
      .eq("user_id", userId)
      .eq("expense_date", storedDay)
      .eq("total_amount", storedTotal);
    if (dupError) throw fail("expense duplicate check", dupError as DbError);
    const duplicate = ((same as Row[] | null) ?? []).some((r) => r.id !== expenseId && vendorKey(String(r.vendor ?? "")) === storedKey);
    if (duplicate) return;

    const path = await storeAttachment(input, expenseId);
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
  }

  if (!(await partRecorded(admin, userId, message.graph_id, "expense"))) {
    await recordAssistantWrites(admin, userId, message.graph_id, "expense", [
      { table: "receipt_expenses", rowId: expenseId, action: "insert", before: null, after: expense },
    ]);
  }

  if (mr.expense_id !== expenseId) {
    const { error } = await admin.from("mail_receipts").update({ expense_id: expenseId }).eq("id", String(mr.id)).eq("user_id", userId);
    if (error) throw fail("mail_receipts link", error as DbError);
  }
}
