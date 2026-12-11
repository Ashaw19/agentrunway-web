/** Assistant write recorder. Made-up data only; a fake admin client. */
import { describe, expect, it, vi } from "vitest";
import { UNDO_EXCLUDED, actionUndoBlocker, groupWritesIntoActions } from "@agent-runway/core/lib/ai-activity";
import { assistantToolCallId, partRecorded, recordAssistantWrites, type AssistantWrite } from "../mail/assistant-writes";

function fakeAdmin(opts: { runId?: string | null; insertError?: boolean; insertThrows?: boolean } = {}) {
  const inserted: Record<string, unknown>[][] = [];
  const runQuery = { eq: vi.fn(), gte: vi.fn(), order: vi.fn(), limit: vi.fn() } as Record<string, ReturnType<typeof vi.fn>>;
  for (const k of ["eq", "gte", "order"]) runQuery[k].mockReturnValue(runQuery);
  runQuery.limit.mockResolvedValue({ data: opts.runId ? [{ id: opts.runId }] : [], error: null });
  const admin = {
    from: vi.fn((table: string) => {
      if (table === "ai_runs") return { select: () => runQuery };
      return {
        insert: async (rows: Record<string, unknown>[]) => {
          if (opts.insertThrows) throw new Error("boom");
          inserted.push(rows);
          return { error: opts.insertError ? { code: "XX", message: "nope" } : null };
        },
      };
    }),
  };
  return { admin: admin as never, inserted, runQuery };
}

const writes: AssistantWrite[] = [
  { table: "deal_documents", rowId: "doc-1", action: "insert", before: null, after: { id: "doc-1", file_name: "offer.pdf" } },
  { table: "deal_files", rowId: "file-1", action: "insert", before: null, after: { id: "file-1" } },
  { table: "assistant_flags", rowId: "flag-1", action: "insert", before: null, after: { id: "flag-1", kind: "signed" } },
  { table: "work_contacts", rowId: "wc-1", action: "update", before: { id: "wc-1", name: "Pat" }, after: { id: "wc-1", name: "Pat Example" } },
];
const docs = writes.slice(0, 2);

describe("recordAssistantWrites", () => {
  it("writes one ordered ai_run_writes row per write", async () => {
    const { admin, inserted } = fakeAdmin({ runId: "run-9" });
    await recordAssistantWrites(admin, "user-1", "graph-msg-1", "documents", docs);
    expect(inserted).toHaveLength(1);
    const rows = inserted[0];
    expect(rows.map((r) => r.seq)).toEqual([0, 1]);
    expect(rows.map((r) => r.table_name)).toEqual(["deal_documents", "deal_files"]);
    for (const r of rows) {
      expect(r).toMatchObject({
        user_id: "user-1",
        source: "other",
        tool_name: "emailAssistant",
        tool_call_id: "graph-msg-1:documents",
        outcome: "ok",
        error_class: null,
        ai_run_id: "run-9",
      });
    }
    expect(rows[0].before_image).toBeNull();
    expect(rows[0].after_image).toEqual({ id: "doc-1", file_name: "offer.pdf" });
  });

  it("marks documents irreversible with the undo text", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "user-1", "m", "documents", docs);
    expect(inserted[0][0].irreversible_reason).toBe(UNDO_EXCLUDED.deal_documents);
  });

  it("records an update with its before image", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "user-1", "m", "people", [writes[3]]);
    expect(inserted[0][0]).toMatchObject({ row_id: "wc-1", action: "update", before_image: { id: "wc-1", name: "Pat" } });
  });

  it("leaves ai_run_id null when no recent mail-understanding run exists", async () => {
    const { admin, inserted, runQuery } = fakeAdmin({ runId: null });
    await recordAssistantWrites(admin, "user-1", "m", "documents", docs);
    expect(inserted[0][0].ai_run_id).toBeNull();
    expect(runQuery.eq).toHaveBeenCalledWith("feature", "mail-understanding");
  });

  it("links the document reader's writes to its own deal-document-reading run", async () => {
    const { admin, inserted, runQuery } = fakeAdmin({ runId: "run-doc" });
    await recordAssistantWrites(admin, "user-1", "doc:d1", "reading", [
      { table: "deal_conditions", rowId: "c1", action: "insert", before: null, after: { id: "c1" } },
    ]);
    expect(runQuery.eq).toHaveBeenCalledWith("feature", "deal-document-reading");
    expect(runQuery.eq).not.toHaveBeenCalledWith("feature", "mail-understanding");
    expect(inserted[0][0].ai_run_id).toBe("run-doc");
  });

  it("does nothing for no writes", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "user-1", "m", "documents", []);
    expect(inserted).toHaveLength(0);
  });

  it("never throws when the insert fails or throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(recordAssistantWrites(fakeAdmin({ insertError: true }).admin, "u", "m", "documents", docs)).resolves.toBeUndefined();
    await expect(recordAssistantWrites(fakeAdmin({ insertThrows: true }).admin, "u", "m", "documents", docs)).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it("gives each part its own tool_call_id; people rows have no irreversible text", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "u", "m1", "people", [writes[3]]);
    await recordAssistantWrites(admin, "u", "m1", "flags", [writes[2]]);
    expect(inserted[0][0]).toMatchObject({ tool_call_id: "m1:people", irreversible_reason: null });
    expect(inserted[1][0]).toMatchObject({ tool_call_id: "m1:flags", irreversible_reason: UNDO_EXCLUDED.assistant_flags });
  });

  it("marks deal_files with the undo text", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "u", "m", "documents", [{ table: "deal_files", rowId: "f1", action: "insert", before: null, after: { id: "f1" } }]);
    expect(inserted[0][0].irreversible_reason).toBe(UNDO_EXCLUDED.deal_files);
  });

  it("hashes a long id: 120 chars or fewer, distinct per message, stable, short ids unchanged", () => {
    const a = "x".repeat(140) + "a".repeat(10);
    const b = "x".repeat(140) + "b".repeat(10);
    const id = assistantToolCallId(a, "people");
    expect(id.length).toBeLessThanOrEqual(120);
    expect(id.endsWith(":people")).toBe(true);
    expect(id).not.toBe(assistantToolCallId(b, "people"));
    expect(id).toBe(assistantToolCallId(a, "people"));
    expect(assistantToolCallId("short", "flags")).toBe("short:flags");
  });

  it("the reading part takes documents, conditions and flags under doc:<id>", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "u", "doc:d1", "reading", [
      { table: "deal_documents", rowId: "d1", action: "update", before: { id: "d1" }, after: { id: "d1", read_status: "read" } },
      { table: "deal_conditions", rowId: "c1", action: "insert", before: null, after: { id: "c1" } },
      { table: "assistant_flags", rowId: "f1", action: "insert", before: null, after: { id: "f1" } },
    ]);
    expect(inserted[0].map((r) => r.table_name)).toEqual(["deal_documents", "deal_conditions", "assistant_flags"]);
    expect(inserted[0][1]).toMatchObject({ tool_call_id: "doc:d1:reading", irreversible_reason: UNDO_EXCLUDED.deal_conditions });
  });

  it("skips and logs a write whose table does not match the part", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "u", "m", "people", [writes[0], writes[3]]);
    expect(inserted[0].map((r) => r.table_name)).toEqual(["work_contacts"]);
    expect(inserted[0][0].seq).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("new mail parts", () => {
  it("records a timeline write to clients, skips a receipt write to clients", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { admin, inserted } = fakeAdmin();
    const w = (table: AssistantWrite["table"]): AssistantWrite => ({ table, rowId: "r1", action: "update", before: { id: "r1" }, after: { id: "r1" } });
    await recordAssistantWrites(admin, "u", "m", "timeline", [w("contact_activities"), w("clients")]);
    expect(inserted[0].map((r) => r.table_name)).toEqual(["contact_activities", "clients"]);
    await recordAssistantWrites(admin, "u", "m", "receipt", [w("clients"), w("mail_receipts"), w("vendor_rules")]);
    expect(inserted[1].map((r) => r.table_name)).toEqual(["mail_receipts", "vendor_rules"]);
    expect(inserted[1][0].irreversible_reason).toBe(UNDO_EXCLUDED.mail_receipts);
    expect(inserted[1][1].irreversible_reason).toBe("Your standing business or personal answer for a vendor; answer again to change it.");
    warn.mockRestore();
  });

  it("allows the documented tables per part", async () => {
    const { admin, inserted } = fakeAdmin();
    const w = (table: AssistantWrite["table"]): AssistantWrite => ({ table, rowId: "r", action: "insert", before: null, after: { id: "r" } });
    await recordAssistantWrites(admin, "u", "m", "client", [w("clients")]);
    await recordAssistantWrites(admin, "u", "m", "memory", [w("client_notes"), w("contact_tasks")]);
    await recordAssistantWrites(admin, "u", "m", "deal", [w("pipeline_deals"), w("transactions")]);
    await recordAssistantWrites(admin, "u", "m", "expense", [w("receipt_expenses")]);
    expect(inserted.map((r) => r.length)).toEqual([1, 2, 2, 1]);
    expect(inserted[0][0].tool_call_id).toBe("m:client");
  });
});

