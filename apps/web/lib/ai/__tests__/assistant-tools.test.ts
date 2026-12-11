import { describe, expect, it, vi } from "vitest";
import { toolLabel } from "@agent-runway/core/lib/ai-activity";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ASSISTANT_TOOL_NAMES, createAssistantTools, type AssistantToolDeps } from "../assistant-tools";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));

const USER = "user-1";
const RECEIPT = "11111111-1111-4111-8111-111111111111";

function deps(over: Partial<AssistantToolDeps> = {}): AssistantToolDeps {
  return {
    morningList: vi.fn(async () => ({ since: "2026-12-10T12:00:00Z", questions: [], emails: [] })),
    answerReceipt: vi.fn(async () => ({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null }) as never),
    contactTrust: vi.fn(async () => "answered" as const),
    dismissFlag: vi.fn(async () => true),
    markDone: vi.fn(async () => "2026-12-11T17:00:00.000Z"),
    filedReceipts: vi.fn(async () => []),
    ...over,
  };
}

const run = async (tools: ReturnType<typeof createAssistantTools>, name: string, args: unknown) =>
  (tools[name] as { execute: (a: unknown, o: unknown) => Promise<unknown> }).execute(args, { toolCallId: "t", messages: [] });

describe("createAssistantTools", () => {
  it("has the six tools, each labelled for AI activity", () => {
    const tools = createAssistantTools({} as SupabaseClient, USER, deps());
    expect(Object.keys(tools).sort()).toEqual([...ASSISTANT_TOOL_NAMES].sort());
    for (const n of ASSISTANT_TOOL_NAMES) expect(toolLabel(n)).not.toMatch(/^Get morning list$|^Answer receipt question$/);
    expect(toolLabel("answerReceiptQuestion")).toBe("Answered a receipt question");
  });

  it("uses the signed-in user's id, never one from the arguments", async () => {
    const d = deps();
    const tools = createAssistantTools({} as SupabaseClient, USER, d);
    await run(tools, "getMorningList", { userId: "someone-else" });
    await run(tools, "answerContactTrust", { contactId: RECEIPT, trust: true, userId: "x" });
    await run(tools, "dismissAssistantNote", { flagId: RECEIPT });
    await run(tools, "markMorningListDone", {});
    await run(tools, "getFiledReceipts", {});
    expect(d.morningList).toHaveBeenCalledWith(USER);
    expect(d.contactTrust).toHaveBeenCalledWith(USER, RECEIPT, true);
    expect(d.dismissFlag).toHaveBeenCalledWith(USER, RECEIPT);
    expect(d.markDone).toHaveBeenCalledWith(USER);
    expect(d.filedReceipts).toHaveBeenCalledWith(USER);
  });

  it("a receipt answer defaults to always, and passes category and confirm only when given", async () => {
    const d = deps();
    const tools = createAssistantTools({} as SupabaseClient, USER, d);
    await run(tools, "answerReceiptQuestion", { receiptId: RECEIPT, decision: "personal" });
    expect(d.answerReceipt).toHaveBeenLastCalledWith(USER, { receiptId: RECEIPT, decision: "personal", always: true });
    await run(tools, "answerReceiptQuestion", { receiptId: RECEIPT, decision: "business", always: false, categoryKey: "vehicle_fuel", confirm: true });
    expect(d.answerReceipt).toHaveBeenLastCalledWith(USER, {
      receiptId: RECEIPT,
      decision: "business",
      always: false,
      categoryKey: "vehicle_fuel",
      confirm: true,
    });
  });

  it("a may-already-be-in-AR reply says nothing was saved and how to go on", async () => {
    const d = deps({ answerReceipt: vi.fn(async () => ({ ok: false, needsConfirm: true, reason: "Staples $45.20 on Dec 3" }) as never) });
    const out = (await run(createAssistantTools({} as SupabaseClient, USER, d), "answerReceiptQuestion", {
      receiptId: RECEIPT,
      decision: "business",
    })) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: false, needsConfirm: true, reason: "Staples $45.20 on Dec 3" });
    expect(String(out.next)).toMatch(/Nothing was saved/);
  });

  it("gone people, gone notes and failed reads come back as plain errors", async () => {
    const d = deps({
      contactTrust: vi.fn(async () => "gone" as const),
      dismissFlag: vi.fn(async () => false),
      filedReceipts: vi.fn(async () => null),
    });
    const tools = createAssistantTools({} as SupabaseClient, USER, d);
    expect(await run(tools, "answerContactTrust", { contactId: RECEIPT, trust: false })).toMatchObject({ ok: false });
    expect(await run(tools, "dismissAssistantNote", { flagId: RECEIPT })).toMatchObject({ ok: false });
    expect(await run(tools, "getFiledReceipts", {})).toMatchObject({ ok: false });
  });
});
