/** Assistant write recorder. Made-up data only; a fake admin client. */
import { describe, expect, it, vi } from "vitest";
import { UNDO_EXCLUDED } from "@agent-runway/core/lib/ai-activity";
import { assistantToolCallId, recordAssistantWrites, type AssistantWrite } from "../mail/assistant-writes";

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
  { table: "assistant_flags", rowId: "flag-1", action: "insert", before: null, after: { id: "flag-1", kind: "signed" } },
  { table: "work_contacts", rowId: "wc-1", action: "update", before: { id: "wc-1", name: "Pat" }, after: { id: "wc-1", name: "Pat Example" } },
];

describe("recordAssistantWrites", () => {
  it("writes one ordered ai_run_writes row per write", async () => {
    const { admin, inserted } = fakeAdmin({ runId: "run-9" });
    await recordAssistantWrites(admin, "user-1", "graph-msg-1", "documents", writes);
    expect(inserted).toHaveLength(1);
    const rows = inserted[0];
    expect(rows.map((r) => r.seq)).toEqual([0, 1, 2]);
    expect(rows.map((r) => r.table_name)).toEqual(["deal_documents", "assistant_flags", "work_contacts"]);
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
    expect(rows[2]).toMatchObject({ row_id: "wc-1", action: "update", before_image: { id: "wc-1", name: "Pat" } });
    expect(rows[0].before_image).toBeNull();
    expect(rows[0].after_image).toEqual({ id: "doc-1", file_name: "offer.pdf" });
  });

  it("marks documents and flags irreversible with the undo text, others not", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "user-1", "m", "documents", writes);
    const rows = inserted[0];
    expect(rows[0].irreversible_reason).toBe(UNDO_EXCLUDED.deal_documents);
    expect(rows[1].irreversible_reason).toBe(UNDO_EXCLUDED.assistant_flags);
    expect(rows[2].irreversible_reason).toBeNull();
  });

  it("leaves ai_run_id null when no recent mail-understanding run exists", async () => {
    const { admin, inserted, runQuery } = fakeAdmin({ runId: null });
    await recordAssistantWrites(admin, "user-1", "m", "documents", writes);
    expect(inserted[0][0].ai_run_id).toBeNull();
    expect(runQuery.eq).toHaveBeenCalledWith("feature", "mail-understanding");
  });

  it("does nothing for no writes", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "user-1", "m", "documents", []);
    expect(inserted).toHaveLength(0);
  });

  it("never throws when the insert fails or throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(recordAssistantWrites(fakeAdmin({ insertError: true }).admin, "u", "m", "documents", writes)).resolves.toBeUndefined();
    await expect(recordAssistantWrites(fakeAdmin({ insertThrows: true }).admin, "u", "m", "documents", writes)).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it("gives each part its own tool_call_id; people rows have no irreversible text", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "u", "m1", "people", [writes[2]]);
    await recordAssistantWrites(admin, "u", "m1", "flags", [writes[1]]);
    expect(inserted[0][0]).toMatchObject({ tool_call_id: "m1:people", irreversible_reason: null });
    expect(inserted[1][0]).toMatchObject({ tool_call_id: "m1:flags", irreversible_reason: UNDO_EXCLUDED.assistant_flags });
  });

  it("marks deal_files with the undo text", async () => {
    const { admin, inserted } = fakeAdmin();
    await recordAssistantWrites(admin, "u", "m", "documents", [{ table: "deal_files", rowId: "f1", action: "insert", before: null, after: { id: "f1" } }]);
    expect(inserted[0][0].irreversible_reason).toBe(UNDO_EXCLUDED.deal_files);
  });

  it("truncates a long id to 120 characters keeping the suffix", () => {
    const id = assistantToolCallId("x".repeat(150), "people");
    expect(id).toHaveLength(120);
    expect(id.endsWith(":people")).toBe(true);
  });
});
