/**
 * Receipt files from email (2026-12-11): the file kept for a receipt (its
 * attachment, else a PDF of the email), and the catch-up that files settled
 * receipts and attaches files to expenses made before files were kept.
 * Made-up data only; an in-memory fake admin client with storage.
 */
import { describe, expect, it, vi } from "vitest";
import {
  emailReceiptContent,
  pdfSafeText,
  pickAttachment,
  receiptFileFor,
  renderEmailReceiptPdf,
  MAX_EMAIL_TEXT,
} from "../mail/receipt-file";
import { fileMissingReceipts } from "../mail/receipt-catchup";
import { assistantToolCallId } from "../mail/assistant-writes";

type Row = Record<string, unknown>;

const USER = "user-1";

function fakeDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const rows = (t: string) => (tables[t] ??= []);
  const uploads: string[] = [];
  let n = 0;
  function from(table: string) {
    const tests: Array<(r: Row) => boolean> = [];
    let op: "select" | "insert" | "update" = "select";
    let payload: Row | Row[] = {};
    let max = Infinity;
    const run = () => {
      if (op === "insert") {
        const made: Row[] = [];
        for (const p of Array.isArray(payload) ? payload : [payload]) {
          const row: Row = { id: `${table}-${++n}`, ...p };
          if (table === "filed_receipts" && rows(table).some((r) => r.mail_message_id === row.mail_message_id)) {
            return { data: null, error: { code: "23505", message: "dup" } };
          }
          rows(table).push(row);
          made.push({ ...row });
        }
        return { data: made, error: null };
      }
      const hit = rows(table).filter((r) => tests.every((t) => t(r)));
      if (op === "update") for (const r of hit) Object.assign(r, payload as Row);
      if (head) return { data: null, count: hit.length, error: null };
      return { data: hit.slice(0, max).map((r) => ({ ...r })), error: null };
    };
    let head = false;
    const q: Record<string, unknown> = {
      select: (_cols?: string, o?: { head?: boolean }) => ((head = !!o?.head), q),
      insert: (p: Row | Row[]) => ((op = "insert"), (payload = p), q),
      update: (p: Row) => ((op = "update"), (payload = p), q),
      eq: (c: string, v: unknown) => (tests.push((r) => r[c] === v), q),
      neq: (c: string, v: unknown) => (tests.push((r) => r[c] !== v), q),
      is: (c: string, v: unknown) => (tests.push((r) => (r[c] ?? null) === v), q),
      in: (c: string, v: unknown[]) => (tests.push((r) => v.includes(r[c])), q),
      lt: (c: string, v: number) => (tests.push((r) => Number(r[c] ?? 0) < v), q),
      order: () => q,
      limit: (k: number) => ((max = k), q),
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: (data as Row[] | null)?.[0] ?? null, error };
      },
      single: async () => {
        const { data, error } = run();
        return { data: (data as Row[] | null)?.[0] ?? null, error };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
    };
    return q;
  }
  const admin = {
    from,
    storage: {
      from: () => ({
        upload: async (path: string) => {
          uploads.push(path);
          return { data: { path }, error: null };
        },
      }),
    },
  };
  return { admin: admin as never, rows, uploads };
}

const EMAIL = {
  subject: "Your QuickBooks receipt",
  from_name: "Intuit",
  from_address: "billing@example.test",
  received_at: "2026-12-11T14:55:00.000Z",
  body_text: "Thanks for your payment.\r\nAmount: $25.30 — paid’ 😀\n\n\n\nInvoice 123",
};

describe("pdfSafeText and emailReceiptContent", () => {
  it("keeps what the PDF font can draw: dashes and quotes become plain, emoji go, blank runs shrink", () => {
    expect(pdfSafeText(EMAIL.body_text)).toBe("Thanks for your payment.\nAmount: $25.30 - paid'\n\nInvoice 123");
  });

  it("says who sent it, when it came, the subject, and the whole text; long text is cut with a note", () => {
    const c = emailReceiptContent("Intuit QuickBooks", EMAIL);
    expect(c.title).toBe("Receipt from Intuit QuickBooks");
    expect(c.meta).toEqual([
      "From: Intuit <billing@example.test>",
      "Received: Friday, December 11, 2026, 10:55 AM Atlantic",
      "Subject: Your QuickBooks receipt",
      "Saved by Agent Runway from your email.",
    ]);
    const long = emailReceiptContent("X", { ...EMAIL, body_text: "a".repeat(MAX_EMAIL_TEXT + 10) });
    expect(long.body.endsWith("[The rest of the email was left out.]")).toBe(true);
  });

  it("renders a real PDF", async () => {
    const bytes = await renderEmailReceiptPdf(emailReceiptContent("Intuit QuickBooks", EMAIL));
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
  });
});

