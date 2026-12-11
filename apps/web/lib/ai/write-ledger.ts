/**
 * AI write ledger: one `ai_run_writes` row per row a Flight Crew tool wrote
 * (migration 00182), with the row before and after, so the agent can see
 * what changed and undo it (packages/core/lib/ai-undo.ts).
 *
 * How it captures without touching each tool:
 *   - `withWriteLedger(tools, ...)` runs every tool's `execute` inside an
 *     AsyncLocalStorage context naming the tool call.
 *   - `ledgerFetch` is the Supabase client's fetch (lib/supabase/server.ts,
 *     request-user.ts take it as an option). Outside a tool context it is a
 *     plain pass-through. Inside one, it records each PostgREST write with
 *     the rows before and after: the capture itself is shared with the
 *     Claude connector and lives in core lib/ai-write-capture.ts (what it
 *     reads, what it alters, when a write is marked irreversible).
 *   - This file supplies the tool context, writes the ledger rows with the
 *     service role in the background, and ties them to the chat's ai_runs row.
 *
 * Not captured: RPC calls (fn_delete_clients and friends), Storage, and
 * writes made through the service-role client. A tool whose write is an RPC
 * can read the rows it touches before and after and hand them to
 * recordToolRpcWrites (statement imports' confirm and match do). AI-written message text in
 * draft tables is stored as a length and hash (redactRow).
 *
 * Capture never changes what the caller sees or blocks the reply: every
 * capture step is guarded, and the ledger insert runs in the background.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolSet } from "ai";
import {
  createCaptureFetch,
  rpcWriteRows,
  type AiRunWriteInsert,
  type RpcWriteEntry,
  type WriteCaptureContext,
} from "@agent-runway/core/lib/ai-write-capture";
import type { AiWriteSource } from "@agent-runway/core/types/database";
import { createAdminClient } from "@/lib/supabase/admin";
import { errorClass, latestRunIdForRequest, runInBackground } from "./run-ledger";

export {
  LEDGER_KEY_ALIAS,
  MAX_CAPTURED_ROWS,
  MAX_REFERENCE_CHECKS,
  planWrite,
  type AiRunWriteInsert,
  type RpcWriteEntry,
} from "@agent-runway/core/lib/ai-write-capture";

export type ToolWriteContext = WriteCaptureContext;

const toolContext = new AsyncLocalStorage<ToolWriteContext>();

/** The tool call running now, if any (for tests and diagnostics). */
export function currentToolWriteContext(): ToolWriteContext | undefined {
  return toolContext.getStore();
}

// ── Recording ───────────────────────────────────────────────────────────────

async function insertWrites(rows: AiRunWriteInsert[]): Promise<void> {
  try {
    const admin = createAdminClient();
    const { error } = await admin.from("ai_run_writes").insert(rows);
    if (error) console.warn("[ai-ledger] ai_run_writes insert failed:", error.code ?? "", error.message);
  } catch (err) {
    if (process.env.NODE_ENV === "production") console.warn("[ai-ledger] ai_run_writes insert threw:", errorClass(err));
  }
}

let recordWrites: (rows: AiRunWriteInsert[]) => void = (rows) => runInBackground(() => insertWrites(rows));

/** Swapped in tests to capture rows instead of writing them. */
export function setAIWriteRecorderForTests(fn: ((rows: AiRunWriteInsert[]) => void) | null): void {
  recordWrites = fn ?? ((rows) => runInBackground(() => insertWrites(rows)));
}

function record(rows: AiRunWriteInsert[]): void {
  if (rows.length === 0) return;
  try {
    recordWrites(rows);
  } catch {
    // never reaches the tool
  }
}

// ── Writes made through an RPC ──────────────────────────────────────────────

/**
 * Rows a tool changed through an RPC function, which the ledger fetch can't
 * see inside: the tool reads them before and after the call and hands them
 * here. They are recorded under the running tool call as one step, each
 * marked irreversible with `irreversible`: undo replays row images, not an
 * RPC's own logic, so it isn't offered. Outside a tool call this does
 * nothing. More than MAX_CAPTURED_ROWS rows are recorded without images.
 */
export function recordToolRpcWrites(entries: readonly RpcWriteEntry[], irreversible: string): void {
  const ctx = toolContext.getStore();
  if (!ctx || entries.length === 0) return;
  try {
    const seq = ctx.seq;
    ctx.seq += 1;
    record(rpcWriteRows(ctx, seq, latestRunIdForRequest(ctx.requestId), entries, irreversible));
  } catch {
    // capture only
  }
}

// ── Tool wrapping ───────────────────────────────────────────────────────────

/**
 * The same tools, each run inside a ledger context so the writes it makes
 * through a `ledgerFetch` client are recorded under its tool call.
 */
export function withWriteLedger(
  tools: ToolSet,
  opts: { userId: string; requestId?: string | null; source: AiWriteSource },
): ToolSet {
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const execute = (t as { execute?: unknown }).execute;
    if (typeof execute !== "function") {
      out[name] = t;
      continue;
    }
    const run = execute as (input: unknown, options: unknown) => unknown;
    out[name] = {
      ...t,
      execute: (input: unknown, options: unknown) => {
        const toolCallId =
          (options as { toolCallId?: unknown } | undefined)?.toolCallId;
        const ctx: ToolWriteContext = {
          userId: opts.userId,
          toolName: name,
          toolCallId: typeof toolCallId === "string" && toolCallId ? toolCallId.slice(0, 120) : crypto.randomUUID(),
          requestId: opts.requestId ?? null,
          source: opts.source,
          seq: 0,
        };
        return toolContext.run(ctx, () => run(input, options));
      },
    } as ToolSet[string];
  }
  return out;
}
// ── The ledger fetch ────────────────────────────────────────────────────────

/**
 * A fetch for the Supabase client that records the writes a Flight Crew
 * tool makes (core lib/ai-write-capture.ts). `base` defaults to the global
 * fetch, looked up at call time.
 */
export function createLedgerFetch(base?: typeof fetch): typeof fetch {
  return createCaptureFetch({
    getContext: () => toolContext.getStore(),
    record,
    runIdFor: (ctx) => latestRunIdForRequest(ctx.requestId),
    base,
  });
}

/** The ledger fetch over the global fetch. */
export const ledgerFetch: typeof fetch = createLedgerFetch();
