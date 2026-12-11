/** Andrew's answer to a receipt question. Made-up data only; an in-memory fake admin client with storage. */
import { describe, expect, it, vi } from "vitest";
import { answerReceipt, ALREADY_ANSWERED, PICK_CATEGORY, RECEIPT_NOT_FOUND } from "../mail/receipt-answer";
import { deterministicId } from "../mail/apply-message";
import { actionUndoBlocker, groupWritesIntoActions } from "@agent-runway/core/lib/ai-activity";
import type { AiRunWrite } from "@agent-runway/core/types/database";

type Row = Record<string, unknown>;
type Err = { code?: string; message: string };

const USER = "user-1";
/** The clock the answers run at, and a time just after it (a claim made now). */
const NOW = new Date("2026-03-11T16:00:00.000Z");
const FRESH = NOW.getTime();

function fakeDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const rows = (t: string) => (tables[t] ??= []);
  const calls: Array<{ table: string; op: string }> = [];
  const uploads: Array<{ path: string; contentType?: string }> = [];
  let n = 0;
  let failWhen: ((table: string, op: string, eqs: Row) => Err | null) | null = null;

  function builder(table: string) {
    const eqs: Row = {};
    let op: "select" | "insert" | "update" | "upsert" = "select";
    let payload: Row[] = [];
    let patch: Row = {};
    let conflict: string[] = [];
    const filters: Array<(r: Row) => boolean> = [];
    let max = Infinity;
    const run = (): { data: Row[] | null; error: Err | null } => {
      calls.push({ table, op });
      const injected = failWhen?.(table, op, eqs) ?? null;
      if (injected) return { data: null, error: injected };
      const match = (r: Row) => filters.every((f) => f(r));
      if (op === "insert") {
        const made: Row[] = [];
        for (const r of payload) {
          if (r.id && rows(table).some((x) => x.id === r.id)) return { data: null, error: { code: "23505", message: "duplicate key" } };
          const row: Row = { id: r.id ?? `${table}-${++n}`, ...r };
          rows(table).push(row);
          made.push({ ...row });
        }
        return { data: made, error: null };
      }
      if (op === "upsert") {
        const made: Row[] = [];
        for (const r of payload) {
          const hit = rows(table).find((x) => conflict.every((c) => x[c] === r[c]));
          if (hit) Object.assign(hit, r);
          else rows(table).push({ ...r });
          made.push({ ...(hit ?? r) });
        }
        return { data: made, error: null };
      }
      if (op === "update") {
        const hit = rows(table).filter(match);
        // mail_receipts' trigger moves updated_at on every update.
        for (const r of hit) Object.assign(r, patch, "updated_at" in r ? { updated_at: new Date(FRESH + ++n * 1000).toISOString() } : {});
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      return { data: rows(table).filter(match).slice(0, max).map((r) => ({ ...r })), error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q,
      insert: (r: Row | Row[]) => ((op = "insert"), (payload = Array.isArray(r) ? r : [r]), q),
      upsert: (r: Row | Row[], opts?: { onConflict?: string }) => (
        (op = "upsert"), (payload = Array.isArray(r) ? r : [r]), (conflict = (opts?.onConflict ?? "id").split(",").map((s) => s.trim())), q
      ),
      update: (p: Row) => ((op = "update"), (patch = p), q),
      eq: (c: string, v: unknown) => ((eqs[c] = v), filters.push((r) => r[c] === v), q),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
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
        upload: async (path: string, _bytes: unknown, opts: { contentType?: string }) => {
          uploads.push({ path, contentType: opts?.contentType });
          return { data: { path }, error: null };
        },
      }),
    },
  };
  return {
    admin: admin as never,
    rows,
    uploads,
    ledger: (graph: string, part: string) => rows("ai_run_writes").filter((r) => r.tool_call_id === `${graph}:${part}`),
    writes: () => calls.filter((c) => c.op !== "select"),
    failWhen: (fn: (table: string, op: string, eqs: Row) => Err | null) => (failWhen = fn),
  };
}

type Db = ReturnType<typeof fakeDb>;

function mail(id: string, graph: string, over: Row = {}): Row {
  return { id, user_id: USER, graph_id: graph, received_at: "2026-03-09T12:00:00.000Z", attachments: [], ...over };
}

