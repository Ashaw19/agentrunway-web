/**
 * The connector bridge: Flight Crew's tools for Claude and Duet.
 *
 * The Claude connector (the mcp-server Edge Function) has its own tools; every
 * other thing Agent Runway's AI can do lives here, in Flight Crew's tool code
 * (createAgentTools, with the email assistant's tools). The connector lists
 * these beside its own and forwards their calls to POST /api/connector/tools,
 * which runs them through this file for the signed-in user. One copy of each
 * tool, so a new Flight Crew tool reaches Duet with no extra work.
 *
 * - Arguments are checked against the tool's own schema before it runs.
 * - Writes are recorded on AI activity ("from the connector"): the route
 *   gives the tools a ledgerFetch client and wraps them in withWriteLedger.
 * - undoAIChange runs only on the card the in-app approval would show
 *   (undoApprovalCard): the change is looked up in the ledger, not taken
 *   from the model's words.
 * - Nothing here sends email; Flight Crew has no tool that does.
 */
import { asSchema, type ToolSet } from "ai";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAgentTools } from "@/lib/ai/tools";
import { undoApprovalCard } from "@/lib/ai/undo-approval";
import type { UndoClient } from "@agent-runway/core/lib/ai-undo";

/** Tools the connector already has natively (same job, its own name). */
export const BRIDGE_EXCLUDED: ReadonlySet<string> = new Set([
  "logMileage",
  "startLogbookPeriod",
  "recordOdometerReading",
  "logbookStatus",
  "recordConsent",
  "withdrawConsent",
  "listConsentLapsing",
  "skipSuggestedClient",
  "snoozeSuggestedClient",
  "stopSuggestingClient",
  "captureNote",
  "getNextUp",
  "listImportReviewLines",
  "draftLineCategories",
  "explainImportLine",
  "matchReceiptToLine",
  "confirmImportLines",
]);

/** Name starts that mark a tool as only reading. */
const READ_PREFIXES = ["search", "get", "list", "explain", "logbookStatus", "compare"];
/** Name starts that mark a tool as removing or reversing something. */
const DESTRUCTIVE_PREFIXES = ["delete", "remove", "archive", "withdraw", "undo"];

export interface BridgeToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive: boolean;
}

export interface BridgeResult {
  text: string;
  isError: boolean;
}

/** Flight Crew's tools for this user, minus the ones the connector has natively. */
export function bridgeToolSet(supabase: SupabaseClient, userId: string): ToolSet {
  const all = createAgentTools(supabase, userId);
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(all)) if (!BRIDGE_EXCLUDED.has(name)) out[name] = t;
  return out;
}

export function isReadOnlyTool(name: string): boolean {
  return READ_PREFIXES.some((p) => name.startsWith(p));
}

export function isDestructiveTool(name: string): boolean {
  return DESTRUCTIVE_PREFIXES.some((p) => name.startsWith(p));
}

/** What the connector lists: name, description, JSON Schema, hints. */
export async function listBridgeTools(tools: ToolSet): Promise<BridgeToolInfo[]> {
  const out: BridgeToolInfo[] = [];
  for (const [name, t] of Object.entries(tools)) {
    const def = t as { description?: string; inputSchema?: unknown; execute?: unknown };
    if (typeof def.execute !== "function" || !def.inputSchema) continue;
    let schema: Record<string, unknown>;
    try {
      schema = { ...((await asSchema(def.inputSchema as Parameters<typeof asSchema>[0]).jsonSchema) as Record<string, unknown>) };
    } catch {
      continue;
    }
    delete schema.$schema;
    if (schema.type !== "object") continue;
    out.push({
      name,
      description: def.description ?? name,
      inputSchema: schema,
      readOnly: isReadOnlyTool(name),
      destructive: isDestructiveTool(name),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** "receiptId: Invalid UUID; decision: Invalid option" from a schema's issues. */
function problemsOf(error: unknown): string {
  const issues = (error as { issues?: Array<{ path?: PropertyKey[]; message?: string }> } | null)?.issues;
  if (Array.isArray(issues) && issues.length) {
    return issues
      .slice(0, 8)
      .map((i) => `${(i.path ?? []).map(String).join(".") || "arguments"}: ${i.message ?? "not valid"}`)
      .join("; ");
  }
  return "the arguments don't match this tool's inputs";
}

function textOf(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === undefined) return "Done.";
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

export interface RunBridgeOptions {
  toolCallId: string;
  /** For undoAIChange's card (the caller's own client). */
  undoClient: UndoClient;
  userId: string;
  /** Swapped in tests. */
  makeUndoCard?: typeof undoApprovalCard;
}

/** Run one bridged tool: arguments checked, errors as plain text, never thrown. */
export async function runBridgeTool(tools: ToolSet, name: string, args: unknown, opts: RunBridgeOptions): Promise<BridgeResult> {
  const def = Object.prototype.hasOwnProperty.call(tools, name)
    ? (tools[name] as { inputSchema?: unknown; execute?: (input: unknown, options: unknown) => unknown })
    : undefined;
  if (!def || typeof def.execute !== "function" || !def.inputSchema) {
    return { text: `Agent Runway has no tool named ${name}.`, isError: true };
  }

  let input: unknown = args ?? {};
  try {
    const schema = asSchema(def.inputSchema as Parameters<typeof asSchema>[0]);
    if (schema.validate) {
      const checked = await schema.validate(input);
      if (!checked.success) return { text: `Not run: ${problemsOf(checked.error)}.`, isError: true };
      input = checked.value;
    }
  } catch {
    return { text: "Not run: the arguments couldn't be checked.", isError: true };
  }

  let preface = "";
  if (name === "undoAIChange") {
    // The same card the in-app approval shows: the ledger names the change.
    const card = await (opts.makeUndoCard ?? undoApprovalCard)(opts.undoClient, opts.userId, input as Record<string, unknown>);
    input = card.args;
    preface = `${card.description}\n`;
  }

  try {
    const result = await def.execute(input, {
      toolCallId: opts.toolCallId,
      messages: [],
      abortSignal: new AbortController().signal,
    });
    return { text: `${preface}${textOf(result)}`, isError: false };
  } catch (err) {
    console.error("[connector/bridge] tool failed:", name, err instanceof Error ? err.name : "unknown");
    return { text: `${name} didn't finish. Nothing more was changed after the error; check AI activity for anything it did save.`, isError: true };
  }
}
