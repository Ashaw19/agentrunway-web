/** Receipts from email. Made-up data only; an in-memory fake admin client with storage. */
import { describe, expect, it, vi } from "vitest";
import { applyReceipt, distinctiveWords } from "../mail/apply-receipt";
import { deterministicId, type ApplyReceiptInput } from "../mail/apply-message";
import { actionUndoBlocker, groupWritesIntoActions } from "@agent-runway/core/lib/ai-activity";
import type { AiRunWrite } from "@agent-runway/core/types/database";

type Row = Record<string, unknown>;
type Err = { code?: string; message: string };

const USER = "user-1";
const GRAPH = "graph-rcpt";
const MAIL_ID = "mail-1";

function fakeDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const rows = (t: string) => (tables[t] ??= []);
  const calls: Array<{ table: string; op: string }> = [];
  const uploads: Array<{ path: string; contentType?: string; upsert?: boolean }> = [];
  let uploadError: Err | null = null;
  const afterInsert: Record<string, (row: Row) => void> = {};
  let n = 0;

  function builder(table: string) {
    let op: "select" | "insert" | "update" = "select";
    let payload: Row[] = [];
    let patch: Row = {};
    const filters: Array<(r: Row) => boolean> = [];
    let max = Infinity;
    const run = (): { data: Row[] | null; error: Err | null } => {
      calls.push({ table, op });
      const match = (r: Row) => filters.every((f) => f(r));
      if (op === "insert") {
        const made: Row[] = [];
        for (const r of payload) {
          if (r.id && rows(table).some((x) => x.id === r.id)) return { data: null, error: { code: "23505", message: "duplicate key" } };
          const row: Row = { id: r.id ?? `${table}-${++n}`, ...r };
          rows(table).push(row);
          afterInsert[table]?.(row);
          made.push({ ...row });
        }
        return { data: made, error: null };
      }
      if (op === "update") {
        const hit = rows(table).filter(match);
        for (const r of hit) Object.assign(r, patch);
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      return { data: rows(table).filter(match).slice(0, max).map((r) => ({ ...r })), error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q,
      insert: (r: Row | Row[]) => ((op = "insert"), (payload = Array.isArray(r) ? r : [r]), q),
      update: (p: Row) => ((op = "update"), (patch = p), q),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
      gte: () => q,
      order: () => q,
      limit: (k: number) => ((max = k), q),
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error };
      },
      single: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error: error ?? (data?.[0] ? null : { code: "PGRST116", message: "no rows" }) };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
    };
    return q;
  }

  const admin = {
    from: (table: string) => builder(table),
    storage: {
      from: () => ({
        upload: async (path: string, _bytes: unknown, opts: { contentType?: string; upsert?: boolean }) => {
          uploads.push({ path, contentType: opts?.contentType, upsert: opts?.upsert });
          return { data: uploadError ? null : { path }, error: uploadError };
        },
      }),
    },
  };
  return {
    admin: admin as never,
    rows,
    calls,
    uploads,
    onInsert: (table: string, fn: (row: Row) => void) => (afterInsert[table] = fn),
    failUpload: (e: Err) => (uploadError = e),
    ledger: (part: string) => rows("ai_run_writes").filter((r) => r.tool_call_id === `${GRAPH}:${part}`),
    writes: () => calls.filter((c) => c.op !== "select" && c.table !== "ai_run_writes"),
  };
}

type Db = ReturnType<typeof fakeDb>;

const RECEIPT = {
  vendor: "Staples Canada",
  total: "$113.00",
  hst: "$14.74",
  businessOrPersonal: "business" as const,
  quote: "Total $113.00 HST $14.74",
  receiptDate: "2026-03-05",
  categoryKey: "office_supplies",
};

const PDF = { id: "att-1", name: "receipt.pdf", contentType: "application/pdf", size: 5000, isInline: false };
const PNG = { id: "att-2", name: "scan.png", contentType: "image/png", size: 8000, isInline: false };

