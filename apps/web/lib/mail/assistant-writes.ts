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
  table: "deal_documents" | "deal_files" | "work_contacts" | "deal_parties" | "assistant_flags" | "deal_conditions";
  rowId: string;
  action: "insert" | "update";
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
};

const RUN_WINDOW_MS = 10 * 60 * 1000;
const TOOL_CALL_ID_MAX = 120;

export type AssistantWritePart = "documents" | "people" | "flags" | "reading";

const PART_TABLES: Record<AssistantWritePart, readonly AssistantWrite["table"][]> = {
  documents: ["deal_documents", "deal_files"],
  people: ["work_contacts", "deal_parties"],
  flags: ["assistant_flags"],
  reading: ["deal_documents", "deal_conditions", "assistant_flags"],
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

/** The user's latest mail-understanding run in the last 10 minutes, or null. */
async function latestUnderstandingRun(admin: SupabaseClient, userId: string): Promise<string | null> {
  try {
    const since = new Date(Date.now() - RUN_WINDOW_MS).toISOString();
    const { data } = await admin
      .from("ai_runs")
      .select("id")
      .eq("user_id", userId)
      .eq("feature", "mail-understanding")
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
): Promise<void> {
  try {
    const allowed = PART_TABLES[part] ?? [];
    writes = writes.filter((w) => {
      if (allowed.includes(w.table)) return true;
      console.warn(`[assistant-writes] skipped a ${w.table} write recorded under part "${part}"`);
      return false;
    });
    if (writes.length === 0) return;
    const aiRunId = await latestUnderstandingRun(admin, userId);
    const rows: Array<Omit<AiRunWrite, "id" | "created_at" | "undone_at">> = writes.map((w, seq) => ({
      user_id: userId,
      ai_run_id: aiRunId,
      request_id: null,
      tool_call_id: assistantToolCallId(messageGraphId, part),
      tool_name: "emailAssistant",
      source: "other",
      seq,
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