function receipt(id: string, mailId: string, over: Row = {}): Row {
  return {
    id,
    user_id: USER,
    mail_message_id: mailId,
    vendor: "Northwind Paper",
    vendor_key: "northwind paper",
    total: 56.5,
    hst: 7.37,
    receipt_date: "2026-03-05",
    category_key: "office_supplies",
    quote: "Total $56.50 HST $7.37",
    decision: "ask",
    decided_by: "assistant",
    expense_id: null,
    created_at: "2026-03-09T12:01:00.000Z",
    ...over,
  };
}

function seed(extra: Record<string, Row[]> = {}): Db {
  const { mail_messages = [], mail_receipts = [], ...rest } = extra;
  return fakeDb({
    mail_messages: [mail("mail-a", "graph-a"), ...mail_messages],
    mail_receipts: [receipt("rcpt-a", "mail-a"), ...mail_receipts],
    ...rest,
  });
}

function deps(db: Db, over: Partial<Parameters<typeof answerReceipt>[0]> = {}) {
  const deleteAlert = vi.fn(async () => {});
  const tokenForUser = vi.fn(async () => "tok" as string | null);
  const getAttachmentBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: "application/pdf" }));
  return {
    deleteAlert,
    tokenForUser,
    getAttachmentBytes,
    d: { admin: db.admin, userId: USER, tokenForUser, deleteAlert, graph: { getAttachmentBytes }, ...over },
  };
}

function expenseAction(db: Db, graph: string) {
  const writes = db.ledger(graph, "expense").map((r, i) => ({ id: `w-${i}`, created_at: "2026-03-11T15:00:00Z", undone_at: null, ...r })) as unknown as AiRunWrite[];
  return groupWritesIntoActions(writes)[0]!;
}