describe("pickAttachment and receiptFileFor", () => {
  const PDF = { id: "att-1", name: "r.pdf", contentType: "application/pdf", size: 5000, isInline: false };

  it("takes the first non-inline PDF or image of at most 10 MB", () => {
    expect(pickAttachment([{ ...PDF, isInline: true }, { ...PDF, id: "big", size: 11 * 1024 * 1024 }, { ...PDF, id: "ok" }])?.id).toBe("ok");
    expect(pickAttachment([{ ...PDF, contentType: "text/html" }])).toBeNull();
  });

  it("uses the attachment when it downloads; when it can't be read, nothing, unless told to settle for a PDF of the email", async () => {
    const db = fakeDb({ mail_messages: [{ id: "m1", user_id: USER, ...EMAIL }] });
    const ok = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: "application/pdf" }));
    const fromAttachment = await receiptFileFor({
      admin: db.admin, userId: USER, message: { id: "m1", graph_id: "g1", attachments: [PDF] }, vendor: "Intuit",
      graph: { getAttachmentBytes: ok }, accessToken: async () => "tok",
    });
    expect(fromAttachment).toMatchObject({ ext: "pdf", contentType: "application/pdf" });
    expect(fromAttachment!.bytes).toEqual(new Uint8Array([1, 2, 3]));

    const broken = vi.fn(async () => {
      throw new Error("graph 500");
    });
    const held = await receiptFileFor({
      admin: db.admin, userId: USER, message: { id: "m1", graph_id: "g1", attachments: [PDF] }, vendor: "Intuit",
      graph: { getAttachmentBytes: broken }, accessToken: async () => "tok",
    });
    expect(held).toBeNull();
    const fallback = await receiptFileFor({
      admin: db.admin, userId: USER, message: { id: "m1", graph_id: "g1", attachments: [PDF] }, vendor: "Intuit",
      graph: { getAttachmentBytes: broken }, accessToken: async () => "tok", fallbackWhenAttachmentFails: true,
    });
    expect(new TextDecoder().decode(fallback!.bytes.slice(0, 5))).toBe("%PDF-");
    // No attachment at all: the email itself is the receipt.
    const bodyOnly = await receiptFileFor({
      admin: db.admin, userId: USER, message: { id: "m1", graph_id: "g1", attachments: [] }, vendor: "Intuit",
      graph: { getAttachmentBytes: broken }, accessToken: async () => null,
    });
    expect(new TextDecoder().decode(bodyOnly!.bytes.slice(0, 5))).toBe("%PDF-");
  });

  it("never reads another user's email", async () => {
    const db = fakeDb({ mail_messages: [{ id: "m1", user_id: "someone-else", ...EMAIL }] });
    const file = await receiptFileFor({
      admin: db.admin, userId: USER, message: { id: "m1", graph_id: "g1", attachments: [] }, vendor: "Intuit",
      graph: { getAttachmentBytes: vi.fn() }, accessToken: async () => null,
    });
    expect(file).toBeNull();
  });
});

