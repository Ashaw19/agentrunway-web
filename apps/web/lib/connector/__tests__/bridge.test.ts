import { describe, expect, it, vi } from "vitest";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { toolLabel } from "@agent-runway/core/lib/ai-activity";
import { BRIDGE_EXCLUDED, BRIDGE_NOTES, NATIVE_EQUIVALENT, CONFIRM_TTL_MS, bridgeToolSet, isDestructiveTool, isReadOnlyTool, listBridgeTools, needsConfirm, runBridgeTool } from "../bridge";
import { createAgentTools } from "@/lib/ai/tools";
import { readRegisteredTools } from "@/lib/mcp-server/__tests__/registry-source";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));

const USER = "user-1";
const fakeSupabase = {} as SupabaseClient;
const opts = { toolCallId: "connector-1", supabase: fakeSupabase, userId: USER, secret: "test-secret", now: () => 1_000_000 };

describe("bridgeToolSet / listBridgeTools", () => {
  it("offers Flight Crew's tools minus the ones the connector has natively", async () => {
    const list = await listBridgeTools(bridgeToolSet(fakeSupabase, USER));
    const names = list.map((t) => t.name);
    for (const n of BRIDGE_EXCLUDED) expect(names).not.toContain(n);
    for (const n of ["createClient", "recordTransaction", "deleteTransaction", "logExpense", "getClientSummary", "undoAIChange", "getMorningList", "answerReceiptQuestion"]) {
      expect(names).toContain(n);
    }
    expect(names.length).toBeGreaterThan(70);
  });

  it("every excluded name is a real Flight Crew tool (no stale exclusions)", () => {
    const all = Object.keys(createAgentTools(fakeSupabase, USER));
    for (const n of BRIDGE_EXCLUDED) expect(all, n).toContain(n);
  });

  it("each duplicate points at a real connector tool, and no description names a left-out tool", async () => {
    const native = new Set(readRegisteredTools().map((t) => t.name));
    for (const [fc, n] of Object.entries(NATIVE_EQUIVALENT)) expect(native, `${fc} → ${n}`).toContain(n);
    const list = await listBridgeTools(bridgeToolSet(fakeSupabase, USER));
    const names = new Set(list.map((t) => t.name));
    for (const key of Object.keys(BRIDGE_NOTES)) expect(names, key).toContain(key);
    for (const note of Object.values(BRIDGE_NOTES)) {
      // Tool names; an argument value ("type listing_appointment") isn't one.
      for (const ref of note.replace(/type [a-z_]+/g, "").match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) expect(native, ref).toContain(ref);
    }
    for (const t of list) {
      for (const fc of BRIDGE_EXCLUDED) expect(t.description, `${t.name} names ${fc}`).not.toMatch(new RegExp(`\\b${fc}\\b`));
    }
    expect(list.find((t) => t.name === "undoAIChange")!.description).toMatch(/get_ai_activity/);
    expect(list.find((t) => t.name === "createPipelineDeal")!.description).toMatch(/create_opportunity/);
  });

  it("no bridged description calls a pipeline row a 'pipeline deal'", async () => {
    for (const t of await listBridgeTools(bridgeToolSet(fakeSupabase, USER))) expect(t.description, t.name).not.toMatch(/pipeline deal/i);
  });

  it("each listed tool has an object JSON Schema, a description and a label", async () => {
    for (const t of await listBridgeTools(bridgeToolSet(fakeSupabase, USER))) {
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(t.inputSchema.$schema).toBeUndefined();
      expect(t.description.length, t.name).toBeGreaterThan(10);
      if (!t.readOnly) {
        const fallback = t.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
        expect(toolLabel(t.name).toLowerCase(), t.name).not.toBe(fallback);
      }
    }
  });

  it("marks reads and removals", () => {
    expect(isReadOnlyTool("searchClients")).toBe(true);
    expect(isReadOnlyTool("getMorningList")).toBe(true);
    expect(isReadOnlyTool("createClient")).toBe(false);
    expect(isDestructiveTool("deleteTransaction")).toBe(true);
    expect(isDestructiveTool("archiveClient")).toBe(true);
    expect(isDestructiveTool("undoAIChange")).toBe(true);
    expect(isDestructiveTool("logExpense")).toBe(false);
  });
});