describe("expense part", () => {
  it("skips receipt_expenses under receipt, records it under expense, and that action is undoable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { admin, inserted } = fakeAdmin();
    const exp: AssistantWrite = { table: "receipt_expenses", rowId: "e1", action: "insert", before: null, after: { id: "e1", vendor: "Made Up Supply" } };
    await recordAssistantWrites(admin, "u", "m", "receipt", [exp]);
    expect(inserted).toHaveLength(0);
    await recordAssistantWrites(admin, "u", "m", "expense", [exp]);
    expect(inserted[0][0]).toMatchObject({ table_name: "receipt_expenses", tool_call_id: "m:expense", irreversible_reason: null });
    const row = { ...inserted[0][0], id: "w1", created_at: new Date().toISOString(), undone_at: null } as never;
    expect(actionUndoBlocker(groupWritesIntoActions([row])[0])).toBeNull();
    warn.mockRestore();
  });
});

describe("partRecorded", () => {
  function ledger(result: { data?: unknown; error?: unknown } | "throw") {
    const q: Record<string, ReturnType<typeof vi.fn>> = { eq: vi.fn(), limit: vi.fn() };
    q.eq.mockReturnValue(q);
    q.limit.mockImplementation(async () => { if (result === "throw") throw new Error("x"); return result; });
    return { admin: { from: vi.fn(() => ({ select: () => q })) } as never, q };
  }
  it("is true when a row exists, queried by user and tool_call_id", async () => {
    const { admin, q } = ledger({ data: [{ id: "w1" }], error: null });
    expect(await partRecorded(admin, "u", "m", "deal")).toBe(true);
    expect(q.eq).toHaveBeenCalledWith("user_id", "u");
    expect(q.eq).toHaveBeenCalledWith("tool_call_id", "m:deal");
  });
  it("is false with no row, and false on an error without throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await partRecorded(ledger({ data: [], error: null }).admin, "u", "m", "deal")).toBe(false);
    expect(await partRecorded(ledger({ data: null, error: { code: "XX", message: "nope" } }).admin, "u", "m", "deal")).toBe(false);
    expect(await partRecorded(ledger("throw").admin, "u", "m", "deal")).toBe(false);
    warn.mockRestore();
  });
});
