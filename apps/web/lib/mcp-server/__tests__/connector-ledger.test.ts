/**
 * The connector's writes on AI activity (supabase/functions/mcp-server/ledger.ts):
 * what Claude or Duet changes through a connector tool is recorded with the
 * rows before and after, "from the connector", like Flight Crew's changes.
 */
import { describe, expect, it, vi } from "vitest";
import { toolLabel } from "@agent-runway/core/lib/ai-activity";
import path from "node:path";
import type { AiRunWriteInsert, RpcCaptureSpec } from "@agent-runway/core/lib/ai-write-capture";
import { handleRpcMessage, type ProtocolTool, type UsageLogger } from "../../../supabase/functions/mcp-server/protocol";
import { WEB_ROOT, readRegisteredTools } from "./registry-source";

// ledger.ts imports `../_shared/core/...` (built only for a deploy; vitest maps
// it to packages/core), so it is loaded by a computed path tsc doesn't follow.
interface LedgerModule {
  CONNECTOR_RPC_WRITES: Readonly<Record<string, RpcCaptureSpec>>;
  PIPELINE_STEP_NOTE: string;
  STATEMENT_STEP_NOTE: string;
  createConnectorLedger: (opts?: { base?: typeof fetch; newId?: () => string }) => {
    fetch: typeof fetch;
    begin: (userId: string, toolName: string) => void;
    end: () => AiRunWriteInsert[];
  };
  saveLedgerRows: (writer: unknown, rows: AiRunWriteInsert[]) => Promise<void>;
}
const ledgerPath = path.join(WEB_ROOT, "supabase/functions/mcp-server/ledger.ts");
const { CONNECTOR_RPC_WRITES, PIPELINE_STEP_NOTE, STATEMENT_STEP_NOTE, createConnectorLedger, saveLedgerRows } =
  (await import(/* @vite-ignore */ ledgerPath)) as LedgerModule;

type Row = Record<string, unknown>;
const BASE = "https://example.supabase.co/rest/v1";
const USER = "user-1";

/** A tiny PostgREST: one table of rows by id; records every request. */
function fakeRest(tables: Record<string, Row[]>) {
  const calls: Array<{ method: string; url: string; body: string | null }> = [];
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ method, url: url.pathname + url.search, body });
    const rpc = url.pathname.match(/\/rpc\/(.+)$/);
    if (rpc) {
      const args = body ? (JSON.parse(body) as Row) : {};
      if (rpc[1] === "fn_advance_buyer_stage") {
        const row = tables.pipeline_deals.find((r) => r.id === args.p_deal_id);
        if (row) row.stage = args.p_stage;
        return json(null);
      }
      if (rpc[1] === "fn_mark_opportunity_lost") {
        const row = tables.listing_appointments.find((r) => r.id === args.p_id);
        if (row) row.status = "lost";
        return json(null);
      }
      if (rpc[1] === "fn_refused") return json({ code: "P0001", message: "no" }, 400);
      return json([{ total: 1 }]);
    }
    const table = url.pathname.split("/").pop()!;
    const rows = tables[table] ?? [];
    const idFilter = url.searchParams.get("id");
    const match = (r: Row) => {
      if (!idFilter) return true;
      if (idFilter.startsWith("eq.")) return String(r.id) === idFilter.slice(3);
      if (idFilter.startsWith("in.(")) {
        const ids = idFilter.slice(4, -1).split(",").map((s) => s.replace(/^"|"$/g, ""));
        return ids.includes(String(r.id));
      }
      return false;
    };
    if (method === "GET") return json(rows.filter(match).map((r) => ({ ...r })));
    if (method === "PATCH") {
      const patch = JSON.parse(body ?? "{}") as Row;
      for (const r of rows.filter(match)) Object.assign(r, patch);
      return new Response(null, { status: 204 });
    }
    if (method === "POST") {
      const row = { id: `new-${rows.length + 1}`, ...(JSON.parse(body ?? "{}") as Row) };
      rows.push(row);
      const select = url.searchParams.get("select") ?? "";
      const alias = select.match(/(__ar_ledger_key):id/);
      return json([alias ? { [alias[1]]: row.id } : row], 201);
    }
    return json(null);
  };
  return { fetchFn, calls };
}