describe("runBridgeTool", () => {
  const execute = vi.fn(async (a: { amount: number; vendor: string }) => ({ ok: true, saved: a.vendor }));
  const tools: ToolSet = {
    logExpense: tool({ description: "Log one expense", inputSchema: z.object({ amount: z.number(), vendor: z.string() }), execute }),
    boom: tool({
      description: "Throws",
      inputSchema: z.object({}),
      execute: async (): Promise<string> => {
        throw new Error("column secret_internal does not exist");
      },
    }),
    plain: tool({ description: "Returns text", inputSchema: z.object({}), execute: async () => "Saved." }),
  };

  it("runs with checked arguments and returns JSON text", async () => {
    const out = await runBridgeTool(tools, "logExpense", { amount: 12.5, vendor: "Staples" }, opts);
    expect(out).toEqual({ text: JSON.stringify({ ok: true, saved: "Staples" }), isError: false });
    expect(execute).toHaveBeenCalledWith({ amount: 12.5, vendor: "Staples" }, expect.objectContaining({ toolCallId: "connector-1" }));
  });

  it("refuses arguments that don't fit, naming the fields, and never runs the tool", async () => {
    execute.mockClear();
    const out = await runBridgeTool(tools, "logExpense", { amount: "twelve" }, opts);
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/^Not run: /);
    expect(out.text).toMatch(/amount/);
    expect(out.text).toMatch(/vendor/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("an unknown or inherited name is refused", async () => {
    expect((await runBridgeTool(tools, "sendEmail", {}, opts)).isError).toBe(true);
    expect((await runBridgeTool(tools, "toString", {}, opts)).isError).toBe(true);
  });

  it("a tool that throws comes back as plain text without internals", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await runBridgeTool(tools, "boom", {}, opts);
    expect(out.isError).toBe(true);
    expect(out.text).not.toMatch(/secret_internal/);
    err.mockRestore();
  });

  it("text results pass through as they are", async () => {
    expect(await runBridgeTool(tools, "plain", {}, opts)).toEqual({ text: "Saved.", isError: false });
  });

});

describe("runBridgeTool: changes that are hard to reverse wait for Andrew's OK", () => {
  const del = vi.fn(async (a: { transactionId: string }) => `deleted ${a.transactionId}`);
  const tools: ToolSet = {
    deleteTransaction: tool({ description: "Delete a deal", inputSchema: z.object({ transactionId: z.string() }), execute: del }),
    answerContactTrust: tool({
      description: "Trust",
      inputSchema: z.object({ contactId: z.string(), trust: z.boolean() }),
      execute: async (a) => `trust ${String(a.trust)}`,
    }),
  };
  const describe_ = vi.fn(async () => "Delete the deal at 12 Elm St");
  const o = { ...opts, describe: describe_ };
  const tokenOf = (text: string) => /confirmToken "([^"]+)"/.exec(text)?.[1] ?? "";

  it("the first call changes nothing and says what will happen, with a token", async () => {
    del.mockClear();
    const out = await runBridgeTool(tools, "deleteTransaction", { transactionId: "t1" }, o);
    expect(out.isError).toBe(false);
    expect(out.text).toMatch(/^Not done yet: this needs Andrew's OK\. Delete the deal at 12 Elm St/);
    expect(tokenOf(out.text)).not.toBe("");
    expect(del).not.toHaveBeenCalled();
  });

  it("the second call with the token and the same arguments runs it", async () => {
    del.mockClear();
    const first = await runBridgeTool(tools, "deleteTransaction", { transactionId: "t1" }, o);
    const out = await runBridgeTool(tools, "deleteTransaction", { transactionId: "t1", confirmToken: tokenOf(first.text) }, o);
    expect(out).toEqual({ text: "deleted t1", isError: false });
    expect(del).toHaveBeenCalledWith({ transactionId: "t1" }, expect.anything());
  });

  it("a token for other arguments, another user, a made-up one or an expired one is refused", async () => {
    del.mockClear();
    const tok = tokenOf((await runBridgeTool(tools, "deleteTransaction", { transactionId: "t1" }, o)).text);
    const refused = async (args: Record<string, unknown>, over: Partial<typeof o> = {}) =>
      (await runBridgeTool(tools, "deleteTransaction", args, { ...o, ...over })).isError;
    expect(await refused({ transactionId: "t2", confirmToken: tok })).toBe(true);
    expect(await refused({ transactionId: "t1", confirmToken: tok }, { userId: "someone-else" })).toBe(true);
    expect(await refused({ transactionId: "t1", confirmToken: "9999999999999.abc" })).toBe(true);
    expect(await refused({ transactionId: "t1", confirmToken: tok }, { now: () => 1_000_000 + CONFIRM_TTL_MS + 1 })).toBe(true);
    expect(await refused({ transactionId: "t1", confirmToken: tok }, { secret: "other-secret" })).toBe(true);
    expect(del).not.toHaveBeenCalled();
  });

  it("trusting someone waits for the OK; saying no runs at once", async () => {
    expect(needsConfirm("answerContactTrust", { trust: true })).toBe(true);
    expect(needsConfirm("answerContactTrust", { trust: false })).toBe(false);
    expect(needsConfirm("manageFlightPlan", { action: "delete" })).toBe(true);
    expect(needsConfirm("manageFlightPlan", { action: "activate" })).toBe(false);
    expect(needsConfirm("logExpense", {})).toBe(false);
    expect((await runBridgeTool(tools, "answerContactTrust", { contactId: "c", trust: false }, o)).text).toBe("trust false");
    expect((await runBridgeTool(tools, "answerContactTrust", { contactId: "c", trust: true }, o)).text).toMatch(/^Not done yet/);
  });

  it("listed tools that wait for the OK take a confirmToken and say so", async () => {
    const list = await listBridgeTools(bridgeToolSet(fakeSupabase, USER));
    const deleteTx = list.find((t) => t.name === "deleteTransaction")!;
    expect((deleteTx.inputSchema.properties as Record<string, unknown>).confirmToken).toBeDefined();
    expect(deleteTx.description).toMatch(/Asks for Andrew's OK first/);
    const logExpense = list.find((t) => t.name === "logExpense")!;
    expect((logExpense.inputSchema.properties as Record<string, unknown>).confirmToken).toBeUndefined();
  });

  it("undoAIChange: the ledger's card is shown, its fingerprint is signed, and a change since is refused", async () => {
    const undoExec = vi.fn(async (a: Record<string, unknown>) => `undid ${String(a.toolCallId)} ${String(a.shownFingerprint)}`);
    const undoTools: ToolSet = {
      undoAIChange: tool({
        description: "Undo one change",
        inputSchema: z.object({ toolCallId: z.string(), shownFingerprint: z.string().optional() }),
        execute: undoExec,
      }),
    };
    let fp = "fp-1";
    const makeUndoCard = vi.fn(async () => ({ description: 'Undo "Logged an expense: Staples".', args: { toolCallId: "tc-1", shownFingerprint: fp } }));
    const u = { ...opts, makeUndoCard };
    const first = await runBridgeTool(undoTools, "undoAIChange", { toolCallId: "tc-1", shownFingerprint: "from-model" }, u);
    expect(first.text).toMatch(/Undo "Logged an expense: Staples"/);
    expect(undoExec).not.toHaveBeenCalled();
    const ok = await runBridgeTool(undoTools, "undoAIChange", { toolCallId: "tc-1", confirmToken: tokenOf(first.text) }, u);
    expect(ok.text).toBe("undid tc-1 fp-1");
    fp = "fp-2"; // the record changed after Andrew saw the card
    const again = tokenOf((await runBridgeTool(undoTools, "undoAIChange", { toolCallId: "tc-1" }, { ...u, makeUndoCard: vi.fn(async () => ({ description: "x", args: { toolCallId: "tc-1", shownFingerprint: "fp-1" } })) })).text);
    expect((await runBridgeTool(undoTools, "undoAIChange", { toolCallId: "tc-1", confirmToken: again }, u)).isError).toBe(true);
  });

  it("an undo the ledger can't do just says why", async () => {
    const makeUndoCard = vi.fn(async () => ({ description: "Undo a Flight Crew change: that change wasn't found, so approving does nothing.", args: { toolCallId: "x" } }));
    const undoTools: ToolSet = { undoAIChange: tool({ description: "Undo", inputSchema: z.object({ toolCallId: z.string() }), execute: vi.fn(async () => "never") }) };
    const out = await runBridgeTool(undoTools, "undoAIChange", { toolCallId: "x" }, { ...opts, makeUndoCard });
    expect(out).toEqual({ text: "Undo a Flight Crew change: that change wasn't found, so approving does nothing.", isError: false });
  });
});

describe("bridge route rate limit", () => {
  it("is 120 calls a minute (checkRateLimit's window is in minutes; 60 made it 120 an hour)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "../../../app/api/connector/tools/route.ts"), "utf8");
    expect(src).toMatch(/checkRateLimit\(user\.id, "connector_tool", 120, 1\)/);
  });
});
