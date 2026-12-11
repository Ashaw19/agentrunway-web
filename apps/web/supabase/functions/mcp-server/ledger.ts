/**
 * The connector's writes on AI activity (ai_run_writes, migration 00182).
 *
 * What Claude or Duet changes through a connector tool is recorded the way
 * Flight Crew's changes are: the rows before and after, under one tool call,
 * shown on AI activity "from the connector" with Undo. The capture is the
 * shared one (core lib/ai-write-capture.ts); this file supplies the running
 * tool call and collects the rows, which index.ts saves with the service role
 * before it answers (authenticated users can only read the ledger).
 *
 * One HTTP request carries one JSON-RPC message, so at most one tool call
 * runs per ledger: `begin` names it, `end` closes it and hands back its rows.
 * Writes outside a tool call (the usage log) pass through unrecorded.
 *
 * Database functions that write (the pipeline's promote, advance and lost
 * steps, statement imports) are recorded from the rows they name, read before
 * and after. Undo isn't offered for those: undo puts row images back, not a
 * function's other steps (a promote also adds a pipeline row).
 */
import {
  createCaptureFetch,
  type AiRunWriteInsert,
  type RpcCaptureSpec,
  type WriteCaptureContext,
} from "../_shared/core/lib/ai-write-capture.ts";

type Row = Record<string, unknown>;

/** Most rows saved for one tool call (a bulk confirm stays one step). */
export const MAX_LEDGER_ROWS_PER_CALL = 500;

/** Longest the answer waits for its AI activity rows to save. */
export const LEDGER_SAVE_TIMEOUT_MS = 3000;

export const TOO_MANY_NOTE =
  "Too many records changed in this one step to undo them all here, so undo isn't offered.";

export const PIPELINE_STEP_NOTE =
  "Undo isn't offered for this step: it also changed linked records in the same step. Change it back on the Pipeline page.";

export const STATEMENT_STEP_NOTE =
  "Statement lines are put back on Expenses → Imports, not with Undo: \"Back to review\" sends a line back and removes the expense it added.";

const ids = (...values: unknown[]) => values.filter((v) => typeof v === "string" && v.length > 0);
const lineIds = (list: unknown) =>
  Array.isArray(list) ? ids(...list.map((x) => (x && typeof x === "object" ? (x as Row).id : null))) : [];

const OPPORTUNITY_TABLE: Readonly<Record<string, string>> = {
  listing_appointment: "listing_appointments",
  referral: "referral_opportunities",
  buyer_prospect: "pipeline_deals",
};

/** The database functions connector tools call to write, and the rows each changes. */
export const CONNECTOR_RPC_WRITES: Readonly<Record<string, RpcCaptureSpec>> = {
  fn_promote_listing_appointment: { table: () => "listing_appointments", ids: (a) => ids(a.p_listing_id), note: PIPELINE_STEP_NOTE },
  fn_promote_referral: { table: () => "referral_opportunities", ids: (a) => ids(a.p_referral_id), note: PIPELINE_STEP_NOTE },
  fn_advance_buyer_stage: { table: () => "pipeline_deals", ids: (a) => ids(a.p_deal_id), note: PIPELINE_STEP_NOTE },
  fn_mark_opportunity_lost: {
    table: (a) =>
      typeof a.p_source === "string" && Object.prototype.hasOwnProperty.call(OPPORTUNITY_TABLE, a.p_source)
        ? OPPORTUNITY_TABLE[a.p_source]
        : null,
    ids: (a) => ids(a.p_id),
    note: PIPELINE_STEP_NOTE,
  },
  fn_match_statement_line: { table: () => "statement_lines", ids: (a) => ids(a.p_line_id), note: STATEMENT_STEP_NOTE },
  fn_set_statement_line_flags: { table: () => "statement_lines", ids: (a) => lineIds(a.p_updates), note: STATEMENT_STEP_NOTE },
  fn_confirm_statement_lines: { table: () => "statement_lines", ids: (a) => lineIds(a.p_lines), note: STATEMENT_STEP_NOTE },
};

export interface ConnectorLedger {
  /** The Supabase client's fetch: records writes while a tool call runs. */
  fetch: typeof fetch;
  /** A tool call starts (its writes are recorded from here). */
  begin: (userId: string, toolName: string) => void;
  /** The tool call ended: its rows, and recording stops. */
  end: () => AiRunWriteInsert[];
}

export function createConnectorLedger(opts: { base?: typeof fetch; newId?: () => string } = {}): ConnectorLedger {
  let ctx: WriteCaptureContext | undefined;
  let rows: AiRunWriteInsert[] = [];
  let truncated = false;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const fetchFn = createCaptureFetch({
    getContext: () => ctx,
    record: (r) => {
      const room = MAX_LEDGER_ROWS_PER_CALL - rows.length;
      if (r.length > room) truncated = true;
      if (room > 0) rows.push(...r.slice(0, room));
    },
    runIdFor: () => null,
    base: opts.base,
    rpcCapture: CONNECTOR_RPC_WRITES,
  });
  return {
    fetch: fetchFn,
    begin: (userId, toolName) => {
      rows = [];
      truncated = false;
      ctx = { userId, toolName: toolName.slice(0, 80), toolCallId: newId(), requestId: null, source: "mcp", seq: 0 };
    },
    end: () => {
      ctx = undefined;
      // Past the cap only part of the call is on the record: Undo would put
      // back part of it, so it isn't offered for any of it.
      const out = truncated
        ? rows.map((r) => ({ ...r, irreversible_reason: r.irreversible_reason ?? TOO_MANY_NOTE }))
        : rows;
      rows = [];
      truncated = false;
      return out;
    },
  };
}

/** Anything with Supabase's insert shape (the service-role client). */
interface LedgerWriter {
  from: (table: "ai_run_writes") => {
    insert: (rows: AiRunWriteInsert[]) => PromiseLike<{ error: { code?: string; message?: string } | null }>;
  };
}

/** Save a tool call's rows. Never throws: a failed save is logged, not the tool's problem. */
export async function saveLedgerRows(writer: LedgerWriter | null, rows: AiRunWriteInsert[]): Promise<void> {
  if (rows.length === 0) return;
  if (!writer) {
    console.warn("[mcp-server] ai_run_writes not saved: no service role key");
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ error: { code?: string; message?: string } }>((resolve) => {
      timer = setTimeout(() => resolve({ error: { code: "timeout", message: "save took too long" } }), LEDGER_SAVE_TIMEOUT_MS);
    });
    const { error } = await Promise.race([writer.from("ai_run_writes").insert(rows), timeout]);
    if (error) console.warn("[mcp-server] ai_run_writes insert failed:", error.code ?? "", error.message ?? "");
  } catch (err) {
    console.warn("[mcp-server] ai_run_writes insert threw:", err instanceof Error ? err.name : "unknown");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