const patch = (f: typeof fetch, table: string, id: string, values: Row) =>
  f(`${BASE}/${table}?id=eq.${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer t", apikey: "k" },
    body: JSON.stringify(values),
  });
const rpc = (f: typeof fetch, name: string, args: Row) =>
  f(`${BASE}/rpc/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });

describe("createConnectorLedger", () => {
  it("records nothing outside a tool call", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    await patch(ledger.fetch, "pipeline_deals", "d1", { stage: "showing" });
    expect(ledger.end()).toEqual([]);
    expect(rest.calls.map((c) => c.method)).toEqual(["PATCH"]);
  });

  it("records a tool call's update with the row before and after, from the connector", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", address: "12 Elm St", stage: "lead" }] });
    const ledger = createConnectorLedger({ base: rest.fetchFn, newId: () => "call-1" });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    await patch(ledger.fetch, "pipeline_deals", "d1", { stage: "showing" });
    const rows = ledger.end();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: USER,
      source: "mcp",
      tool_name: "advance_buyer_prospect_stage",
      tool_call_id: "call-1",
      ai_run_id: null,
      table_name: "pipeline_deals",
      row_id: "d1",
      action: "update",
      outcome: "ok",
      irreversible_reason: null,
    });
    expect(rows[0].before_image).toMatchObject({ stage: "lead" });
    expect(rows[0].after_image).toMatchObject({ stage: "showing" });
  });

  it("records an insert with the new row, and hands the caller what it asked for", async () => {
    const rest = fakeRest({ listing_appointments: [] });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "create_opportunity");
    const res = await ledger.fetch(`${BASE}/listing_appointments`, {
      method: "POST",
      headers: { "content-type": "application/json", prefer: "return=minimal" },
      body: JSON.stringify({ address: "4 Oak Ave" }),
    });
    expect(await res.text()).toBe("");
    const rows = ledger.end();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "insert", table_name: "listing_appointments", row_id: "new-1", before_image: null });
    expect(rows[0].after_image).toMatchObject({ address: "4 Oak Ave" });
  });

  it("each tool call gets its own id, and end stops recording", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    let n = 0;
    const ledger = createConnectorLedger({ base: rest.fetchFn, newId: () => `call-${++n}` });
    ledger.begin(USER, "a");
    await patch(ledger.fetch, "pipeline_deals", "d1", { stage: "showing" });
    const first = ledger.end();
    await patch(ledger.fetch, "pipeline_deals", "d1", { stage: "offer" });
    ledger.begin(USER, "b");
    await patch(ledger.fetch, "pipeline_deals", "d1", { stage: "firm" });
    const second = ledger.end();
    expect(first.map((r) => r.tool_call_id)).toEqual(["call-1"]);
    expect(second.map((r) => r.tool_call_id)).toEqual(["call-2"]);
    expect(second[0].before_image).toMatchObject({ stage: "offer" });
  });

  it("records a pipeline database step from the row it names, with undo not offered", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    await rpc(ledger.fetch, "fn_advance_buyer_stage", { p_deal_id: "d1", p_stage: "showing" });
    const rows = ledger.end();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ table_name: "pipeline_deals", row_id: "d1", action: "update", irreversible_reason: PIPELINE_STEP_NOTE });
    expect(rows[0].before_image).toMatchObject({ stage: "lead" });
    expect(rows[0].after_image).toMatchObject({ stage: "showing" });
  });

  it("marking a potential deal lost reads the table its source names", async () => {
    const rest = fakeRest({ listing_appointments: [{ id: "l1", status: "open" }], pipeline_deals: [] });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "mark_opportunity_lost");
    await rpc(ledger.fetch, "fn_mark_opportunity_lost", { p_id: "l1", p_source: "listing_appointment", p_lost_reason: "other" });
    const rows = ledger.end();
    expect(rows[0]).toMatchObject({ table_name: "listing_appointments", row_id: "l1", action: "update" });
    expect(rows[0].after_image).toMatchObject({ status: "lost" });
  });

  it("a database function that reads passes through unrecorded", async () => {
    const rest = fakeRest({});
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "get_ai_activity");
    const res = await rpc(ledger.fetch, "fn_ai_run_summary", { p_since: "2026-12-01" });
    expect(await res.json()).toEqual([{ total: 1 }]);
    expect(ledger.end()).toEqual([]);
    expect(rest.calls).toHaveLength(1);
  });

  it("a step that changed nothing goes on no record", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    await rpc(ledger.fetch, "fn_advance_buyer_stage", { p_deal_id: "gone", p_stage: "showing" });
    expect(ledger.end()).toEqual([]);
  });

  it("a step whose rows can't be named is on the record, not undoable", async () => {
    const rest = fakeRest({ pipeline_deals: [] });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    await rpc(ledger.fetch, "fn_advance_buyer_stage", { p_stage: "showing" });
    const rows = ledger.end();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ table_name: "pipeline_deals", row_id: null, before_image: null, irreversible_reason: PIPELINE_STEP_NOTE });
  });

  it("a function's own refusal isn't recorded as a failed write", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    const ledger = createConnectorLedger({
      base: async (input, init) =>
        String(input).includes("/rpc/")
          ? new Response(JSON.stringify({ code: "P0001", message: "already promoted" }), { status: 400 })
          : rest.fetchFn(input, init),
    });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    const res = await rpc(ledger.fetch, "fn_advance_buyer_stage", { p_deal_id: "d1", p_stage: "showing" });
    expect(res.status).toBe(400);
    expect(ledger.end()).toEqual([]);
  });

  it("any other refusal is on the record as a failed write", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    const ledger = createConnectorLedger({
      base: async (input, init) =>
        String(input).includes("/rpc/")
          ? new Response(JSON.stringify({ code: "42501", message: "denied" }), { status: 403 })
          : rest.fetchFn(input, init),
    });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    await rpc(ledger.fetch, "fn_advance_buyer_stage", { p_deal_id: "d1", p_stage: "showing" });
    expect(ledger.end()).toMatchObject([{ outcome: "error", error_class: "42501", table_name: "pipeline_deals" }]);
  });

  it("a step that throws (network) is on the record and still throws", async () => {
    const rest = fakeRest({ pipeline_deals: [{ id: "d1", stage: "lead" }] });
    const ledger = createConnectorLedger({
      base: async (input, init) => {
        if (String(input).includes("/rpc/")) throw new TypeError("fetch failed");
        return rest.fetchFn(input, init);
      },
    });
    ledger.begin(USER, "advance_buyer_prospect_stage");
    await expect(rpc(ledger.fetch, "fn_advance_buyer_stage", { p_deal_id: "d1", p_stage: "x" })).rejects.toThrow("fetch failed");
    expect(ledger.end()).toMatchObject([{ outcome: "error", error_class: "network" }]);
  });

  it("past the per-call cap, none of the call is offered for undo", async () => {
    const many = Array.from({ length: 520 }, (_, i) => ({ id: `d${i}`, stage: "lead" }));
    const rest = fakeRest({ pipeline_deals: many });
    const ledger = createConnectorLedger({ base: rest.fetchFn });
    ledger.begin(USER, "x");
    for (let i = 0; i < 6; i++) {
      const ids = many.slice(i * 90, i * 90 + 90).map((r) => `"${r.id}"`).join(",");
      await ledger.fetch(`${BASE}/pipeline_deals?id=in.(${ids})`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stage: "showing" }),
      });
    }
    const rows = ledger.end();
    expect(rows).toHaveLength(500);
    expect(rows.every((r) => typeof r.irreversible_reason === "string" && r.irreversible_reason.length > 0)).toBe(true);
    ledger.begin(USER, "y");
    await patch(ledger.fetch, "pipeline_deals", "d0", { stage: "offer" });
    expect(ledger.end()[0].irreversible_reason).toBeNull();
  });

  it("names a table and keys for every database function a connector tool writes through", () => {
    const lines = [{ id: "s1" }, { id: "s2" }];
    expect(CONNECTOR_RPC_WRITES.fn_confirm_statement_lines.ids({ p_lines: lines })).toEqual(["s1", "s2"]);
    expect(CONNECTOR_RPC_WRITES.fn_set_statement_line_flags.ids({ p_updates: lines })).toEqual(["s1", "s2"]);
    expect(CONNECTOR_RPC_WRITES.fn_match_statement_line.note).toBe(STATEMENT_STEP_NOTE);
    expect(CONNECTOR_RPC_WRITES.fn_mark_opportunity_lost.table({ p_source: "referral" })).toBe("referral_opportunities");
    expect(CONNECTOR_RPC_WRITES.fn_mark_opportunity_lost.table({ p_source: "buyer_prospect" })).toBe("pipeline_deals");
    expect(CONNECTOR_RPC_WRITES.fn_mark_opportunity_lost.table({ p_source: "toString" })).toBeNull();
  });
});