describe("fileMissingReceipts", () => {
  const mail = (id: string, graph: string, over: Row = {}): Row => ({ ...EMAIL, id, user_id: USER, graph_id: graph, attachments: [], applied_at: "2026-12-11T15:00:00.000Z", ...over });
  const receipt = (id: string, mailId: string, over: Row = {}): Row => ({
    id, user_id: USER, mail_message_id: mailId, vendor: "Intuit QuickBooks Self Employed", vendor_key: "intuit quickbooks self employed",
    total: 25.3, hst: 3.3, receipt_date: "2026-12-11", category_key: "office_software", decision: "business", decided_by: "andrew",
    expense_id: null, filed_at: null, file_attempts: 0, created_at: "2026-12-11T14:55:10.000Z", ...over,
  });
  const deps = (db: ReturnType<typeof fakeDb>) => ({
    admin: db.admin,
    tokenForUser: async () => "tok",
    graph: { getAttachmentBytes: vi.fn(async () => ({ bytes: new Uint8Array([9]), contentType: "application/pdf" })) },
    now: () => new Date("2026-12-11T16:00:00.000Z"),
  });

  it("files a settled business receipt with no expense, linked to the recurring expense that counts it", async () => {
    const db = fakeDb({
      mail_messages: [mail("m1", "g1")],
      mail_receipts: [receipt("r1", "m1")],
      recurring_expenses: [{ id: "rec-1", user_id: USER, name: "QuickBooks", amount: 25.3, is_active: true, start_date: null, end_date: null }],
    });
    const out = await fileMissingReceipts(deps(db));
    expect(out).toEqual({ filed: 1, attached: 0, errors: 0 });
    expect(db.rows("filed_receipts")).toEqual([expect.objectContaining({ counted_in: "recurring", recurring_expense_id: "rec-1", mail_message_id: "m1", user_id: USER })]);
    expect(db.uploads[0]).toMatch(new RegExp(`^${USER}/filed-.+\\.pdf$`));
    expect(db.rows("mail_receipts")[0]).toMatchObject({ filed_at: expect.any(String), file_attempts: 1 });
    // A second run finds nothing to do.
    expect(await fileMissingReceipts(deps(db))).toEqual({ filed: 0, attached: 0, errors: 0 });
  });

  it("never calls an assistant-decided receipt counted unless a recurring expense certainly counts it, and waits for its email to be acted on", async () => {
    const notApplied = fakeDb({
      mail_messages: [mail("m1", "g1", { applied_at: null })],
      mail_receipts: [receipt("r1", "m1", { decided_by: "assistant" })],
      recurring_expenses: [{ id: "rec-1", user_id: USER, name: "QuickBooks", amount: 25.3, is_active: true, start_date: null, end_date: null }],
    });
    expect(await fileMissingReceipts(deps(notApplied))).toEqual({ filed: 0, attached: 0, errors: 0 });
    expect(notApplied.rows("mail_receipts")[0]).toMatchObject({ file_attempts: 0, filed_at: null });

    const gaveUp = fakeDb({
      mail_messages: [mail("m1", "g1", { applied_at: null, apply_attempts: 3 })],
      mail_receipts: [receipt("r1", "m1", { decided_by: "assistant" })],
    });
    expect(await fileMissingReceipts(deps(gaveUp))).toEqual({ filed: 0, attached: 0, errors: 0 });
    expect(gaveUp.rows("mail_receipts")[0]!.file_attempts).toBe(3);

    const lost = fakeDb({ mail_messages: [mail("m1", "g1")], mail_receipts: [receipt("r1", "m1", { decided_by: "assistant" })] });
    expect(await fileMissingReceipts(deps(lost))).toEqual({ filed: 0, attached: 0, errors: 0 });
    expect(lost.rows("filed_receipts")).toEqual([]);
    expect(lost.rows("mail_receipts")[0]!.file_attempts).toBe(3);
  });

  it("with no file to keep (the attachment can't be read) it tries again, settles for the email PDF on the third try, then stops", async () => {
    const PDF = { id: "att-1", name: "r.pdf", contentType: "application/pdf", size: 5000, isInline: false };
    const db = fakeDb({ mail_messages: [mail("m1", "g1", { attachments: [PDF] })], mail_receipts: [receipt("r1", "m1")] });
    const broken = {
      ...deps(db),
      graph: { getAttachmentBytes: vi.fn(async () => { throw new Error("graph 503"); }) },
    };
    expect(await fileMissingReceipts(broken)).toEqual({ filed: 0, attached: 0, errors: 0 });
    expect(await fileMissingReceipts(broken)).toEqual({ filed: 0, attached: 0, errors: 0 });
    expect(db.rows("filed_receipts")).toEqual([]);
    expect(await fileMissingReceipts(broken)).toEqual({ filed: 1, attached: 0, errors: 0 });
    expect(db.rows("mail_receipts")[0]).toMatchObject({ file_attempts: 3, filed_at: expect.any(String) });
  });

  it("leaves alone a receipt whose expense the assistant made and Andrew undid", async () => {
    const db = fakeDb({
      mail_messages: [mail("m1", "g1")],
      mail_receipts: [receipt("r1", "m1")],
      ai_run_writes: [{ user_id: USER, tool_call_id: assistantToolCallId("g1", "expense"), tool_name: "emailAssistant", outcome: "ok" }],
    });
    expect(await fileMissingReceipts(deps(db))).toEqual({ filed: 0, attached: 0, errors: 0 });
    expect(db.rows("filed_receipts")).toEqual([]);
    expect(db.rows("mail_receipts")[0]!.filed_at).toEqual(expect.any(String));
  });

  it("attaches a file to an expense made from email that has none, and only that", async () => {
    const db = fakeDb({
      mail_messages: [mail("m1", "g1")],
      mail_receipts: [receipt("r1", "m1", { expense_id: "e1" })],
      receipt_expenses: [
        { id: "e1", user_id: USER, vendor: "Intuit", notes: "From email", receipt_path: null },
        { id: "e2", user_id: USER, vendor: "Typed by hand", notes: null, receipt_path: null },
      ],
    });
    const out = await fileMissingReceipts(deps(db));
    expect(out).toEqual({ filed: 0, attached: 1, errors: 0 });
    expect(db.rows("receipt_expenses")[0]!.receipt_path).toBe(`${USER}/e1.pdf`);
    expect(db.rows("receipt_expenses")[1]!.receipt_path).toBeNull();
    // Recorded as an update under the expense's own part, so undo matches the row as it is now.
    expect(db.rows("ai_run_writes")).toEqual([
      expect.objectContaining({ tool_call_id: assistantToolCallId("g1", "expense"), table_name: "receipt_expenses", action: "update", row_id: "e1" }),
    ]);
    expect(db.rows("mail_receipts")[0]!.filed_at).toEqual(expect.any(String));
  });

  it("stops at the limit", async () => {
    const db = fakeDb({
      mail_messages: [mail("m1", "g1"), mail("m2", "g2")],
      mail_receipts: [receipt("r1", "m1"), receipt("r2", "m2", { mail_message_id: "m2" })],
    });
    expect(await fileMissingReceipts(deps(db), { limit: 1 })).toEqual({ filed: 1, attached: 0, errors: 0 });
  });
});
