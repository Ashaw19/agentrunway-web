/** The morning list builder. Made-up data only; an in-memory fake admin client. */
import { describe, expect, it } from "vitest";
import { assistantToolCallId } from "../mail/assistant-writes";
import { assistantPartOf, buildMorningList, graphIdForToolCall } from "../mail/morning-list";

type Row = Record<string, unknown>;

const USER = "user-1";
const OTHER = "user-2";
/** Friday 11 Dec 2026, 9:00 Atlantic. */
const NOW = new Date("2026-12-11T13:00:00.000Z");
const DAY_AGO = "2026-12-10T13:00:00.000Z";
const LONG = `AAMk${"A".repeat(140)}=`;
const LONG_TCID = (part: "receipt" | "expense") => assistantToolCallId(LONG, part);

const cmp = (a: unknown, b: unknown) => {
  const asTime = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : v);
  const x = asTime(a) as number | string;
  const y = asTime(b) as number | string;
  return x < y ? -1 : x > y ? 1 : 0;
};

/** The API's max_rows: no response holds more, whatever .limit() asks. */
const MAX_ROWS = 1000;

/**
 * A small PostgREST look-alike: select, eq, in, not(is), gte, order (several
 * keys), limit, range, maybeSingle. Caps every response at MAX_ROWS. Records
 * every query's eq filters and the size of each in() list.
 */
function fakeDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const queries: Array<{ table: string; eqs: Record<string, unknown>; columns: string; gtes: string[] }> = [];
  const inSizes: Array<{ table: string; column: string; size: number }> = [];

  function from(table: string) {
    const rows = tables[table] ?? [];
    const eqs: Record<string, unknown> = {};
    const query = { table, eqs, columns: "*", gtes: [] as string[] };
    queries.push(query);
    const tests: Array<(r: Row) => boolean> = [];
    const order: Array<{ k: string; asc: boolean }> = [];
    let start = 0;
    let max = Infinity;
    const run = () => {
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (order.length) {
        hit = [...hit].sort((a, b) => {
          for (const { k, asc } of order) {
            const c = cmp(a[k], b[k]) * (asc ? 1 : -1);
            if (c) return c;
          }
          return 0;
        });
      }
      return { data: hit.slice(start, start + Math.min(max, MAX_ROWS)).map((r) => ({ ...r })), error: null };
    };
    const q: Record<string, unknown> = {
      select: (columns?: string) => ((query.columns = columns ?? "*"), q),
      eq: (k: string, v: unknown) => ((eqs[k] = v), tests.push((r) => r[k] === v), q),
      in: (k: string, vs: unknown[]) => (inSizes.push({ table, column: k, size: vs.length }), tests.push((r) => vs.includes(r[k])), q),
      gte: (k: string, v: unknown) => (query.gtes.push(k), tests.push((r) => r[k] != null && cmp(r[k], v) >= 0), q),
      gt: (k: string, v: unknown) => (tests.push((r) => r[k] != null && cmp(r[k], v) > 0), q),
      is: (k: string, v: unknown) => (tests.push((r) => (r[k] ?? null) === v), q),
      not: (k: string, o: string, v: unknown) => {
        if (o !== "is") throw new Error(`fake: not.${o}`);
        return tests.push((r) => (r[k] ?? null) !== v), q;
      },
      order: (k: string, o?: { ascending?: boolean }) => (order.push({ k, asc: o?.ascending !== false }), q),
      limit: (n: number) => ((max = n), q),
      range: (from: number, to: number) => ((start = from), (max = to - from + 1), q),
      maybeSingle: async () => {
        const { data } = run();
        return { data: data[0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, bad),
    };
    return q;
  }
  return { admin: { from } as never, queries, inSizes };
}

let n = 0;
function w(over: Partial<Row> & { tool_call_id: string; table_name: string; created_at: string }): Row {
  return {
    id: `w-${++n}`,
    user_id: USER,
    ai_run_id: null,
    request_id: null,
    tool_name: "emailAssistant",
    source: "other",
    seq: 0,
    row_id: `row-${n}`,
    action: "insert",
    before_image: null,
    after_image: { id: `row-${n}` },
    outcome: "ok",
    error_class: null,
    irreversible_reason: null,
    undone_at: null,
    ...over,
  };
}

function mail(over: Partial<Row> & { graph_id: string; received_at: string }): Row {
  return {
    id: `mm-${over.graph_id.slice(0, 12)}`,
    user_id: USER,
    subject: "Hello",
    from_name: null,
    from_address: null,
    draft_state: "none",
    understanding: null,
    body_text: "Private body text that must never be shown",
    ...over,
  };
}

function seed(settings: Row[] = []): Record<string, Row[]> {
  return {
    user_settings: settings,
    mail_sync_state: [
      { user_id: USER, folder: "inbox", started_at: "2026-12-01T00:00:00.000Z" },
      { user_id: USER, folder: "sent", started_at: "2026-11-01T00:00:00.000Z" },
      { user_id: OTHER, folder: "inbox", started_at: "2026-09-01T00:00:00.000Z" },
    ],
    ai_run_writes: [
      // Email A: a new client and everything hung on it.
      w({ tool_call_id: "graph-a:client", table_name: "clients", row_id: "client-a", after_image: { id: "client-a", name: "Pat Example" }, created_at: "2026-12-11T10:00:00.000Z" }),
      w({ tool_call_id: "graph-a:timeline", table_name: "contact_activities", row_id: "act-a", after_image: { id: "act-a", client_id: "client-a", type: "email" }, created_at: "2026-12-11T10:00:01.000Z" }),
      w({ tool_call_id: "graph-a:memory", table_name: "client_notes", row_id: "note-a", after_image: { id: "note-a", client_id: "client-a", content: "Prefers calls after 5" }, created_at: "2026-12-11T10:00:02.000Z" }),
      w({
        tool_call_id: "graph-a:deal", table_name: "transactions", row_id: "tx-a", action: "update",
        before_image: { id: "tx-a", address: "12 Elm St", date: "2026-12-20" },
        after_image: { id: "tx-a", address: "12 Elm St", date: "2026-12-22" },
        created_at: "2026-12-11T10:00:03.000Z",
      }),
      w({ tool_call_id: "graph-a:people", table_name: "work_contacts", row_id: "wc-a", after_image: { id: "wc-a", name: "Lee Lawyer", role: "lawyer" }, created_at: "2026-12-11T10:00:04.000Z" }),
      w({ tool_call_id: "graph-a:people", seq: 1, table_name: "deal_parties", row_id: "dp-a", after_image: { id: "dp-a", work_contact_id: "wc-a", role: "lawyer" }, created_at: "2026-12-11T10:00:04.000Z" }),
      w({ tool_call_id: "graph-a:people", seq: 2, table_name: "deal_parties", row_id: "dp-a2", after_image: { id: "dp-a2", work_contact_id: "wc-known", role: "lender" }, created_at: "2026-12-11T10:00:04.000Z" }),
      w({ tool_call_id: "graph-a:flags", table_name: "assistant_flags", row_id: "flag-a", after_image: { id: "flag-a", title: "Not sure this is Pat Example" }, irreversible_reason: "a flag is cleared with Done", created_at: "2026-12-11T10:00:06.000Z" }),
      w({ tool_call_id: "graph-a:documents", table_name: "deal_files", row_id: "df-a", after_image: { id: "df-a", address: "12 Elm St" }, irreversible_reason: "a deal file is kept for the record", created_at: "2026-12-11T10:00:05.000Z" }),
      // Email B: a long Graph id, so hashed tool_call_ids. A receipt and its expense.
      w({ tool_call_id: LONG_TCID("receipt"), table_name: "mail_receipts", row_id: "r-b", after_image: { id: "r-b", vendor: "Staples" }, irreversible_reason: "receipt record", created_at: "2026-12-11T11:01:00.000Z" }),
      w({ tool_call_id: LONG_TCID("expense"), table_name: "receipt_expenses", row_id: "exp-b", after_image: { id: "exp-b", vendor: "Staples", total_amount: 45.2 }, created_at: "2026-12-11T11:01:01.000Z" }),
      // Email C: its timeline was undone, its note still stands.
      w({ tool_call_id: "graph-c:timeline", table_name: "contact_activities", row_id: "act-c", after_image: { id: "act-c", client_id: "client-c" }, undone_at: "2026-12-11T12:00:00.000Z", created_at: "2026-12-11T08:01:00.000Z" }),
      w({ tool_call_id: "graph-c:memory", table_name: "contact_tasks", row_id: "task-c", after_image: { id: "task-c", title: "Call back" }, created_at: "2026-12-11T08:01:01.000Z" }),
      // Email E: everything undone, so it drops out.
      w({ tool_call_id: "graph-e:timeline", table_name: "contact_activities", row_id: "act-e", undone_at: "2026-12-11T12:00:00.000Z", created_at: "2026-12-11T07:01:00.000Z" }),
      // Before the 24 hours.
      w({ tool_call_id: "graph-old:timeline", table_name: "contact_activities", row_id: "act-old", after_image: { id: "act-old", client_id: "client-c" }, created_at: "2026-12-09T10:00:00.000Z" }),
      // Not the email assistant (another tool, with an id shaped like the assistant's) and the document reader.
      w({ tool_call_id: "graph-f:expense", tool_name: "createExpense", table_name: "receipt_expenses", row_id: "exp-x", created_at: "2026-12-11T10:30:00.000Z" }),
      w({ tool_call_id: "doc:doc-1:reading", table_name: "deal_conditions", row_id: "cond-1", irreversible_reason: "conditions", created_at: "2026-12-11T10:40:00.000Z" }),
      // Another agent's row.
      w({ user_id: OTHER, tool_call_id: "graph-x:timeline", table_name: "contact_activities", row_id: "act-x", created_at: "2026-12-11T10:50:00.000Z" }),
    ],
    mail_messages: [
      mail({ id: "mm-a", graph_id: "graph-a", received_at: "2026-12-11T09:55:00.000Z", from_name: "Pat Sender", subject: "Offer on 12 Elm", draft_state: "created" }),
      mail({ graph_id: LONG, received_at: "2026-12-11T11:00:00.000Z", applied_at: "2026-12-11T11:01:30.000Z", from_address: "billing@staples.example", subject: "Your receipt" }),
      mail({ id: "mm-c", graph_id: "graph-c", received_at: "2026-12-11T08:00:00.000Z", from_name: "Chris Sender", subject: "Next week", understanding: { contact: { matchedClientId: "client-c" } } }),
      mail({ graph_id: "graph-e", received_at: "2026-12-11T07:00:00.000Z", from_name: "Erin Sender" }),
      mail({ graph_id: "graph-f", received_at: "2026-12-11T10:29:00.000Z", from_name: "Fay Sender" }),
      mail({ id: "mm-old", graph_id: "graph-old", received_at: "2026-12-09T09:00:00.000Z", from_name: "Olive Sender", subject: "Old one" }),
      mail({ id: "mm-backfill", graph_id: "graph-backfill", received_at: "2026-10-01T12:00:00.000Z", from_name: "Bea Backfill" }),
      mail({ user_id: OTHER, graph_id: "graph-x", received_at: "2026-12-11T10:45:00.000Z", from_name: "Xavier" }),
    ],
    work_contacts: [
      { id: "wc-known", user_id: USER, name: "Lou Lender" },
      { id: "wc-other", user_id: OTHER, name: "Not Theirs" },
    ],
    clients: [
      { id: "client-a", user_id: USER, name: "Pat Example" },
      { id: "client-c", user_id: USER, name: "Chris Example" },
    ],
    mail_receipts: [
      { id: "r-1", user_id: USER, decision: "ask", decided_by: "assistant", vendor: "Staples", vendor_key: "staples", total: 45.2, receipt_date: "2026-12-11", category_key: "office", quote: "Total $45.20", mail_message_id: "mm-b", created_at: "2026-12-11T11:01:00.000Z" },
      { id: "r-2", user_id: USER, decision: "business", decided_by: "andrew", vendor: "Esso", vendor_key: "esso", total: 60, receipt_date: "2026-12-11", category_key: "vehicle", quote: "Total $60.00", mail_message_id: "mm-2", created_at: "2026-12-11T11:30:00.000Z" },
      { id: "r-3", user_id: OTHER, decision: "ask", decided_by: "assistant", vendor: "Theirs", vendor_key: "theirs", total: 9, receipt_date: null, category_key: null, quote: "Total $9", mail_message_id: "mm-3", created_at: "2026-12-11T11:40:00.000Z" },
      { id: "r-4", user_id: USER, decision: "ask", decided_by: "assistant", vendor: "Corner Cafe", vendor_key: "corner cafe", total: 12, receipt_date: null, category_key: null, quote: "Total $12.00", mail_message_id: "mm-4", created_at: "2026-12-11T07:00:00.000Z" },
    ],
    assistant_flags: [
      { id: "f-1", user_id: USER, kind: "unsure_match", status: "open", title: "Not sure this is Pat Example", details: { quote: "Hi Andrew, it's Pat" }, mail_message_id: "mm-a", created_at: "2026-12-11T10:00:00.000Z" },
      { id: "f-2", user_id: USER, kind: "discrepancy", status: "dismissed", title: "Closing date differs", details: {}, mail_message_id: "mm-a", created_at: "2026-12-11T10:01:00.000Z" },
      { id: "f-3", user_id: USER, kind: "document_change", status: "open", title: "A document changed", details: {}, mail_message_id: null, created_at: "2026-12-11T10:02:00.000Z" },
      // Open from an email two days ago: still waiting, so it stays.
      { id: "f-4", user_id: USER, kind: "signing_link", status: "open", title: "Sign the waiver", details: { quote: "Please sign" }, mail_message_id: "mm-old", created_at: "2026-12-09T10:00:00.000Z" },
      { id: "f-5", user_id: USER, kind: "condition_email", status: "open", title: "Financing condition mentioned", details: { quote: 5 }, mail_message_id: "mm-c", created_at: "2026-12-11T12:00:00.000Z" },
      { id: "f-6", user_id: OTHER, kind: "unsure_match", status: "open", title: "Someone else's", details: {}, mail_message_id: "mm-x", created_at: "2026-12-11T12:30:00.000Z" },
      // Raised today by the deal backfill from mail before the inbox sync began, and one with no email.
      { id: "f-7", user_id: USER, kind: "discrepancy", status: "open", title: "Backfilled closing date differs", details: {}, mail_message_id: "mm-backfill", created_at: "2026-12-11T12:40:00.000Z" },
      { id: "f-8", user_id: USER, kind: "unsure_match", status: "open", title: "No email behind this", details: {}, mail_message_id: null, created_at: "2026-12-11T12:50:00.000Z" },
    ],
  };
}

describe("graphIdForToolCall and assistantPartOf", () => {
  it("strips the part from a plain id", () => {
    expect(graphIdForToolCall("graph-a:timeline", [])).toBe("graph-a");
    expect(graphIdForToolCall("AAMk:with:colons=:memory", [])).toBe("AAMk:with:colons=");
    expect(assistantPartOf("graph-a:timeline")).toBe("timeline");
  });

  it("finds a hashed id's email among the candidates", () => {
    const id = assistantToolCallId(LONG, "expense");
    expect(id.startsWith("m:")).toBe(true);
    expect(graphIdForToolCall(id, ["graph-a", LONG])).toBe(LONG);
    expect(graphIdForToolCall(id, ["graph-a"])).toBeNull();
    expect(assistantPartOf(id)).toBe("expense");
  });

  it("knows only the assistant's parts", () => {
    expect(assistantPartOf("tc-flight-1")).toBeNull();
    expect(assistantPartOf("graph-a:draft")).toBeNull();
    expect(assistantPartOf("doc:doc-1:reading")).toBe("reading");
  });
});

describe("buildMorningList", () => {
  it("starts 24 hours ago when Done was never pressed or pressed within the day", async () => {
    expect((await buildMorningList(fakeDb(seed()).admin, USER, NOW)).since).toBe(DAY_AGO);
    const recent = seed([{ user_id: USER, assistant_list_done_at: "2026-12-11T12:00:00.000Z" }]);
    expect((await buildMorningList(fakeDb(recent).admin, USER, NOW)).since).toBe(DAY_AGO);
  });

  it("starts at Done when that is earlier, and then shows the older email", async () => {
    const older = seed([
      { user_id: USER, assistant_list_done_at: "2026-12-08T13:00:00.000Z" },
      { user_id: OTHER, assistant_list_done_at: "2026-12-01T00:00:00.000Z" },
    ]);
    const list = await buildMorningList(fakeDb(older).admin, USER, NOW);
    expect(list.since).toBe("2026-12-08T13:00:00.000Z");
    expect(list.emails.map((e) => e.graphId)).toContain("graph-old");
  });

  it("lists questions first: unanswered receipts, then open flags of the four kinds from new mail, however old", async () => {
    const list = await buildMorningList(fakeDb(seed()).admin, USER, NOW);
    expect(list.questions).toEqual([
      { kind: "receipt", id: "r-1", title: "Business or personal? Staples $45.20", detail: "Fri 11 Dec", categoryKey: "office", vendor: "Staples" },
      { kind: "receipt", id: "r-4", title: "Business or personal? Corner Cafe $12.00", detail: null, categoryKey: null, vendor: "Corner Cafe" },
      { kind: "condition_email", id: "f-5", title: "Financing condition mentioned", detail: null, categoryKey: null, vendor: null },
      { kind: "unsure_match", id: "f-1", title: "Not sure this is Pat Example", detail: "Hi Andrew, it's Pat", categoryKey: null, vendor: null },
      { kind: "signing_link", id: "f-4", title: "Sign the waiver", detail: "Please sign", categoryKey: null, vendor: null },
    ]);
  });

  it("hides a receipt Andrew is answering right now, and shows one whose answer was left more than 2 minutes ago", async () => {
    const s = seed();
    s.mail_receipts!.push(
      { id: "r-5", user_id: USER, decision: "ask", decided_by: "andrew", vendor: "Busy Vendor", vendor_key: "busy vendor", total: 5, receipt_date: null, category_key: null, quote: "Total $5", mail_message_id: "mm-5", created_at: "2026-12-11T12:00:00.000Z", updated_at: "2026-12-11T12:59:30.000Z" },
      { id: "r-6", user_id: USER, decision: "ask", decided_by: "andrew", vendor: "Stuck Vendor", vendor_key: "stuck vendor", total: 6, receipt_date: null, category_key: null, quote: "Total $6", mail_message_id: "mm-6", created_at: "2026-12-11T12:00:01.000Z", updated_at: "2026-12-11T12:50:00.000Z" },
    );
    const ids = (await buildMorningList(fakeDb(s).admin, USER, NOW)).questions.map((q) => q.id);
    expect(ids).not.toContain("r-5");
    expect(ids).toContain("r-6");
  });

  it("keeps out flags from backfilled mail or with no email, and every flag when the inbox sync never started", async () => {
    const ids = (await buildMorningList(fakeDb(seed()).admin, USER, NOW)).questions.map((q) => q.id);
    expect(ids).not.toContain("f-7");
    expect(ids).not.toContain("f-8");
    const s = seed();
    s.mail_sync_state = s.mail_sync_state!.filter((r) => !(r.user_id === USER && r.folder === "inbox"));
    const none = await buildMorningList(fakeDb(s).admin, USER, NOW);
    expect(none.questions.map((q) => q.kind)).toEqual(["receipt", "receipt"]);
  });

  it("groups the assistant's writes by email, newest first, leaving out undone, old, other tools, the reader and other agents", async () => {
    const list = await buildMorningList(fakeDb(seed()).admin, USER, NOW);
    expect(list.emails.map((e) => e.graphId)).toEqual([LONG, "graph-a", "graph-c"]);
    const json = JSON.stringify(list);
    expect(json).not.toContain("Private body text");
    expect(json).not.toContain("Xavier");
    expect(json).not.toContain("graph-f");
    expect(json).not.toContain("cond-1");
  });

  it("describes each email: who, subject, lines, reply drafted, tax related", async () => {
    const list = await buildMorningList(fakeDb(seed()).admin, USER, NOW);
    const [b, a, c] = list.emails;
    expect(a).toMatchObject({ who: "Pat Example", subject: "Offer on 12 Elm", receivedAt: "2026-12-11T09:55:00.000Z", replyDrafted: true, taxRelated: true });
    // Oldest first, each saying what was done.
    expect(a!.lines.map((l) => l.text)).toEqual([
      'Added client "Pat Example"',
      "Logged the email on the timeline",
      'Noted "Prefers calls after 5"',
      "Closing date changed to Tue 22 Dec",
      "Linked Lee Lawyer (Lawyer)",
      "Linked Lou Lender (Lender)",
      "Opened a file for the deal",
      'Flagged: "Not sure this is Pat Example"',
    ]);
    expect(b).toMatchObject({ who: "billing", subject: "Your receipt", replyDrafted: false, taxRelated: true });
    expect(b!.lines.map((l) => l.text)).toEqual(["Expense added: Staples $45.20"]);
    // The undone timeline is gone; the client comes from the understanding.
    expect(c).toMatchObject({ who: "Chris Example", replyDrafted: false, taxRelated: false });
    expect(c!.lines.map((l) => l.text)).toEqual(["Follow-up: Call back"]);
  });

  it("says where each line opens: the client, the deals, the people, expenses; a flag nowhere", async () => {
    const list = await buildMorningList(fakeDb(seed()).admin, USER, NOW);
    const [b, a, c] = list.emails;
    const client = { kind: "client", id: "client-a" };
    expect(a!.lines.map((l) => l.link)).toEqual([
      client,
      client,
      client,
      { kind: "deals" },
      { kind: "people" },
      { kind: "people" },
      null, // a deal file whose image names no deal
      null,
    ]);
    expect(b!.lines[0]!.link).toEqual({ kind: "expenses" });
    // A follow-up whose row carries no client opens the email's client.
    expect(c!.lines[0]!.link).toEqual({ kind: "client", id: "client-c" });
  });

  it("offers undo for the undoable parts in order expense, memory, timeline, deal, people, client", async () => {
    const list = await buildMorningList(fakeDb(seed()).admin, USER, NOW);
    const [b, a, c] = list.emails;
    expect(a!.undoParts).toEqual(["graph-a:memory", "graph-a:timeline", "graph-a:deal", "graph-a:people", "graph-a:client"]);
    expect(b!.undoParts).toEqual([LONG_TCID("expense")]);
    expect(c!.undoParts).toEqual(["graph-c:memory"]);
  });

  it("finds an older email's expense, answered since, through its receipt", async () => {
    const OLD_LONG = `AAMk${"B".repeat(140)}=`;
    const s = seed();
    s.ai_run_writes!.push(
      w({ tool_call_id: assistantToolCallId(OLD_LONG, "expense"), table_name: "receipt_expenses", row_id: "exp-old", after_image: { id: "exp-old", vendor: "Office Depot" }, created_at: "2026-12-11T12:30:00.000Z" }),
    );
    s.mail_messages!.push(mail({ id: "mm-old-long", graph_id: OLD_LONG, received_at: "2026-12-04T15:00:00.000Z", from_name: "Office Depot", subject: "Order 123" }));
    s.mail_receipts!.push({ id: "r-old", user_id: USER, decision: "business", decided_by: "andrew", vendor: "Office Depot", vendor_key: "office depot", total: 30, receipt_date: "2026-12-04", category_key: "office", quote: "Total $30", mail_message_id: "mm-old-long", expense_id: "exp-old", created_at: "2026-12-04T15:01:00.000Z" });
    const list = await buildMorningList(fakeDb(s).admin, USER, NOW);
    const entry = list.emails.find((e) => e.graphId === OLD_LONG);
    expect(entry).toMatchObject({ who: "Office Depot", subject: "Order 123", taxRelated: true, undoParts: [assistantToolCallId(OLD_LONG, "expense")] });
  });

  it("leaves out the deal backfill's writes made today for email from before the inbox sync began", async () => {
    const OLD_LONG = `AAMk${"C".repeat(140)}=`;
    const s = seed();
    s.ai_run_writes!.push(
      w({ tool_call_id: "graph-backfill:documents", table_name: "deal_files", row_id: "df-bf", after_image: { id: "df-bf", address: "9 Old Rd" }, irreversible_reason: "kept", created_at: "2026-12-11T10:20:00.000Z" }),
      w({ tool_call_id: "graph-backfill:people", table_name: "work_contacts", row_id: "wc-bf", after_image: { id: "wc-bf", name: "Old Lawyer" }, created_at: "2026-12-11T10:20:01.000Z" }),
      w({ tool_call_id: assistantToolCallId(OLD_LONG, "documents"), table_name: "deal_files", row_id: "df-bf2", after_image: { id: "df-bf2", address: "7 Old Ln" }, irreversible_reason: "kept", created_at: "2026-12-11T10:21:00.000Z" }),
    );
    // Stamped as acted on today, so the hashed id is found among the window's mail.
    s.mail_messages!.push(mail({ id: "mm-bf2", graph_id: OLD_LONG, received_at: "2026-10-02T12:00:00.000Z", applied_at: "2026-12-11T10:21:00.000Z", from_name: "Old Sender" }));
    const list = await buildMorningList(fakeDb(s).admin, USER, NOW);
    expect(list.emails.map((e) => e.graphId)).toEqual([LONG, "graph-a", "graph-c"]);
    expect(JSON.stringify(list)).not.toMatch(/Old Lawyer|9 Old Rd|7 Old Ln|Bea Backfill|Old Sender/);
  });

  it("shows no changes when the inbox sync never started", async () => {
    const s = seed();
    s.mail_sync_state = s.mail_sync_state!.filter((r) => !(r.user_id === USER && r.folder === "inbox"));
    expect((await buildMorningList(fakeDb(s).admin, USER, NOW)).emails).toEqual([]);
  });

  it("reads every write of an action past the 1,000-row page, and says when the window was cut short", async () => {
    const s = seed();
    s.mail_messages!.push(mail({ id: "mm-big", graph_id: "graph-big", received_at: "2026-12-11T12:00:00.000Z", from_name: "Big Sender" }));
    for (let i = 0; i < 1000; i++) {
      s.ai_run_writes!.push(w({ tool_call_id: "graph-big:memory", seq: i, table_name: "client_notes", row_id: `big-${i}`, after_image: { id: `big-${i}` }, created_at: "2026-12-11T12:01:00.000Z" }));
    }
    // The last write can't be undone: the whole action must then not be offered.
    s.ai_run_writes!.push(w({ tool_call_id: "graph-big:memory", seq: 1000, table_name: "client_notes", row_id: "big-last", after_image: { id: "big-last" }, irreversible_reason: "can't", created_at: "2026-12-11T12:02:00.000Z" }));
    const list = await buildMorningList(fakeDb(s).admin, USER, NOW);
    const big = list.emails.find((e) => e.graphId === "graph-big");
    expect(big?.undoParts).toEqual([]);
    expect(list.truncated).toBe(true);
    expect((await buildMorningList(fakeDb(seed()).admin, USER, NOW)).truncated).toBeUndefined();
  });

  it("asks for at most 25 tool_call_ids at a time", async () => {
    const s = seed();
    for (let i = 0; i < 30; i++) {
      s.mail_messages!.push(mail({ id: `mm-many-${i}`, graph_id: `graph-many-${i}`, received_at: "2026-12-11T06:00:00.000Z" }));
      s.ai_run_writes!.push(w({ tool_call_id: `graph-many-${i}:people`, table_name: "work_contacts", row_id: `wc-many-${i}`, after_image: { id: `wc-many-${i}`, name: `Person ${i}` }, created_at: "2026-12-11T06:01:00.000Z" }));
    }
    const db = fakeDb(s);
    const list = await buildMorningList(db.admin, USER, NOW);
    expect(list.emails).toHaveLength(33);
    const calls = db.inSizes.filter((c) => c.table === "ai_run_writes" && c.column === "tool_call_id");
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(c.size).toBeLessThanOrEqual(25);
  });

  it("asks about people the assistant saved who could change a closing date, oldest first, after receipts and before flags", async () => {
    const s = seed();
    const c = (over: Row) => ({ user_id: USER, confirmed_at: null, trust_declined_at: null, company: null, ...over });
    s.work_contacts!.push(
      c({ id: "wc-law", name: "Lee Lawyer", role: "lawyer", email: "lee@law.example", company: "Lee Law", created_at: "2026-12-10T10:00:00.000Z" }),
      c({ id: "wc-tc", name: "", role: "transaction_coordinator", email: "tc@brokerage.example", created_at: "2026-12-09T10:00:00.000Z" }),
      c({ id: "wc-yes", name: "Tia Trusted", role: "lender", email: "tia@bank.example", confirmed_at: "2026-12-01T00:00:00.000Z", created_at: "2026-12-01T00:00:00.000Z" }),
      c({ id: "wc-no", name: "Ned No", role: "lender", email: "ned@bank.example", trust_declined_at: "2026-12-02T00:00:00.000Z", created_at: "2026-12-01T00:00:00.000Z" }),
      c({ id: "wc-insp", name: "Ida Inspector", role: "inspector", email: "ida@inspect.example", created_at: "2026-12-01T00:00:00.000Z" }),
      c({ id: "wc-noemail", name: "Lou Lawyer", role: "lawyer", email: null, created_at: "2026-12-01T00:00:00.000Z" }),
      c({ id: "wc-theirs", user_id: OTHER, name: "Not Theirs", role: "lawyer", email: "x@law.example", created_at: "2026-12-01T00:00:00.000Z" }),
    );
    const list = await buildMorningList(fakeDb(s).admin, USER, NOW);
    const contacts = list.questions.filter((q) => q.kind === "contact");
    expect(contacts).toEqual([
      { kind: "contact", id: "wc-tc", title: "Let tc@brokerage.example (Transaction coordinator) update closing dates?", detail: "tc@brokerage.example. Saved from an email.", categoryKey: null, vendor: null },
      { kind: "contact", id: "wc-law", title: "Let Lee Lawyer (Lawyer) update closing dates?", detail: "lee@law.example, Lee Law. Saved from an email.", categoryKey: null, vendor: null },
    ]);
    const kinds = list.questions.map((q) => q.kind);
    expect(kinds.indexOf("contact")).toBeGreaterThan(kinds.lastIndexOf("receipt"));
    const firstFlag = kinds.findIndex((k) => k !== "receipt" && k !== "contact");
    if (firstFlag >= 0) expect(firstFlag).toBeGreaterThan(kinds.lastIndexOf("contact"));
  });

  it("scopes every query to the user", async () => {
    const db = fakeDb(seed());
    await buildMorningList(db.admin, USER, NOW);
    const tables = new Set(db.queries.map((q) => q.table));
    for (const t of ["user_settings", "mail_sync_state", "ai_run_writes", "mail_messages", "clients", "mail_receipts", "assistant_flags", "work_contacts"]) {
      expect(tables.has(t)).toBe(true);
    }
    for (const q of db.queries) expect(q.eqs.user_id, q.table).toBe(USER);
  });

  it("never reaches back more than 7 days, however long ago Done was pressed", async () => {
    const s = seed([{ user_id: USER, assistant_list_done_at: "2026-11-20T13:00:00.000Z" }]);
    expect((await buildMorningList(fakeDb(s).admin, USER, NOW)).since).toBe("2026-12-04T13:00:00.000Z");
  });

  it("finds long ids among acted-on mail read newest first without the understanding, then reads only the matches in full", async () => {
    const db = fakeDb(seed());
    const list = await buildMorningList(db.admin, USER, NOW);
    expect(list.emails.map((e) => e.graphId)).toContain(LONG);
    const scans = db.queries.filter((q) => q.table === "mail_messages" && q.gtes.length > 0);
    expect(scans.some((q) => q.gtes.includes("applied_at"))).toBe(true);
    // No wide read by date carries the understanding.
    for (const q of scans) expect(q.columns).not.toContain("understanding");
  });

  it("shows a long-id email whose apply failed part way (not marked applied), with its lines and undo", async () => {
    const HALF = `AAMk${"H".repeat(140)}=`;
    const s = seed();
    s.ai_run_writes!.push(
      w({ tool_call_id: assistantToolCallId(HALF, "client"), table_name: "clients", row_id: "client-h", after_image: { id: "client-h", name: "Hal Example" }, created_at: "2026-12-11T12:10:00.000Z" }),
      w({ tool_call_id: assistantToolCallId(HALF, "timeline"), table_name: "contact_activities", row_id: "act-h", after_image: { id: "act-h", client_id: "client-h" }, created_at: "2026-12-11T12:10:01.000Z" }),
    );
    s.mail_messages!.push(mail({ id: "mm-half", graph_id: HALF, received_at: "2026-12-11T12:05:00.000Z", applied_at: null, apply_attempts: 2, from_name: "Hal Sender" }));
    s.clients!.push({ id: "client-h", user_id: USER, name: "Hal Example" });
    const db = fakeDb(s);
    const list = await buildMorningList(db.admin, USER, NOW);
    const entry = list.emails.find((e) => e.graphId === HALF);
    expect(entry?.lines.map((l) => l.text)).toEqual(['Added client "Hal Example"', "Logged the email on the timeline"]);
    expect(entry?.undoParts).toEqual([assistantToolCallId(HALF, "timeline"), assistantToolCallId(HALF, "client")]);
    for (const q of db.queries.filter((x) => x.table === "mail_messages" && x.gtes.length > 0)) expect(q.columns).not.toContain("understanding");
    for (const q of db.queries) expect(q.eqs.user_id, q.table).toBe(USER);
  });

  it("says the list may be cut short when acted-on mail fills the read", async () => {
    const s = seed();
    for (let i = 0; i < 1000; i++) {
      s.mail_messages!.push(mail({ id: `mm-busy-${i}`, graph_id: `graph-busy-${i}`, received_at: "2026-12-11T06:00:00.000Z", applied_at: "2026-12-11T12:30:00.000Z" }));
    }
    const list = await buildMorningList(fakeDb(s).admin, USER, NOW);
    expect(list.truncated).toBe(true);
  });

  it("returns an empty list when there is nothing", async () => {
    const list = await buildMorningList(fakeDb({}).admin, USER, NOW);
    expect(list).toEqual({ since: DAY_AGO, questions: [], emails: [] });
  });
});
