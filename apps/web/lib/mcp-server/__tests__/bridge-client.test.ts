/**
 * The connector's bridge client (supabase/functions/mcp-server/bridge-client.ts):
 * Flight Crew's tools listed beside the connector's own, calls forwarded to
 * the web app with the caller's token.
 */
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_ROOT } from "./registry-source";

type Info = { name: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean; destructive: boolean };
type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
interface BridgeClient {
  BRIDGE_LIST_TTL_MS: number;
  clearBridgeCache: () => void;
  fetchBridgeList: (token: string, userId: string, opts: { baseUrl: string; fetch?: typeof fetch; now?: () => number }) => Promise<Info[]>;
  callBridgeTool: (token: string, name: string, args: unknown, opts: { baseUrl: string; fetch?: typeof fetch }) => Promise<Result>;
  bridgedProtocolTools: (
    list: Info[],
    native: ReadonlySet<string>,
    token: string,
    opts: { baseUrl: string; fetch?: typeof fetch },
  ) => Array<{ name: string; annotations?: Record<string, unknown>; handler: (a: unknown) => Promise<Result> }>;
  bridgedCallName: (m: { method?: unknown; params?: unknown }, native: ReadonlySet<string>) => string | null;
  bridgeCallTool: (name: string, token: string, opts: { baseUrl: string; fetch?: typeof fetch }) => { name: string; handler: (a: unknown) => Promise<Result> };
}
// Loaded by a computed path (Deno-style .ts imports; tsc doesn't follow it).
const mod = (await import(/* @vite-ignore */ path.join(WEB_ROOT, "supabase/functions/mcp-server/bridge-client.ts"))) as BridgeClient;

const BASE = "https://app.example";
const info = (name: string, extra: Partial<Info> = {}): Info => ({
  name,
  description: `does ${name}`,
  inputSchema: { type: "object", properties: {} },
  readOnly: false,
  destructive: false,
  ...extra,
});
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

beforeEach(() => mod.clearBridgeCache());

describe("fetchBridgeList", () => {
  it("asks the web app with the caller's token, and caches per user for 5 minutes", async () => {
    const f = vi.fn(async () => json({ tools: [info("createClient")] }));
    let t = 1_000;
    const opts = { baseUrl: BASE, fetch: f as unknown as typeof fetch, now: () => t };
    expect((await mod.fetchBridgeList("tok", "u1", opts)).map((x) => x.name)).toEqual(["createClient"]);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/connector/tools`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(init.body))).toEqual({ action: "list" });
    await mod.fetchBridgeList("tok", "u1", opts);
    expect(f).toHaveBeenCalledTimes(1);
    t += mod.BRIDGE_LIST_TTL_MS + 1;
    await mod.fetchBridgeList("tok", "u1", opts);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("is empty (and not cached) when the web app fails or throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const down = vi.fn(async () => json({ error: "x" }, 503));
    expect(await mod.fetchBridgeList("tok", "u1", { baseUrl: BASE, fetch: down as unknown as typeof fetch })).toEqual([]);
    const throws = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await mod.fetchBridgeList("tok", "u1", { baseUrl: BASE, fetch: throws as unknown as typeof fetch })).toEqual([]);
    const ok = vi.fn(async () => json({ tools: [info("a")] }));
    expect(await mod.fetchBridgeList("tok", "u1", { baseUrl: BASE, fetch: ok as unknown as typeof fetch })).toHaveLength(1);
    warn.mockRestore();
  });

  it("drops malformed entries", async () => {
    const f = vi.fn(async () => json({ tools: [info("good"), { name: "bad name!" }, null, info("x", { inputSchema: null as never })] }));
    expect((await mod.fetchBridgeList("tok", "u1", { baseUrl: BASE, fetch: f as unknown as typeof fetch })).map((t) => t.name)).toEqual(["good"]);
  });
});

describe("callBridgeTool", () => {
  it("forwards the name and arguments with the token, and keeps the error flag", async () => {
    const f = vi.fn(async () => json({ text: "Not run: amount: expected number.", isError: true }));
    const out = await mod.callBridgeTool("tok", "logExpense", { amount: "x" }, { baseUrl: BASE, fetch: f as unknown as typeof fetch });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ action: "call", name: "logExpense", arguments: { amount: "x" } });
    expect(out).toEqual({ content: [{ type: "text", text: "Not run: amount: expected number." }], isError: true });
  });

  it("a success has no error flag", async () => {
    const f = vi.fn(async () => json({ text: "Saved.", isError: false }));
    expect(await mod.callBridgeTool("tok", "plain", undefined, { baseUrl: BASE, fetch: f as unknown as typeof fetch })).toEqual({
      content: [{ type: "text", text: "Saved." }],
    });
  });

  it("a failed status, a rate limit, a timeout or a network error is an error result, never thrown", async () => {
    const at = (r: () => Promise<Response>) => mod.callBridgeTool("tok", "logExpense", {}, { baseUrl: BASE, fetch: vi.fn(r) as unknown as typeof fetch });
    expect((await at(async () => json({}, 500))).isError).toBe(true);
    expect((await at(async () => json({}, 429))).content[0].text).toMatch(/Too many requests/);
    const timeout = await at(async () => {
      throw Object.assign(new Error("t"), { name: "TimeoutError" });
    });
    expect(timeout.content[0].text).toMatch(/check AI activity/);
    expect((await at(async () => {
      throw new TypeError("fetch failed");
    })).isError).toBe(true);
  });
});

describe("bridgedProtocolTools / needsBridgeList", () => {
  it("never shadows a connector tool, and sets MCP hints", () => {
    const tools = mod.bridgedProtocolTools(
      [info("log_mileage"), info("searchClients", { readOnly: true }), info("deleteTransaction", { destructive: true }), info("logExpense")],
      new Set(["log_mileage"]),
      "tok",
      { baseUrl: BASE },
    );
    expect(tools.map((t) => t.name)).toEqual(["searchClients", "deleteTransaction", "logExpense"]);
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(tools[1].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools[2].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("a call to a name the connector lacks is forwarded straight to the web app", async () => {
    const native = new Set(["get_pipeline"]);
    expect(mod.bridgedCallName({ method: "tools/call", params: { name: "createClient" } }, native)).toBe("createClient");
    expect(mod.bridgedCallName({ method: "tools/call", params: { name: "get_pipeline" } }, native)).toBeNull();
    expect(mod.bridgedCallName({ method: "tools/call", params: { name: "bad name" } }, native)).toBeNull();
    expect(mod.bridgedCallName({ method: "tools/list" }, native)).toBeNull();
    const f = vi.fn(async () => json({ text: "ok", isError: false }));
    const t = mod.bridgeCallTool("createClient", "tok", { baseUrl: BASE, fetch: f as unknown as typeof fetch });
    expect(await t.handler({ name: "Pat" })).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ action: "call", name: "createClient", arguments: { name: "Pat" } });
  });
});
