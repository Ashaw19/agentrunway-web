/**
 * Flight Crew's tools, offered through this connector (the bridge).
 *
 * The connector's own tools live in ./tools. Everything else Agent Runway's AI
 * can do is Flight Crew's code in the web app, run for the signed-in user by
 * POST /api/connector/tools (apps/web lib/connector/bridge.ts). This file
 * lists those tools beside the connector's own and forwards their calls there
 * with the caller's own token, so they run with the caller's rights and their
 * writes go on AI activity "from the connector".
 *
 * - The list is fetched once per user per isolate for 5 minutes. When the web
 *   app can't be reached it is empty: the connector's own tools still work.
 * - A connector tool always wins a name clash.
 * - A call to a name the connector lacks goes straight to the web app (no
 *   list needed; the web app refuses names it doesn't have) and waits up to
 *   50 seconds, inside the route's 60.
 */
import type { ProtocolTool, ProtocolToolResult } from "./protocol.ts";

export const BRIDGE_PATH = "/api/connector/tools";
export const BRIDGE_LIST_TTL_MS = 5 * 60_000;
export const BRIDGE_CALL_TIMEOUT_MS = 50_000;
const BRIDGE_LIST_TIMEOUT_MS = 10_000;

export interface BridgeToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive: boolean;
}

export interface BridgeClientOptions {
  /** The web app's origin, e.g. https://agentrunway.ca. */
  baseUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const listCache = new Map<string, { at: number; tools: BridgeToolInfo[] }>();

/** Forget cached lists (tests). */
export function clearBridgeCache(): void {
  listCache.clear();
}

async function post(token: string, body: unknown, timeoutMs: number, opts: BridgeClientOptions): Promise<Response> {
  const send = opts.fetch ?? fetch;
  return send(`${opts.baseUrl}${BRIDGE_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function isToolInfo(v: unknown): v is BridgeToolInfo {
  const t = v as Partial<BridgeToolInfo> | null;
  return (
    !!t &&
    typeof t.name === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(t.name) &&
    typeof t.description === "string" &&
    !!t.inputSchema &&
    typeof t.inputSchema === "object"
  );
}

/** The bridged tools' descriptions for this user ([] when the web app can't answer). */
export async function fetchBridgeList(token: string, userId: string, opts: BridgeClientOptions): Promise<BridgeToolInfo[]> {
  const now = (opts.now ?? Date.now)();
  const hit = listCache.get(userId);
  if (hit && now - hit.at < BRIDGE_LIST_TTL_MS) return hit.tools;
  try {
    const res = await post(token, { action: "list" }, BRIDGE_LIST_TIMEOUT_MS, opts);
    if (!res.ok) {
      console.warn("[mcp-server] bridge list failed:", res.status);
      return [];
    }
    const data = (await res.json()) as { tools?: unknown };
    const tools = Array.isArray(data.tools) ? data.tools.filter(isToolInfo) : [];
    listCache.set(userId, { at: now, tools });
    return tools;
  } catch (err) {
    console.warn("[mcp-server] bridge list threw:", err instanceof Error ? err.name : "unknown");
    return [];
  }
}

/** Forward one call; failures come back as an error result, never thrown. */
export async function callBridgeTool(token: string, name: string, args: unknown, opts: BridgeClientOptions): Promise<ProtocolToolResult> {
  const fail = (text: string): ProtocolToolResult => ({ content: [{ type: "text", text }], isError: true });
  const argsObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  let res: Response;
  try {
    res = await post(token, { action: "call", name, arguments: argsObj }, BRIDGE_CALL_TIMEOUT_MS, opts);
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return fail(
      timedOut
        ? `${name} took too long to answer. It may still have finished: check AI activity before trying again.`
        : `Agent Runway couldn't be reached to run ${name}. Try again in a moment.`,
    );
  }
  if (res.status === 429) return fail("Too many requests to Agent Runway this minute. Wait a moment, then try again.");
  if (!res.ok) return fail(`Agent Runway couldn't run ${name} (${res.status}).`);
  try {
    const data = (await res.json()) as { text?: unknown; isError?: unknown };
    const text = typeof data.text === "string" ? data.text : "Done.";
    return { content: [{ type: "text", text }], ...(data.isError === true ? { isError: true } : {}) };
  } catch {
    return fail(`Agent Runway's answer for ${name} couldn't be read.`);
  }
}

/** The bridged tools as connector tools, minus any name the connector already has. */
export function bridgedProtocolTools(
  list: readonly BridgeToolInfo[],
  nativeNames: ReadonlySet<string>,
  token: string,
  opts: BridgeClientOptions,
): ProtocolTool[] {
  return list
    .filter((t) => !nativeNames.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: {
        readOnlyHint: t.readOnly,
        ...(t.readOnly ? { idempotentHint: true } : { destructiveHint: t.destructive }),
        openWorldHint: false,
      },
      handler: (args: unknown) => callBridgeTool(token, t.name, args, opts),
    }));
}

/** The name of a tools/call for a tool the connector lacks (forwarded to the web app), else null. */
export function bridgedCallName(message: { method?: unknown; params?: unknown }, nativeNames: ReadonlySet<string>): string | null {
  if (message.method !== "tools/call") return null;
  const name = (message.params as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(name) && !nativeNames.has(name) ? name : null;
}

/** One forwarded tool for a call (the web app checks the name and arguments). */
export function bridgeCallTool(name: string, token: string, opts: BridgeClientOptions): ProtocolTool {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    handler: (args: unknown) => callBridgeTool(token, name, args, opts),
  };
}
