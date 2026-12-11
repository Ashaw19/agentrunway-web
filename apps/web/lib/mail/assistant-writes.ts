/**
 * The email assistant's writes in the AI activity ledger (ai_run_writes), so
 * Andrew can see what it filed, flagged and linked. Same row shape as
 * lib/ai/write-ledger.ts: source "other", tool_name "emailAssistant",
 * tool_call_id = assistantToolCallId (the Graph message id plus the part, so
 * documents, people and flags undo separately; the document reader passes
 * "doc:<document id>" with the part "reading"). Filed documents and flags are not
 * undoable (UNDO_EXCLUDED), so those rows carry the reason. Never throws.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { UNDO_EXCLUDED, redactRow } from "@agent-runway/core/lib/ai-activity";
import type { AiRunWrite } from "@agent-runway/core/types/database";

export type AssistantWrite = {
  table:
    | "deal_documents" | "deal_files" | "work_contacts" | "deal_parties" | "assistant_flags" | "deal_conditions"
    | "clients" | "contact_activities" | "client_notes" | "contact_tasks" | "pipeline_deals" | "transactions"
    | "mail_receipts" | "vendor_rules" | "receipt_expenses" | "filed_receipts";
  rowId: string;
  action: "insert" | "update";
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
};

const RUN_WINDOW_MS = 10 * 60 * 1000;
const TOOL_CALL_ID_MAX = 120;

export type AssistantWritePart = "documents" | "people" | "flags" | "reading" | "client" | "timeline" | "memory" | "deal" | "receipt" | "expense";

const PART_TABLES: Record<AssistantWritePart, readonly AssistantWrite["table"][]> = {
  documents: ["deal_documents", "deal_files"],
  people: ["work_contacts", "deal_parties"],
  flags: ["assistant_flags"],
  reading: ["deal_documents", "deal_conditions", "assistant_flags"],
  client: ["clients"],
  timeline: ["contact_activities", "clients"],
  memory: ["client_notes", "contact_tasks"],
  deal: ["pipeline_deals", "transactions"],
  receipt: ["mail_receipts", "vendor_rules", "filed_receipts"],
  // Its own part so an automatic expense undoes alone: actionUndoBlocker refuses
  // a whole action when any write in it is irreversible (mail_receipts).
  expense: ["receipt_expenses"],
};

/**
 * Undo works per tool_call_id, so each kind of write gets its own. `<id>:<part>`
 * when it fits in 120 characters, else `m:<sha256 of the id, 40 hex>:<part>`
 * (truncating would merge messages whose long ids share a prefix).
 */
export function assistantToolCallId(messageGraphId: string, part: AssistantWritePart): string {
  const plain = `${messageGraphId}:${part}`;
  if (plain.length <= TOOL_CALL_ID_MAX) return plain;
  return `m:${createHash("sha256").update(messageGraphId).digest("hex").slice(0, 40)}:${part}`;
}

/**
 * The ai_runs feature each part's writes belong to: the document reader's
 * own run for "reading", the mail-understanding run for the rest.
 */
const PART_FEATURE: Record<AssistantWritePart, string> = {
  documents: "mail-understanding",
  people: "mail-understanding",
  flags: "mail-understanding",
  reading: "deal-document-reading",
  client: "mail-understanding",
  timeline: "mail-understanding",
  memory: "mail-understanding",
  deal: "mail-understanding",
  receipt: "mail-understanding",
  expense: "mail-understanding",
};

/** The user's latest run of `feature` in the last 10 minutes, or null. */
async function latestRun(admin: SupabaseClient, userId: string, feature: string): Promise<string | null> {
  try {
    const since = new Date(Date.now() - RUN_WINDOW_MS).toISOString();
    const { data } = await admin
      .from("ai_runs")
      .select("id")
      .eq("user_id", userId)
      .eq("feature", feature)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(1);
    const id = (data as Array<{ id: string }> | null)?.[0]?.id;
    return id ?? null;
  } catch {
    return null;
  }
}

export async function recordAssistantWrites(
  admin: SupabaseClient,
  userId: string,
  messageGraphId: string,
  part: AssistantWritePart,
  writes: AssistantWrite[],
  /** seq of the first write: more than 0 when adding to a part recorded earlier. */
  firstSeq = 0,
): Promise<void> {
  try {
    const allowed = PART_TABLES[part] ?? [];
    writes = writes.filter((w) => {
      if (allowed.includes(w.table)) return true;
      console.warn(`[assistant-writes] skipped a ${w.table} write recorded under part "${part}"`);
      return false;
    });
    if (writes.length === 0) return;
    const aiRunId = await latestRun(admin, userId, PART_FEATURE[part] ?? "mail-understanding");
    const rows: Array<Omit<AiRunWrite, "id" | "created_at" | "undone_at">> = writes.map((w, seq) => ({
      user_id: userId,
      ai_run_id: aiRunId,
      request_id: null,
      tool_call_id: assistantToolCallId(messageGraphId, part),
      tool_name: "emailAssistant",
      source: "other",
      seq: firstSeq + seq,
      table_name: w.table,
      row_id: String(w.rowId).slice(0, 100),
      action: w.action,
      before_image: redactRow(w.table, w.before),
      after_image: redactRow(w.table, w.after),
      outcome: "ok",
      error_class: null,
      irreversible_reason: UNDO_EXCLUDED[w.table]?.slice(0, 300) ?? null,
    }));
    const { error } = await admin.from("ai_run_writes").insert(rows);
    if (error) console.warn("[assistant-writes] ai_run_writes insert failed:", error.code ?? "", error.message);
  } catch (err) {
    console.warn("[assistant-writes] ai_run_writes insert threw:", err instanceof Error ? err.name : "unknown");
  }
}

/**
 * True when the ledger already holds a row for this email's part, undone or
 * not (an undone part must not be applied again on a retry). Never throws: on
 * an error it returns false and logs a short warning with no email content.
 */
export async function partRecorded(
  admin: SupabaseClient,
  userId: string,
  messageGraphId: string,
  part: AssistantWritePart,
): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from("ai_run_writes")
      .select("id")
      .eq("user_id", userId)
      .eq("tool_call_id", assistantToolCallId(messageGraphId, part))
      .limit(1);
    if (error) {
      console.warn("[assistant-writes] ledger check failed:", error.code ?? "", error.message);
      return false;
    }
    return Array.isArray(data) && data.length > 0;
  } catch (err) {
    console.warn("[assistant-writes] ledger check threw:", err instanceof Error ? err.name : "unknown");
    return false;
  }
}
