import { describe, expect, it, vi } from "vitest";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { toolLabel } from "@agent-runway/core/lib/ai-activity";
import { BRIDGE_EXCLUDED, bridgeToolSet, isDestructiveTool, isReadOnlyTool, listBridgeTools, runBridgeTool } from "../bridge";
import { createAgentTools } from "@/lib/ai/tools";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));

const USER = "user-1";
const fakeSupabase = {} as SupabaseClient;
const opts = { toolCallId: "connector-1", undoClient: {} as never, userId: USER };

describe("bridgeToolSet / listBridgeTools", () => {
  it("offers Flight Crew's tools minus the ones the connector has natively", async () => {
    const list = await listBridgeTools(bridgeToolSet(fakeSupabase, USER));
    const names = list.map((t) => t.name);
    for (const n of BRIDGE_EXCLUDED) expect(names).not.toContain(n);
    for (const n of ["createClient", "recordTransaction", "deleteTransaction", "logExpense", "getAIActivity", "undoAIChange", "getMorningList", "answerReceiptQuestion"]) {
      expect(names).toContain(n);
    }
    expect(names.length).toBeGreaterThan(70);
  });

  it("every excluded name is a real Flight Crew tool (no stale exclusions)", () => {
    const all = Object.keys(createAgentTools(fakeSupabase, USER));
    for (const n of BRIDGE_EXCLUDED) expect(all, n).toContain(n);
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

  it("undoAIChange runs on the ledger's card, not the model's arguments", async () => {
    const undoExec = vi.fn(async (a: Record<string, unknown>) => `undid ${String(a.toolCallId)} ${String(a.shownFingerprint)}`);
    const undoTools: ToolSet = {
      undoAIChange: tool({
        description: "Undo one change",
        inputSchema: z.object({ toolCallId: z.string(), shownFingerprint: z.string().optional() }),
        execute: undoExec,
      }),
    };
    const makeUndoCard = vi.fn(async () => ({ description: 'Undo "Logged an expense: Staples".', args: { toolCallId: "tc-1", shownFingerprint: "fp-ledger" } }));
    const out = await runBridgeTool(undoTools, "undoAIChange", { toolCallId: "tc-1", shownFingerprint: "fp-from-model" }, { ...opts, makeUndoCard });
    expect(makeUndoCard).toHaveBeenCalledWith(opts.undoClient, USER, { toolCallId: "tc-1", shownFingerprint: "fp-from-model" });
    expect(undoExec).toHaveBeenCalledWith({ toolCallId: "tc-1", shownFingerprint: "fp-ledger" }, expect.anything());
    expect(out.text).toBe('Undo "Logged an expense: Staples".\nundid tc-1 fp-ledger');
  });
});