describe("saveLedgerRows", () => {
  const row = { tool_name: "x" } as unknown as AiRunWriteInsert;

  it("inserts the rows into ai_run_writes", async () => {
    const insert = vi.fn(async () => ({ error: null }));
    const from = vi.fn(() => ({ insert }));
    await saveLedgerRows({ from }, [row]);
    expect(from).toHaveBeenCalledWith("ai_run_writes");
    expect(insert).toHaveBeenCalledWith([row]);
  });

  it("stops waiting after the timeout", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const insert = vi.fn(() => new Promise<{ error: null }>(() => {}));
    const done = saveLedgerRows({ from: () => ({ insert }) }, [row]);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(done).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    vi.useRealTimers();
  });

  it("never throws, and skips an empty list or a missing writer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const insert = vi.fn(async () => {
      throw new Error("down");
    });
    await expect(saveLedgerRows({ from: () => ({ insert }) }, [row])).resolves.toBeUndefined();
    await expect(saveLedgerRows(null, [row])).resolves.toBeUndefined();
    const unused = vi.fn();
    await saveLedgerRows({ from: unused }, []);
    expect(unused).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("handleRpcMessage tool-call hooks", () => {
  const logger = () => {
    const order: string[] = [];
    const from = vi.fn(() => ({
      insert: () => {
        order.push("log");
        return { then: (ok: (r: { error: unknown }) => void) => ok({ error: null }) };
      },
    }));
    return { logger: { from } as unknown as UsageLogger, order };
  };
  const tool = (handler: ProtocolTool["handler"]): ProtocolTool[] => [
    { name: "log_mileage", description: "t", inputSchema: { type: "object" }, handler },
  ];
  const call = { jsonrpc: "2.0" as const, id: 1, method: "tools/call", params: { name: "log_mileage", arguments: {} } };

  it("begins before the handler and ends before the usage log", async () => {
    const { logger: l, order } = logger();
    const hooks = { begin: vi.fn((n: string) => order.push(`begin ${n}`)), end: vi.fn(async () => void order.push("end")) };
    const res = await handleRpcMessage(call, tool(async () => {
      order.push("handler");
      return { content: [{ type: "text", text: "ok" }] };
    }), l, USER, hooks);
    expect(order).toEqual(["begin log_mileage", "handler", "end", "log"]);
    expect(res.kind).toBe("response");
  });

  it("ends even when the handler throws, and a failing hook never changes the answer", async () => {
    const { logger: l } = logger();
    const end = vi.fn(async () => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = await handleRpcMessage(call, tool(async () => {
      throw new Error("boom");
    }), l, USER, { begin: () => {}, end });
    expect(end).toHaveBeenCalledTimes(1);
    expect((thrown as { body: { error?: unknown } }).body.error).toBeDefined();

    const ok = await handleRpcMessage(call, tool(async () => ({ content: [{ type: "text", text: "ok" }] })), l, USER, {
      begin: () => {
        throw new Error("x");
      },
      end: async () => {
        throw new Error("y");
      },
    });
    expect((ok as { body: { result?: unknown } }).body.result).toBeDefined();
  });
});

describe("AI activity labels for connector tools", () => {
  it("every connector tool that writes has a plain label", () => {
    const writers = readRegisteredTools().filter((t) => !t.readOnly);
    expect(writers.length).toBeGreaterThan(0);
    const fallback = (name: string) => {
      const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
      return words.charAt(0).toUpperCase() + words.slice(1);
    };
    for (const t of writers) expect(toolLabel(t.name), t.name).not.toBe(fallback(t.name));
  });
});

describe("AI activity names a referral opportunity", () => {
  it("by the person referred", async () => {
    const { recordName } = await import("@agent-runway/core/lib/ai-activity");
    expect(recordName({ referred_person_name: "Pat Example", referrer_name: "Sam Sample" })).toBe("Pat Example");
  });
});