function build(db: Db, over: Partial<Omit<ApplyReceiptInput, "receipt">> & { receipt?: Partial<ApplyReceiptInput["receipt"]> } = {}) {
  const getAttachmentBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: "application/pdf" }));
  const { receipt, ...rest } = over;
  const input: ApplyReceiptInput = {
    admin: db.admin,
    graph: { getAttachmentBytes },
    accessToken: "tok",
    userId: USER,
    message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-09T12:00:00.000Z", attachments: [] },
    receipt: { ...RECEIPT, ...receipt },
    decision: "business",
    decidedBy: "assistant",
    ...rest,
  };
  return { input, getAttachmentBytes };
}

function expenseAction(db: Db) {
  const writes = db.ledger("expense").map((r, i) => ({ id: `w-${i}`, created_at: "2026-03-11T15:00:00Z", undone_at: null, ...r })) as unknown as AiRunWrite[];
  return groupWritesIntoActions(writes)[0]!;
}

describe("applyReceipt", () => {
  it("business: one mail_receipts row and one expense, tax as printed, no source key", async () => {
    const db = fakeDb();
    await applyReceipt(build(db).input);

    const [mr] = db.rows("mail_receipts");
    expect(db.rows("mail_receipts")).toHaveLength(1);
    expect(mr).toMatchObject({
      id: deterministicId(GRAPH, "receipt", 0),
      user_id: USER,
      mail_message_id: MAIL_ID,
      vendor: "Staples Canada",
      vendor_key: "staples canada",
      total: 113,
      hst: 14.74,
      receipt_date: "2026-03-05",
      category_key: "office_supplies",
      decision: "business",
      decided_by: "assistant",
      expense_id: deterministicId(GRAPH, "expense", 0),
    });

    const [ex] = db.rows("receipt_expenses");
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(ex).toMatchObject({
      id: deterministicId(GRAPH, "expense", 0),
      user_id: USER,
      vendor: "Staples Canada",
      expense_date: "2026-03-05",
      total_amount: 113,
      tax_amount: 14.74,
      subtotal: 98.26,
      category_key: "office_supplies",
      notes: "From email",
      currency: "CAD",
    });
    expect(ex).not.toHaveProperty("source");
    expect(ex).not.toHaveProperty("statement_line_id");
    expect(ex).not.toHaveProperty("receipt_path");
    expect(db.ledger("receipt").map((r) => r.table_name)).toEqual(["mail_receipts"]);
    expect(db.ledger("expense").map((r) => r.table_name)).toEqual(["receipt_expenses"]);
  });

  it("an HST that is null stays null and is never computed", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { receipt: { hst: null } }).input);
    const [ex] = db.rows("receipt_expenses");
    expect(ex.tax_amount).toBeNull();
    expect(ex.subtotal).toBeNull();
    expect(db.rows("mail_receipts")[0]!.hst).toBeNull();
  });

  it("uses the Atlantic day of received_at when the receipt has no date", async () => {
    const db = fakeDb();
    // 02:30 UTC on the 10th is still the 9th in Halifax.
    await applyReceipt(
      build(db, {
        receipt: { receiptDate: null },
        message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-10T02:30:00.000Z", attachments: [] },
      }).input,
    );
    expect(db.rows("receipt_expenses")[0]!.expense_date).toBe("2026-03-09");
    expect(db.rows("mail_receipts")[0]!.receipt_date).toBeNull();
  });

  it("parses thousands commas, a leading $ and CAD", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { receipt: { total: "CAD $1,234.50", hst: "$161.02" } }).input);
    expect(db.rows("receipt_expenses")[0]).toMatchObject({ total_amount: 1234.5, tax_amount: 161.02 });
  });

  it("an existing same-vendor, same-day, same-total expense blocks a second and makes it ask", async () => {
    const db = fakeDb({
      receipt_expenses: [{ id: "hand-1", user_id: USER, vendor: "Staples Canada", expense_date: "2026-03-05", total_amount: 113 }],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    const [mr] = db.rows("mail_receipts");
    expect(mr).toMatchObject({ decision: "ask", decided_by: "assistant" });
    expect(mr.expense_id ?? null).toBeNull();
    expect(db.ledger("expense")).toHaveLength(0);
    expect(db.ledger("receipt")).toHaveLength(1);
  });

  it("catches a duplicate written differently (STAPLES CANADA INC vs Staples Canada)", async () => {
    const db = fakeDb({
      receipt_expenses: [{ id: "stmt-1", user_id: USER, vendor: "STAPLES CANADA INC", expense_date: "2026-03-05", total_amount: 113 }],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]!.expense_id ?? null).toBeNull();
  });

  it("a different total, a far-off date with another vendor, or another user's row is not a duplicate", async () => {
    const db = fakeDb({
      receipt_expenses: [
        { id: "a", user_id: USER, vendor: "Other Shop", expense_date: "2026-03-06", total_amount: 113 },
        { id: "b", user_id: USER, vendor: "Staples Canada", expense_date: "2026-01-20", total_amount: 113 },
        { id: "c", user_id: USER, vendor: "Staples Canada", expense_date: "2026-03-05", total_amount: 99 },
        { id: "d", user_id: "other-user", vendor: "Staples Canada", expense_date: "2026-03-05", total_amount: 113 },
      ],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(5);
  });

  it("personal writes only mail_receipts", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { decision: "personal" }).input);
    expect(db.writes().map((w) => w.table)).toEqual(["mail_receipts"]);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "personal" });
    expect(db.rows("mail_receipts")[0]!.expense_id ?? null).toBeNull();
    expect(db.ledger("expense")).toHaveLength(0);
  });

  it("ask writes only mail_receipts", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { decision: "ask" }).input);
    expect(db.writes().map((w) => w.table)).toEqual(["mail_receipts"]);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", decided_by: "assistant" });
  });

  it("records decidedBy vendor_rule", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { decidedBy: "vendor_rule" }).input);
    expect(db.rows("mail_receipts")[0]!.decided_by).toBe("vendor_rule");
  });

  it("an unparsable total becomes ask and writes no expense", async () => {
    for (const total of ["about a hundred", "-5.00", "0", "12.345", "$"]) {
      const db = fakeDb();
      await applyReceipt(build(db, { receipt: { total } }).input);
      expect(db.rows("mail_receipts")[0]!.decision).toBe("ask");
      expect(db.rows("receipt_expenses")).toHaveLength(0);
    }
  });

  it("tax above the total sets tax null and decision ask", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { receipt: { total: "$10.00", hst: "$14.74" } }).input);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", hst: null });
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });

  it("a business receipt with no category becomes ask", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { receipt: { categoryKey: null } }).input);
    expect(db.rows("mail_receipts")[0]!.decision).toBe("ask");
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });

  it("uploads the first non-inline PDF or image and sets receipt_path", async () => {
    const db = fakeDb();
    const { input, getAttachmentBytes } = build(db, {
      message: {
        id: MAIL_ID,
        graph_id: GRAPH,
        received_at: "2026-03-09T12:00:00.000Z",
        attachments: [
          { id: "logo", name: "logo.png", contentType: "image/png", size: 900, isInline: true },
          { id: "big", name: "huge.pdf", contentType: "application/pdf", size: 11 * 1024 * 1024, isInline: false },
          { id: "doc", name: "a.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 100, isInline: false },
          PNG,
          PDF,
        ],
      },
    });
    await applyReceipt(input);
    const exId = deterministicId(GRAPH, "expense", 0);
    expect(getAttachmentBytes).toHaveBeenCalledTimes(1);
    expect(getAttachmentBytes).toHaveBeenCalledWith("tok", GRAPH, "att-2");
    expect(db.uploads).toEqual([{ path: `${USER}/${exId}.png`, contentType: "image/png", upsert: false }]);
    expect(db.rows("receipt_expenses")[0]!.receipt_path).toBe(`${USER}/${exId}.png`);
  });

  it("stores a PDF as .pdf", async () => {
    const db = fakeDb();
    await applyReceipt(build(db, { message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-09T12:00:00.000Z", attachments: [PDF] } }).input);
    expect(db.uploads[0]).toMatchObject({ path: `${USER}/${deterministicId(GRAPH, "expense", 0)}.pdf`, contentType: "application/pdf" });
  });

  it("an upload failure still inserts the expense, without receipt_path, and logs no content", async () => {
    const db = fakeDb();
    db.failUpload({ code: "500", message: "Staples secret detail" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await applyReceipt(build(db, { message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-09T12:00:00.000Z", attachments: [PDF] } }).input);
    const logged = JSON.stringify([...warn.mock.calls, ...err.mock.calls]);
    warn.mockRestore();
    err.mockRestore();
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("receipt_expenses")[0]).not.toHaveProperty("receipt_path");
    expect(logged).not.toContain("Staples");
    expect(logged).not.toContain("secret");
  });

  it("a failed download still inserts the expense without receipt_path", async () => {
    const db = fakeDb();
    const { input, getAttachmentBytes } = build(db, { message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-09T12:00:00.000Z", attachments: [PDF] } });
    getAttachmentBytes.mockRejectedValueOnce(new Error("graph down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await applyReceipt(input);
    warn.mockRestore();
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("receipt_expenses")[0]).not.toHaveProperty("receipt_path");
  });

  it("an upload that says the object already exists counts as stored", async () => {
    const db = fakeDb();
    db.failUpload({ code: "409", message: "The resource already exists" });
    await applyReceipt(build(db, { message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-09T12:00:00.000Z", attachments: [PDF] } }).input);
    expect(db.rows("receipt_expenses")[0]!.receipt_path).toBe(`${USER}/${deterministicId(GRAPH, "expense", 0)}.pdf`);
  });

  it("a repeat call writes nothing new", async () => {
    const db = fakeDb();
    const { input } = build(db, { message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-09T12:00:00.000Z", attachments: [PDF] } });
    await applyReceipt(input);
    const writes = db.writes().length;
    const ledger = db.rows("ai_run_writes").length;
    const uploads = db.uploads.length;
    await applyReceipt(input);
    expect(db.writes().length).toBe(writes);
    expect(db.rows("ai_run_writes")).toHaveLength(ledger);
    expect(db.uploads).toHaveLength(uploads);
    expect(db.rows("mail_receipts")).toHaveLength(1);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
  });

  it("a run that died after the expense insert finishes: sets expense_id and records the ledger", async () => {
    const exId = deterministicId(GRAPH, "expense", 0);
    const db = fakeDb({
      mail_receipts: [
        { id: deterministicId(GRAPH, "receipt", 0), user_id: USER, mail_message_id: MAIL_ID, vendor: "Staples Canada", vendor_key: "staples canada", total: 113, hst: 14.74, decision: "business", decided_by: "assistant", expense_id: null },
      ],
      receipt_expenses: [
        { id: exId, user_id: USER, vendor: "Staples Canada", expense_date: "2026-03-05", total_amount: 113, tax_amount: 14.74, category_key: "office_supplies", notes: "From email", currency: "CAD" },
      ],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]!.expense_id).toBe(exId);
    expect(db.ledger("receipt")).toHaveLength(1);
    expect(db.ledger("expense")).toHaveLength(1);
  });

  it("our own expense never counts as someone else's duplicate on a retry", async () => {
    const db = fakeDb();
    await applyReceipt(build(db).input);
    // Ledger rows lost, mail_receipts expense_id lost: the retry must still link, not treat our row as a duplicate.
    db.rows("ai_run_writes").splice(0);
    db.rows("mail_receipts")[0]!.expense_id = null;
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]!.expense_id).toBe(deterministicId(GRAPH, "expense", 0));
    expect(db.ledger("expense")).toHaveLength(1);
  });

  it("the recorded expense action is undoable on its own", async () => {
    const db = fakeDb();
    await applyReceipt(build(db).input);
    expect(actionUndoBlocker(expenseAction(db), new Date("2026-03-11T16:00:00Z"))).toBeNull();
  });

  it("an active recurring expense for the vendor makes it ask, whatever the amount", async () => {
    const db = fakeDb({ recurring_expenses: [{ id: "r1", user_id: USER, name: "STAPLES CANADA INC", amount: 5, is_active: true, end_date: null }] });
    await applyReceipt(build(db).input);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", decided_by: "assistant" });
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });

  it("a recurring expense that ended before the receipt date does not block", async () => {
    const db = fakeDb({ recurring_expenses: [{ id: "r1", user_id: USER, name: "Staples Canada", amount: 5, is_active: true, end_date: "2026-02-28" }] });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
  });

  it("an inactive, another user's or a different vendor's recurring expense does not block", async () => {
    const db = fakeDb({
      recurring_expenses: [
        { id: "r1", user_id: USER, name: "Staples Canada", is_active: false, end_date: null },
        { id: "r2", user_id: "other-user", name: "Staples Canada", is_active: true, end_date: null },
        { id: "r3", user_id: USER, name: "Bell Mobility", is_active: true, end_date: null },
      ],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
  });

  it("records the re-read row as the after image (a trigger's statement_line_id shows up)", async () => {
    const db = fakeDb();
    db.onInsert("receipt_expenses", (row) => {
      row.statement_line_id = "line-1";
    });
    await applyReceipt(build(db).input);
    expect((db.ledger("expense")[0]!.after_image as Row).statement_line_id).toBe("line-1");
    expect(actionUndoBlocker(expenseAction(db), new Date("2026-03-11T16:00:00Z"))).not.toBeNull();
  });

  it("a stored business row with a zero total or no category inserts no expense on the repeat path", async () => {
    for (const bad of [{ total: 0, category_key: "office_supplies" }, { total: 113, category_key: null }]) {
      const db = fakeDb({
        mail_receipts: [{ id: "m1", user_id: USER, mail_message_id: MAIL_ID, vendor: "Staples Canada", vendor_key: "staples canada", hst: null, decision: "business", decided_by: "assistant", ...bad }],
      });
      await applyReceipt(build(db).input);
      expect(db.rows("receipt_expenses")).toHaveLength(0);
    }
  });

  // ── final review fixes ──

  it("H: an expense recorded and then undone is not made again", async () => {
    const db = fakeDb();
    await applyReceipt(build(db).input);
    // Undo removed the row and stamped the ledger.
    db.rows("receipt_expenses").splice(0);
    for (const w of db.ledger("expense")) w.undone_at = "2026-03-11T16:00:00Z";
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(0);
    expect(db.ledger("expense")).toHaveLength(1);
  });

  it("J: a mail receipt from another email with the same vendor and total within 35 days asks", async () => {
    const other = { id: "mr-other", user_id: USER, mail_message_id: "mail-0", vendor: "STAPLES CANADA INC", vendor_key: "staples canada", total: 113, receipt_date: "2026-02-01", decision: "personal" };
    const db = fakeDb({ mail_receipts: [other] });
    await applyReceipt(build(db).input);
    expect(db.rows("mail_receipts").find((r) => r.mail_message_id === MAIL_ID)).toMatchObject({ decision: "ask" });
    expect(db.rows("receipt_expenses")).toHaveLength(0);

    // 36 days apart is a new bill.
    const far = fakeDb({ mail_receipts: [{ ...other, receipt_date: "2026-01-28" }] });
    await applyReceipt(build(far).input);
    expect(far.rows("receipt_expenses")).toHaveLength(1);
  });

  it("J: a mail receipt with no printed date is placed on the day it was stored", async () => {
    const db = fakeDb({
      mail_receipts: [{ id: "mr-other", user_id: USER, mail_message_id: "mail-0", vendor_key: "staples canada", total: 113, receipt_date: null, created_at: "2026-03-20T15:00:00.000Z" }],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });

  it("J: an expense with the same vendor and total within 35 days asks", async () => {
    const db = fakeDb({ receipt_expenses: [{ id: "hand-1", user_id: USER, vendor: "Staples", expense_date: "2026-04-09", total_amount: 113 }] });
    // Staples vs Staples Canada are different keys: only the same key counts.
    await applyReceipt(build(db, { receipt: { vendor: "Staples" } }).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask" });
  });

  it("J: an expense on the same day with the same total asks, whatever the vendor", async () => {
    const db = fakeDb({ receipt_expenses: [{ id: "stmt-1", user_id: USER, vendor: "SQ *SOMETHING ELSE", expense_date: "2026-03-05", total_amount: 113 }] });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask" });
  });

  it("J: an active recurring expense of the same amount asks, whatever its name", async () => {
    for (const amount of [113, 113.01, 112.99]) {
      const db = fakeDb({ recurring_expenses: [{ id: "r1", user_id: USER, name: "Office things", amount, is_active: true, end_date: null }] });
      await applyReceipt(build(db).input);
      expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask" });
      expect(db.rows("receipt_expenses")).toHaveLength(0);
    }
    for (const row of [
      { amount: 113.02, is_active: true, end_date: null },
      { amount: 113, is_active: false, end_date: null },
      { amount: 113, is_active: true, end_date: "2026-03-01" },
    ]) {
      const db = fakeDb({ recurring_expenses: [{ id: "r1", user_id: USER, name: "Office things", ...row }] });
      await applyReceipt(build(db).input);
      expect(db.rows("receipt_expenses")).toHaveLength(1);
    }
  });

  it("J: our own rows never block a retry", async () => {
    const db = fakeDb();
    await applyReceipt(build(db).input);
    // The expense insert is lost (say the run died before it): the retry must make it.
    db.rows("receipt_expenses").splice(0);
    db.rows("ai_run_writes").splice(0);
    db.rows("mail_receipts")[0]!.expense_id = null;
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business" });
  });

  it("J: a stored business row whose expense now has a twin turns to ask on the repeat path", async () => {
    const db = fakeDb({
      mail_receipts: [{ id: deterministicId(GRAPH, "receipt", 0), user_id: USER, mail_message_id: MAIL_ID, vendor: "Staples Canada", vendor_key: "staples canada", total: 113, hst: null, receipt_date: "2026-03-05", category_key: "office_supplies", decision: "business", decided_by: "assistant" }],
      receipt_expenses: [{ id: "hand-1", user_id: USER, vendor: "Staples Canada", expense_date: "2026-03-05", total_amount: 113 }],
    });
    await applyReceipt(build(db).input);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask" });
  });

  it("K: a receipt date more than 60 days before the email, or after it, gives way to the received day", async () => {
    for (const receiptDate of ["2026-01-07", "2025-03-05", "2026-03-10"]) {
      const db = fakeDb();
      await applyReceipt(build(db, { receipt: { receiptDate } }).input);
      expect(db.rows("receipt_expenses")[0]!.expense_date).toBe("2026-03-09");
      expect(db.rows("mail_receipts")[0]!.receipt_date).toBeNull();
    }
    for (const receiptDate of ["2026-01-08", "2026-03-09"]) {
      const db = fakeDb();
      await applyReceipt(build(db, { receipt: { receiptDate } }).input);
      expect(db.rows("receipt_expenses")[0]!.expense_date).toBe(receiptDate);
      expect(db.rows("mail_receipts")[0]!.receipt_date).toBe(receiptDate);
    }
  });

  it("K: the window uses the Atlantic received day", async () => {
    // 02:30 UTC on the 10th is the 9th in Halifax: the 10th is after it.
    const db = fakeDb();
    await applyReceipt(
      build(db, {
        receipt: { receiptDate: "2026-03-10" },
        message: { id: MAIL_ID, graph_id: GRAPH, received_at: "2026-03-10T02:30:00.000Z", attachments: [] },
      }).input,
    );
    expect(db.rows("receipt_expenses")[0]!.expense_date).toBe("2026-03-09");
  });

  it("re-review 5: the repeat path never overwrites Andrew's own answer", async () => {
    const stored = { id: deterministicId(GRAPH, "receipt", 0), user_id: USER, mail_message_id: MAIL_ID, vendor: "Staples Canada", vendor_key: "staples canada", total: 113, hst: null, receipt_date: "2026-03-05", category_key: "office_supplies", decision: "business" };
    const twin = { id: "hand-1", user_id: USER, vendor: "Staples Canada", expense_date: "2026-03-05", total_amount: 113 };
    const db = fakeDb({ mail_receipts: [{ ...stored, decided_by: "andrew" }], receipt_expenses: [twin] });
    await applyReceipt(build(db).input);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew" });
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    for (const by of ["assistant", "vendor_rule"]) {
      const db2 = fakeDb({ mail_receipts: [{ ...stored, decided_by: by }], receipt_expenses: [twin] });
      await applyReceipt(build(db2).input);
      expect(db2.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", decided_by: "assistant" });
    }
  });

  describe("bills a recurring expense already counts (2026-12-11)", () => {
    const recurring = (over: Row = {}): Row => ({ id: "r1", user_id: USER, name: "Staples", amount: 113, is_active: true, start_date: null, end_date: null, ...over });
    const stored = [{ id: MAIL_ID, user_id: USER, subject: "Your receipt", from_name: "Staples", from_address: "billing@example.test", received_at: "2026-03-09T12:00:00.000Z", body_text: "Total $113.00" }];

    it("a certain match (same amount, a shared name word) is settled business and filed, with no expense and no question", async () => {
      const db = fakeDb({ recurring_expenses: [recurring()], mail_messages: stored });
      await applyReceipt(build(db).input);
      expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "assistant" });
      expect(db.rows("mail_receipts")[0]!.expense_id ?? null).toBeNull();
      expect(db.rows("receipt_expenses")).toHaveLength(0);
      expect(db.rows("filed_receipts")).toEqual([
        expect.objectContaining({
          id: deterministicId(GRAPH, "filed", 0),
          mail_message_id: MAIL_ID,
          counted_in: "recurring",
          recurring_expense_id: "r1",
          total: 113,
          receipt_date: "2026-03-05",
        }),
      ]);
      expect(db.ledger("receipt").map((w) => w.table_name)).toEqual(["mail_receipts", "filed_receipts"]);
    });

    it("files it even when the receipt names no category (none is needed with no expense)", async () => {
      const db = fakeDb({ recurring_expenses: [recurring()], mail_messages: stored });
      await applyReceipt(build(db, { receipt: { categoryKey: null as never } }).input);
      expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business" });
      expect(db.rows("filed_receipts")).toHaveLength(1);
    });

    it("asks when two recurring expenses fit, or when only the amount fits", async () => {
      for (const rows of [
        [recurring(), recurring({ id: "r2", name: "Staples copy" })],
        [recurring({ name: "Office things" })],
      ]) {
        const db = fakeDb({ recurring_expenses: rows });
        await applyReceipt(build(db).input);
        expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask" });
        expect(db.rows("filed_receipts") ?? []).toHaveLength(0);
      }
    });

    it("never files a bill that would not have been business: personal, or one a planner sent to ask", async () => {
      for (const decision of ["personal", "ask"] as const) {
        const db = fakeDb({ recurring_expenses: [recurring()], mail_messages: stored });
        await applyReceipt(build(db, { decision }).input);
        expect(db.rows("filed_receipts") ?? []).toHaveLength(0);
        expect(db.rows("mail_receipts")[0]).toMatchObject({ decision });
      }
    });

    it("a second run files nothing twice", async () => {
      const db = fakeDb({ recurring_expenses: [recurring()], mail_messages: stored });
      await applyReceipt(build(db).input);
      await applyReceipt(build(db).input);
      expect(db.rows("filed_receipts")).toHaveLength(1);
      expect(db.ledger("receipt").filter((w) => w.table_name === "filed_receipts")).toHaveLength(1);
    });
  });

  it("a recurring bill at a new price (the vendor shares a name word, the amount differs) asks: it may be the same bill", async () => {
    const db = fakeDb({ recurring_expenses: [{ id: "r1", user_id: USER, name: "Staples", amount: 99.5, is_active: true, start_date: null, end_date: null }] });
    await applyReceipt(build(db).input);
    expect(db.rows("filed_receipts") ?? []).toHaveLength(0);
    expect(db.rows("receipt_expenses")).toHaveLength(0);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask" });
  });

  it("with no file to keep, no filed row is made: the receipt catch-up tries later", async () => {
    const db = fakeDb({ recurring_expenses: [{ id: "r1", user_id: USER, name: "Staples", amount: 113, is_active: true, start_date: null, end_date: null }] });
    await applyReceipt(build(db).input);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business" });
    expect(db.rows("filed_receipts") ?? []).toHaveLength(0);
  });

  describe("distinctiveWords", () => {
    it("keeps a vendor's own words and drops the generic ones", () => {
      expect([...distinctiveWords("Intuit QuickBooks Self Employed")]).toEqual(expect.arrayContaining(["intuit", "quickbooks"]));
      expect(distinctiveWords("QuickBooks").has("quickbooks")).toBe(true);
      expect([...distinctiveWords("Monthly Subscription Plan Inc")]).toEqual([]);
    });
  });
});