describe("answerReceipt", () => {
  it("business with the stored category makes one expense, recorded under part expense and undoable", async () => {
    const db = seed();
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: false });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });

    const exId = deterministicId("graph-a", "expense", 0);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    const [ex] = db.rows("receipt_expenses");
    expect(ex).toMatchObject({
      id: exId,
      user_id: USER,
      vendor: "Northwind Paper",
      expense_date: "2026-03-05",
      total_amount: 56.5,
      tax_amount: 7.37,
      category_key: "office_supplies",
      notes: "From email",
    });
    expect(ex).not.toHaveProperty("source");
    expect(ex).not.toHaveProperty("statement_line_id");
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew", expense_id: exId });
    expect(db.ledger("graph-a", "expense").map((r) => r.table_name)).toEqual(["receipt_expenses"]);
    expect(actionUndoBlocker(expenseAction(db, "graph-a"), new Date("2026-03-11T16:00:00Z"))).toBeNull();
    expect(db.rows("vendor_rules")).toHaveLength(0);
  });

  it("a second identical answer finds it answered and writes nothing new", async () => {
    const db = seed();
    const { d } = deps(db);
    await answerReceipt(d, { receiptId: "rcpt-a", decision: "business", always: true });
    const writes = db.writes().length;
    const res = await answerReceipt(d, { receiptId: "rcpt-a", decision: "business", always: true });
    expect(res).toEqual({ ok: false, error: ALREADY_ANSWERED });
    expect(db.writes().length).toBe(writes);
    expect(db.rows("receipt_expenses")).toHaveLength(1);
  });

  it("business without a stored category and none picked asks for one and changes nothing", async () => {
    const db = seed({ mail_receipts: [] });
    db.rows("mail_receipts")[0]!.category_key = null;
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true });
    expect(res).toEqual({ ok: false, error: PICK_CATEGORY });
    expect(db.writes()).toHaveLength(0);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", decided_by: "assistant" });
  });

  it("an unknown picked category is refused the same way", async () => {
    const db = seed();
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true, categoryKey: "not_a_key" });
    expect(res).toEqual({ ok: false, error: PICK_CATEGORY });
    expect(db.writes()).toHaveLength(0);
  });

  it("a picked category is used and stored on the receipt", async () => {
    const db = seed();
    db.rows("mail_receipts")[0]!.category_key = null;
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: false, categoryKey: "vehicle_fuel" });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
    expect(db.rows("receipt_expenses")[0]!.category_key).toBe("vehicle_fuel");
    expect(db.rows("mail_receipts")[0]!.category_key).toBe("vehicle_fuel");
  });

  it("business on a receipt with no readable total is answered with no expense, to be added by hand", async () => {
    const db = seed();
    db.rows("mail_receipts")[0]!.total = 0;
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: "no_total" });
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew", expense_id: null, category_key: "office_supplies" });
    expect(db.rows("receipt_expenses")).toHaveLength(0);
    // Kept for the record all the same: filed, not counted, its file stored.
    expect(db.rows("filed_receipts")).toEqual([expect.objectContaining({ counted_in: "not_added", recurring_expense_id: null })]);
    expect(db.rows("ai_run_writes").map((w) => w.table_name)).toEqual(["filed_receipts"]);
    expect(db.rows("vendor_rules")).toEqual([{ user_id: USER, vendor_key: "northwind paper", decision: "business" }]);
  });

  it("personal makes no expense", async () => {
    const db = seed();
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "personal", always: false });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: null });
    expect(db.rows("receipt_expenses")).toHaveLength(0);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "personal", decided_by: "andrew" });
    expect(db.rows("mail_receipts")[0]!.expense_id).toBeNull();
    expect(db.rows("ai_run_writes")).toHaveLength(0);
  });

  it("always: upserts the vendor rule and settles the vendor's other unanswered questions", async () => {
    const db = seed({
      mail_messages: [mail("mail-b", "graph-b"), mail("mail-c", "graph-c", { received_at: "2026-03-01T12:00:00.000Z" }), mail("mail-d", "graph-d"), mail("mail-e", "graph-e"), mail("mail-f", "graph-f")],
      mail_receipts: [
        receipt("rcpt-b", "mail-b", { total: 20, hst: null, receipt_date: "2026-03-07" }),
        receipt("rcpt-c", "mail-c", { total: 31.1, hst: 4.06, receipt_date: null, category_key: "office_software" }),
        // No category: stays a question.
        receipt("rcpt-d", "mail-d", { total: 12, category_key: null }),
        // Another vendor, and one Andrew already answered: untouched.
        receipt("rcpt-e", "mail-e", { vendor: "Contoso Coffee", vendor_key: "contoso coffee", total: 4 }),
        receipt("rcpt-f", "mail-f", { total: 9, decision: "personal", decided_by: "andrew" }),
      ],
      vendor_rules: [{ user_id: USER, vendor_key: "northwind paper", decision: "personal" }],
    });
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true });
    expect(res).toEqual({ ok: true, settled: 3, expenseMade: true, noExpenseReason: null });

    expect(db.rows("vendor_rules")).toEqual([{ user_id: USER, vendor_key: "northwind paper", decision: "business" }]);
    const by = (id: string) => db.rows("mail_receipts").find((r) => r.id === id)!;
    for (const [id, graph] of [["rcpt-a", "graph-a"], ["rcpt-b", "graph-b"], ["rcpt-c", "graph-c"]] as const) {
      expect(by(id)).toMatchObject({ decision: "business", decided_by: "andrew", expense_id: deterministicId(graph, "expense", 0) });
      expect(db.ledger(graph, "expense")).toHaveLength(1);
    }
    expect(by("rcpt-d")).toMatchObject({ decision: "ask", decided_by: "assistant" });
    expect(by("rcpt-e")).toMatchObject({ decision: "ask", decided_by: "assistant" });
    expect(by("rcpt-f")).toMatchObject({ decision: "personal", decided_by: "andrew" });
    expect(db.rows("receipt_expenses")).toHaveLength(3);
    const c = db.rows("receipt_expenses").find((r) => r.id === deterministicId("graph-c", "expense", 0))!;
    // No receipt date: the Atlantic day the email arrived. Its own category.
    expect(c).toMatchObject({ expense_date: "2026-03-01", category_key: "office_software", total_amount: 31.1 });
  });

  it("always with personal settles the others as personal and writes no expense", async () => {
    const db = seed({
      mail_messages: [mail("mail-b", "graph-b"), mail("mail-d", "graph-d")],
      mail_receipts: [receipt("rcpt-b", "mail-b", { total: 20 }), receipt("rcpt-d", "mail-d", { total: 12, category_key: null })],
    });
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "personal", always: true });
    expect(res).toEqual({ ok: true, settled: 3, expenseMade: false, noExpenseReason: null });
    expect(db.rows("vendor_rules")).toEqual([{ user_id: USER, vendor_key: "northwind paper", decision: "personal" }]);
    expect(db.rows("mail_receipts").every((r) => r.decision === "personal" && r.decided_by === "andrew")).toBe(true);
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });

  it("another user's receipt is not found and nothing is written", async () => {
    const db = seed();
    db.rows("mail_receipts")[0]!.user_id = "someone-else";
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "personal", always: true });
    expect(res).toEqual({ ok: false, error: RECEIPT_NOT_FOUND });
    expect(db.writes()).toHaveLength(0);
  });

  it("a question the assistant already settled, or one Andrew answered, is already answered", async () => {
    for (const over of [{ decision: "business", decided_by: "vendor_rule" }, { decision: "ask", decided_by: "andrew" }]) {
      const db = seed();
      Object.assign(db.rows("mail_receipts")[0]!, over);
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "personal", always: true });
      expect(res).toEqual({ ok: false, error: ALREADY_ANSWERED });
      expect(db.writes()).toHaveLength(0);
    }
  });

  it("removes a sent receipt_question alert from Outlook and clears it; a pending one clears without Outlook", async () => {
    const db = seed({
      mail_messages: [mail("mail-b", "graph-b")],
      mail_receipts: [receipt("rcpt-b", "mail-b", { total: 20 })],
      assistant_alerts: [
        { id: "al-1", user_id: USER, kind: "receipt_question", source_id: "rcpt-a", event_id: "ev-1", status: "sent" },
        { id: "al-2", user_id: USER, kind: "receipt_question", source_id: "rcpt-b", event_id: null, status: "pending" },
        { id: "al-3", user_id: USER, kind: "flag", source_id: "rcpt-a", event_id: "ev-3", status: "sent" },
      ],
    });
    const t = deps(db);
    const res = await answerReceipt(t.d, { receiptId: "rcpt-a", decision: "personal", always: true });
    expect(res).toEqual({ ok: true, settled: 2, expenseMade: false, noExpenseReason: null });
    expect(t.deleteAlert).toHaveBeenCalledTimes(1);
    expect(t.deleteAlert).toHaveBeenCalledWith("tok", "ev-1");
    const alert = (id: string) => db.rows("assistant_alerts").find((r) => r.id === id)!;
    expect(alert("al-1").status).toBe("cleared");
    expect(alert("al-2").status).toBe("cleared");
    expect(alert("al-3").status).toBe("sent");
  });

  it("an Outlook failure still saves the answer: the alert stays and is logged by id only", async () => {
    const db = seed({
      assistant_alerts: [{ id: "al-1", user_id: USER, kind: "receipt_question", source_id: "rcpt-a", event_id: "ev-1", status: "sent" }],
    });
    const t = deps(db);
    t.deleteAlert.mockRejectedValueOnce(Object.assign(new Error("Northwind Paper boom"), { status: 503 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await answerReceipt(t.d, { receiptId: "rcpt-a", decision: "business", always: false });
    const logged = JSON.stringify([...warn.mock.calls, ...err.mock.calls]);
    warn.mockRestore();
    err.mockRestore();
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew" });
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("assistant_alerts")[0]!.status).toBe("sent");
    expect(logged).toContain("al-1");
    expect(logged).not.toContain("Northwind");
    expect(logged).not.toContain("56.5");
  });

  it("no Outlook token still saves the answer; the sent alert stays, the expense keeps a PDF of the email instead of the attachment", async () => {
    for (const tokenForUser of [vi.fn(async () => null), vi.fn(async () => { throw new Error("refresh failed"); })]) {
      const db = seed({
        assistant_alerts: [{ id: "al-1", user_id: USER, kind: "receipt_question", source_id: "rcpt-a", event_id: "ev-1", status: "sent" }],
      });
      db.rows("mail_messages")[0]!.attachments = [{ id: "att-1", name: "r.pdf", contentType: "application/pdf", size: 100, isInline: false }];
      const t = deps(db, { tokenForUser });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const res = await answerReceipt(t.d, { receiptId: "rcpt-a", decision: "business", always: false });
      warn.mockRestore();
      expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
      expect(t.deleteAlert).not.toHaveBeenCalled();
      expect(db.rows("assistant_alerts")[0]!.status).toBe("sent");
      expect(db.rows("receipt_expenses")).toHaveLength(1);
      expect(String(db.rows("receipt_expenses")[0]!.receipt_path)).toMatch(/\.pdf$/);
    }
  });

  it("stores the email's receipt attachment on the expense", async () => {
    const db = seed();
    db.rows("mail_messages")[0]!.attachments = [{ id: "att-1", name: "r.pdf", contentType: "application/pdf", size: 100, isInline: false }];
    const t = deps(db);
    await answerReceipt(t.d, { receiptId: "rcpt-a", decision: "business", always: false });
    const exId = deterministicId("graph-a", "expense", 0);
    expect(t.getAttachmentBytes).toHaveBeenCalledWith("tok", "graph-a", "att-1");
    expect(db.uploads).toEqual([{ path: `${USER}/${exId}.pdf`, contentType: "application/pdf" }]);
    expect(db.rows("receipt_expenses")[0]!.receipt_path).toBe(`${USER}/${exId}.pdf`);
  });

  it("an existing expense on the same day with the same total is a true duplicate: answered, no second expense", async () => {
    for (const vendor of ["Northwind Paper", "SQ *NWP 0042"]) {
      const db = seed({ receipt_expenses: [{ id: "hand-1", user_id: USER, vendor, expense_date: "2026-03-05", total_amount: 56.5 }] });
      for (const confirm of [false, true]) {
        const db2 = seed({ receipt_expenses: [{ id: "hand-1", user_id: USER, vendor, expense_date: "2026-03-05", total_amount: 56.5 }] });
        // A true duplicate is never asked about: it settles with no expense, confirmed or not.
        expect(await answerReceipt(deps(db2).d, { receiptId: "rcpt-a", decision: "business", always: false, confirm })).toEqual({
          ok: true, settled: 1, expenseMade: false, noExpenseReason: "duplicate",
        });
      }
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: false });
      expect(res).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: "duplicate" });
      expect(db.rows("receipt_expenses")).toHaveLength(1);
      expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew", expense_id: null });
      expect(db.rows("filed_receipts")).toEqual([expect.objectContaining({ counted_in: "already_in_ar" })]);
      expect(db.rows("ai_run_writes").map((w) => w.table_name)).toEqual(["filed_receipts"]);
    }
  });

  it("softer signs (a recurring entry, the same vendor and total within 35 days) give way to Andrew's confirmed answer", async () => {
    const soft: Array<Record<string, Row[]>> = [
      { recurring_expenses: [{ id: "r1", user_id: USER, name: "Northwind Paper", amount: 5, is_active: true, end_date: null }] },
      { recurring_expenses: [{ id: "r1", user_id: USER, name: "Office things", amount: 56.5, is_active: true, end_date: null }] },
      { receipt_expenses: [{ id: "hand-1", user_id: USER, vendor: "Northwind Paper", expense_date: "2026-02-20", total_amount: 56.5 }] },
      {
        mail_messages: [mail("mail-z", "graph-z")],
        mail_receipts: [receipt("rcpt-z", "mail-z", { decision: "personal", decided_by: "assistant", receipt_date: "2026-02-25" })],
      },
    ];
    for (const s of soft) {
      const db = seed(s);
      const before = db.rows("receipt_expenses").length;
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: false, confirm: true });
      expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
      expect(db.rows("receipt_expenses")).toHaveLength(before + 1);
      expect(db.rows("mail_receipts").find((r) => r.id === "rcpt-a")).toMatchObject({ expense_id: deterministicId("graph-a", "expense", 0) });
    }
  });

  it("an expense recorded for this email and undone since is not made again", async () => {
    const db = seed({
      ai_run_writes: [{ id: "w-1", user_id: USER, tool_call_id: "graph-a:expense", table_name: "receipt_expenses", undone_at: "2026-03-10T00:00:00Z" }],
    });
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: false });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: "undone" });
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });
  // ── review fixes ──

  it("claim first: a Personal answer racing a Business answer leaves no expense, and the loser gets 404", async () => {
    const db = seed();
    const { d } = deps(db);
    const [personal, business] = await Promise.all([
      answerReceipt(d, { receiptId: "rcpt-a", decision: "personal", always: false }),
      answerReceipt(d, { receiptId: "rcpt-a", decision: "business", always: false }),
    ]);
    expect(personal).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: null });
    expect(business).toEqual({ ok: false, error: ALREADY_ANSWERED });
    expect(db.rows("receipt_expenses")).toHaveLength(0);
    expect(db.rows("ai_run_writes")).toHaveLength(0);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "personal", decided_by: "andrew", expense_id: null });
  });

  it("claim first: the other way round, the Business answer wins and the Personal one gets 404", async () => {
    const db = seed();
    const { d } = deps(db);
    const [business, personal] = await Promise.all([
      answerReceipt(d, { receiptId: "rcpt-a", decision: "business", always: true }),
      answerReceipt(d, { receiptId: "rcpt-a", decision: "personal", always: true }),
    ]);
    expect(business).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
    expect(personal).toEqual({ ok: false, error: ALREADY_ANSWERED });
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew" });
    // Only the winner writes the vendor rule.
    expect(db.rows("vendor_rules")).toEqual([{ user_id: USER, vendor_key: "northwind paper", decision: "business" }]);
  });

  it("an expense step that throws gives the claim back and rethrows; a second try then works", async () => {
    const db = seed();
    db.failWhen((table, op) => (table === "receipt_expenses" && op === "insert" ? { code: "57014", message: "timeout" } : null));
    await expect(answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true })).rejects.toThrow(/57014/);
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", decided_by: "assistant" });
    db.failWhen(() => null);
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
    expect(db.rows("receipt_expenses")).toHaveLength(1);
  });

  it("the vendor rule is saved after the answer lands: one that fails to save leaves the answer saved, logged by id", async () => {
    const db = seed();
    db.failWhen((table) => (table === "vendor_rules" ? { code: "42501", message: "denied" } : null));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "personal", always: true });
    const logged = JSON.stringify(warn.mock.calls);
    warn.mockRestore();
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: null });
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "personal", decided_by: "andrew" });
    expect(logged).toContain("rcpt-a");
    expect(logged).toContain("42501");
    expect(logged).not.toContain("Northwind");
  });

  it("another receipt's database error never fails the answer: it stays a question, the answer saves, alerts clear", async () => {
    const db = seed({
      mail_messages: [mail("mail-b", "graph-b"), mail("mail-c", "graph-c")],
      mail_receipts: [
        receipt("rcpt-b", "mail-b", { total: 20, decided_by: "vendor_rule" }),
        receipt("rcpt-c", "mail-c", { total: 31.1 }),
      ],
      assistant_alerts: [
        { id: "al-a", user_id: USER, kind: "receipt_question", source_id: "rcpt-a", event_id: "ev-a", status: "sent" },
        { id: "al-b", user_id: USER, kind: "receipt_question", source_id: "rcpt-b", event_id: "ev-b", status: "sent" },
      ],
    });
    db.failWhen((table, op, eqs) => (table === "mail_messages" && op === "select" && eqs.id === "mail-b" ? { code: "57014", message: "timeout" } : null));
    const t = deps(db);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await answerReceipt(t.d, { receiptId: "rcpt-a", decision: "business", always: true });
    const logged = JSON.stringify(warn.mock.calls);
    warn.mockRestore();
    expect(res).toEqual({ ok: true, settled: 2, expenseMade: true, noExpenseReason: null });
    const by = (id: string) => db.rows("mail_receipts").find((r) => r.id === id)!;
    expect(by("rcpt-a")).toMatchObject({ decision: "business", decided_by: "andrew" });
    expect(by("rcpt-b")).toMatchObject({ decision: "ask", decided_by: "vendor_rule" });
    expect(by("rcpt-c")).toMatchObject({ decision: "business", decided_by: "andrew" });
    expect(logged).toContain("rcpt-b");
    expect(logged).not.toContain("Northwind");
    const alert = (id: string) => db.rows("assistant_alerts").find((r) => r.id === id)!;
    expect(alert("al-a").status).toBe("cleared");
    expect(alert("al-b").status).toBe("sent");
    expect(t.deleteAlert).toHaveBeenCalledWith("tok", "ev-a");
  });

  it("receipts settled by always get the full checks: a held one stays a question; the answered one, confirmed, uses only the true-duplicate rule", async () => {
    const db = seed({
      mail_messages: [mail("mail-b", "graph-b"), mail("mail-c", "graph-c")],
      mail_receipts: [
        receipt("rcpt-b", "mail-b", { total: 20, decided_by: "vendor_rule" }),
        receipt("rcpt-c", "mail-c", { total: 31.1 }),
      ],
      // A recurring entry for the vendor: a softer sign.
      recurring_expenses: [{ id: "r1", user_id: USER, name: "Northwind Paper", amount: 5, is_active: true, end_date: null }],
    });
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true, confirm: true });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
    expect(db.rows("receipt_expenses").map((r) => r.id)).toEqual([deterministicId("graph-a", "expense", 0)]);
    const by = (id: string) => db.rows("mail_receipts").find((r) => r.id === id)!;
    expect(by("rcpt-b")).toMatchObject({ decision: "ask", decided_by: "vendor_rule", expense_id: null });
    expect(by("rcpt-c")).toMatchObject({ decision: "ask", decided_by: "assistant", expense_id: null });
  });

  it("the result carries no now dependency and reports expenseMade false for personal", async () => {
    const db = seed();
    const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "personal", always: false });
    expect(res).toMatchObject({ ok: true, expenseMade: false });
  });
  // ── final review: rulings H and I ──

  it("a sign the bill may already be in Agent Runway asks Andrew first: the claim is given back, nothing is written", async () => {
    const cases: Array<[Record<string, Row[]>, string]> = [
      [{ recurring_expenses: [{ id: "r1", user_id: USER, name: "Northwind Paper", amount: 5, is_active: true, end_date: null }] }, "a recurring expense for this vendor"],
      [{ recurring_expenses: [{ id: "r1", user_id: USER, name: "Office things", amount: 56.5, is_active: true, end_date: null }] }, "a recurring expense for the same amount"],
      [
        { receipt_expenses: [{ id: "hand-1", user_id: USER, vendor: "Northwind Paper", expense_date: "2026-02-20", total_amount: 56.5 }] },
        "an expense from this vendor for the same amount, dated Fri 20 Feb",
      ],
      [
        {
          mail_messages: [mail("mail-z", "graph-z")],
          mail_receipts: [receipt("rcpt-z", "mail-z", { decision: "personal", decided_by: "assistant", receipt_date: "2026-03-04", created_at: "2026-03-04T15:00:00.000Z" })],
        },
        "a receipt from this vendor for the same amount on Wed 4 Mar",
      ],
    ];
    for (const [extra, reason] of cases) {
      const db = seed(extra);
      const before = db.rows("receipt_expenses").length;
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true });
      expect(res).toEqual({ ok: false, needsConfirm: true, reason });
      expect(reason).not.toMatch(/[–—]/);
      // Lower case, no full stop: it reads on from "This may already be in Agent Runway: ".
      expect(reason[0]).toBe(reason[0]!.toLowerCase());
      expect(reason.endsWith(".")).toBe(false);
      expect(db.rows("receipt_expenses")).toHaveLength(before);
      expect(db.rows("mail_receipts").find((r) => r.id === "rcpt-a")).toMatchObject({ decision: "ask", decided_by: "assistant", expense_id: null });
      expect(db.rows("vendor_rules")).toHaveLength(0);
      expect(db.rows("ai_run_writes")).toHaveLength(0);
      // Confirmed, the answer goes through.
      const again = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "business", always: true, confirm: true });
      expect(again).toMatchObject({ ok: true, expenseMade: true, noExpenseReason: null });
    }
  });

  it("a claim left more than 2 minutes ago counts as open again; a newer one is still an answer in progress", async () => {
    const stale = seed();
    Object.assign(stale.rows("mail_receipts")[0]!, { decided_by: "andrew", updated_at: "2026-03-11T15:57:00.000Z" });
    const res = await answerReceipt(deps(stale, { now: () => NOW }).d, { receiptId: "rcpt-a", decision: "business", always: false });
    expect(res).toEqual({ ok: true, settled: 1, expenseMade: true, noExpenseReason: null });
    expect(stale.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew" });

    const fresh = seed();
    Object.assign(fresh.rows("mail_receipts")[0]!, { decided_by: "andrew", updated_at: "2026-03-11T15:59:00.000Z" });
    expect(await answerReceipt(deps(fresh, { now: () => NOW }).d, { receiptId: "rcpt-a", decision: "personal", always: false })).toEqual({
      ok: false, error: ALREADY_ANSWERED,
    });
    expect(fresh.writes()).toHaveLength(0);
  });

  it("two answers racing for a stale claim: only one wins", async () => {
    const db = seed();
    Object.assign(db.rows("mail_receipts")[0]!, { decided_by: "andrew", updated_at: "2026-03-11T15:50:00.000Z" });
    const { d } = deps(db, { now: () => NOW });
    const results = await Promise.all([
      answerReceipt(d, { receiptId: "rcpt-a", decision: "personal", always: false }),
      answerReceipt(d, { receiptId: "rcpt-a", decision: "business", always: false }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, error: ALREADY_ANSWERED });
  });

  it("a stale claim given back on a held answer becomes the assistant's question again", async () => {
    const db = seed({ recurring_expenses: [{ id: "r1", user_id: USER, name: "Northwind Paper", amount: 5, is_active: true, end_date: null }] });
    Object.assign(db.rows("mail_receipts")[0]!, { decided_by: "andrew", updated_at: "2026-03-11T15:50:00.000Z" });
    const res = await answerReceipt(deps(db, { now: () => NOW }).d, { receiptId: "rcpt-a", decision: "business", always: false });
    expect(res).toMatchObject({ ok: false, needsConfirm: true });
    expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "ask", decided_by: "assistant" });
  });

  it("always: a stale-claimed other is settled, a freshly claimed one is left alone, and at most 25 others are settled", async () => {
    const db = seed({
      mail_messages: [mail("mail-s", "graph-s"), mail("mail-f", "graph-f")],
      mail_receipts: [
        receipt("rcpt-s", "mail-s", { total: 20, decided_by: "andrew", updated_at: "2026-03-11T15:00:00.000Z" }),
        receipt("rcpt-f", "mail-f", { total: 21, decided_by: "andrew", updated_at: "2026-03-11T15:59:30.000Z" }),
      ],
    });
    const res = await answerReceipt(deps(db, { now: () => NOW }).d, { receiptId: "rcpt-a", decision: "personal", always: true });
    expect(res).toMatchObject({ ok: true, settled: 2 });
    const by = (id: string) => db.rows("mail_receipts").find((r) => r.id === id)!;
    expect(by("rcpt-s")).toMatchObject({ decision: "personal", decided_by: "andrew" });
    expect(by("rcpt-f")).toMatchObject({ decision: "ask", decided_by: "andrew" });

    const many: Row[] = [];
    const mails: Row[] = [];
    for (let i = 0; i < 30; i++) {
      mails.push(mail(`mail-m${i}`, `graph-m${i}`));
      many.push(receipt(`rcpt-m${i}`, `mail-m${i}`, { total: 10 + i }));
    }
    const big = seed({ mail_messages: mails, mail_receipts: many });
    const out = await answerReceipt(deps(big).d, { receiptId: "rcpt-a", decision: "personal", always: true });
    expect(out).toMatchObject({ ok: true, settled: 26 });
  });

  describe("already counted (2026-12-11)", () => {
    it("files the receipt with the recurring expense that counts it, makes no expense, and saves the vendor as business", async () => {
      const db = seed({ recurring_expenses: [{ id: "rec-1", user_id: USER, name: "Northwind Paper monthly", amount: 56.5, is_active: true, start_date: null, end_date: null }] });
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "already_counted", always: true });
      expect(res).toEqual({ ok: true, settled: 1, expenseMade: false, noExpenseReason: "already_counted" });
      expect(db.rows("receipt_expenses")).toHaveLength(0);
      expect(db.rows("mail_receipts")[0]).toMatchObject({ decision: "business", decided_by: "andrew" });
      expect(db.rows("filed_receipts")).toEqual([expect.objectContaining({ counted_in: "recurring", recurring_expense_id: "rec-1", mail_message_id: "mail-a" })]);
      expect(db.rows("vendor_rules")).toEqual([{ user_id: USER, vendor_key: "northwind paper", decision: "business" }]);
    });

    it("with no recurring match it is filed as already in Agent Runway, and needs no category", async () => {
      const db = seed();
      db.rows("mail_receipts")[0]!.category_key = null;
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "already_counted", always: false });
      expect(res).toMatchObject({ ok: true, expenseMade: false, noExpenseReason: "already_counted" });
      expect(db.rows("filed_receipts")).toEqual([expect.objectContaining({ counted_in: "already_in_ar", recurring_expense_id: null })]);
      expect(db.rows("vendor_rules")).toEqual([]);
    });

    it("an answered question can't be answered again as already counted", async () => {
      const db = seed();
      db.rows("mail_receipts")[0]!.decision = "business";
      db.rows("mail_receipts")[0]!.decided_by = "andrew";
      const res = await answerReceipt(deps(db).d, { receiptId: "rcpt-a", decision: "already_counted", always: false });
      expect(res).toEqual({ ok: false, error: ALREADY_ANSWERED });
      expect(db.rows("filed_receipts")).toEqual([]);
    });
  });
});

