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
 * - A change that is hard to reverse (a delete, archive, withdrawal, undo,
 *   deleting a Flight Plan, trusting someone to move closing dates) is two
 *   calls, like the in-app approval card: the first does nothing and answers
 *   with what will happen and a confirmToken; Claude shows Andrew that, and
 *   only a second call with the token (same arguments, within 10 minutes)
 *   runs it. The token is signed here (HMAC), so it can't be made up.
 * - undoAIChange's card is built from the ledger (undoApprovalCard), never
 *   the model's words, and its fingerprint is inside the token.
 * - Nothing here sends email; Flight Crew has no tool that does.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { asSchema, type ToolSet } from "ai";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAgentTools, describeApproval } from "@/lib/ai/tools";
import { UNDO_FINGERPRINT_ARG, undoApprovalCard } from "@/lib/ai/undo-approval";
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

/** Tools that can remove or hand over something, beyond the name prefixes. */
const ALSO_DESTRUCTIVE: ReadonlySet<string> = new Set(["manageFlightPlan", "answerContactTrust"]);

export function isDestructiveTool(name: string): boolean {
  return DESTRUCTIVE_PREFIXES.some((p) => name.startsWith(p)) || ALSO_DESTRUCTIVE.has(name);
}

/** Whether this call waits for Andrew's OK (a confirmToken) before it runs. */
export function needsConfirm(name: string, args: Record<string, unknown>): boolean {
  if (name === "manageFlightPlan") return args.action === "delete";
  if (name === "answerContactTrust") return args.trust === true;
  return DESTRUCTIVE_PREFIXES.some((p) => name.startsWith(p));
}

/** How long an OK lasts. */
export const CONFIRM_TTL_MS = 10 * 60_000;
export const CONFIRM_ARG = "confirmToken";

/** Keys sorted at every level, so the same arguments always sign the same. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

function confirmSecret(): string {
  const secret = process.env.CONNECTOR_CONFIRM_SECRET ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!secret) throw new Error("no secret to sign a confirmation with");
  return secret;
}

function sign(secret: string, userId: string, name: string, args: Record<string, unknown>, expires: number): string {
  return createHmac("sha256", secret).update(`${userId}|${name}|${stable(args)}|${expires}`).digest("base64url");
}

/** "expires.signature" for this user, tool and exact arguments. */
export function makeConfirmToken(userId: string, name: string, args: Record<string, unknown>, now: number, secret = confirmSecret()): string {
  const expires = now + CONFIRM_TTL_MS;
  return `${expires}.${sign(secret, userId, name, args, expires)}`;
}

export function checkConfirmToken(
  token: string,
  userId: string,
  name: string,
  args: Record<string, unknown>,
  now: number,
  secret = confirmSecret(),
): boolean {
  const [exp, sig] = token.split(".");
  const expires = Number(exp);
  if (!sig || !Number.isFinite(expires) || expires < now || expires > now + CONFIRM_TTL_MS) return false;
  const want = Buffer.from(sign(secret, userId, name, args, expires));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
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
    const confirmable = isDestructiveTool(name);
    if (confirmable) {
      schema.properties = {
        ...((schema.properties as Record<string, unknown> | undefined) ?? {}),
        [CONFIRM_ARG]: {
          type: "string",
          description: "Only after Andrew says yes: the confirmToken from this tool's first answer.",
        },
      };
    }
    out.push({
      name,
      description: confirmable
        ? `${def.description ?? name} Asks for Andrew's OK first: the first call changes nothing and answers with what will happen and a confirmToken. Show him that, and call again with the same arguments plus the token only if he says yes.`
        : def.description ?? name,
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
  /** The caller's own client: approval cards and undoAIChange's card. */
  supabase: SupabaseClient;
  userId: string;
  /** Swapped in tests. */
  makeUndoCard?: typeof undoApprovalCard;
  describe?: (name: string, args: Record<string, unknown>) => Promise<string>;
  secret?: string;
  now?: () => number;
}

/** Run one bridged tool: arguments checked, errors as plain text, never thrown. */
export async function runBridgeTool(tools: ToolSet, name: string, args: unknown, opts: RunBridgeOptions): Promise<BridgeResult> {
  const def = Object.prototype.hasOwnProperty.call(tools, name)
    ? (tools[name] as { inputSchema?: unknown; execute?: (input: unknown, options: unknown) => unknown })
    : undefined;
  if (!def || typeof def.execute !== "function" || !def.inputSchema) {
    return { text: `Agent Runway has no tool named ${name}.`, isError: true };
  }

  const raw = { ...((args && typeof args === "object" ? args : {}) as Record<string, unknown>) };
  const token = typeof raw[CONFIRM_ARG] === "string" ? (raw[CONFIRM_ARG] as string) : null;
  delete raw[CONFIRM_ARG];

  let input: Record<string, unknown> = raw;
  try {
    const schema = asSchema(def.inputSchema as Parameters<typeof asSchema>[0]);
    if (schema.validate) {
      const checked = await schema.validate(raw);
      if (!checked.success) return { text: `Not run: ${problemsOf(checked.error)}.`, isError: true };
      input = checked.value as Record<string, unknown>;
    }
  } catch {
    return { text: "Not run: the arguments couldn't be checked.", isError: true };
  }

  if (needsConfirm(name, input)) {
    let what: string;
    let signed = input;
    try {
      if (name === "undoAIChange") {
        // The ledger names the change; its fingerprint goes inside the token.
        const card = await (opts.makeUndoCard ?? undoApprovalCard)(opts.supabase as unknown as UndoClient, opts.userId, input);
        if (!(UNDO_FINGERPRINT_ARG in card.args)) return { text: card.description, isError: false };
        what = card.description;
        signed = card.args;
      } else {
        what = await (opts.describe ?? ((n, a) => describeApproval(n, a, opts.supabase, opts.userId)))(name, input);
      }
    } catch {
      return { text: "Not run: what this would change couldn't be looked up. Try again.", isError: true };
    }
    const now = (opts.now ?? Date.now)();
    if (!token) {
      const fresh = makeConfirmToken(opts.userId, name, signed, now, opts.secret);
      return {
        text:
          `Not done yet: this needs Andrew's OK. ${what}\n` +
          `Show Andrew exactly that and ask. Only if he says yes, call ${name} again with the same arguments and ${CONFIRM_ARG} "${fresh}". The OK lasts 10 minutes.`,
        isError: false,
      };
    }
    if (!checkConfirmToken(token, opts.userId, name, signed, now, opts.secret)) {
      return {
        text: `Not done: that OK doesn't match this change, has expired, or the record changed since. Call ${name} again without ${CONFIRM_ARG} and ask Andrew again.`,
        isError: true,
      };
    }
    input = signed;
  }

  try {
    const result = await def.execute(input, {
      toolCallId: opts.toolCallId,
      messages: [],
      abortSignal: new AbortController().signal,
    });
    return { text: textOf(result), isError: false };
  } catch (err) {
    console.error("[connector/bridge] tool failed:", name, err instanceof Error ? err.name : "unknown");
    return { text: `${name} didn't finish. Nothing more was changed after the error; check AI activity for anything it did save.`, isError: true };
  }
}
