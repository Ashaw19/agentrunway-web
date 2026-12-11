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
  const x = typeof a === "string" ? Date.parse(a) : (a as number);
  const y = typeof b === "string" ? Date.parse(b) : (b as number);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** A small PostgREST look-alike: select, eq, in, gte, order, limit, maybeSingle. Records every query's eq filters. */
function fakeDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const queries: Array<{ table: string; eqs: Record<string, unknown> }> = [];

  function from(table: string) {
    const rows = tables[table] ?? [];
    const eqs: Record<string, unknown> = {};
    queries.push({ table, eqs });
    const tests: Array<(r: Row) => boolean> = [];
    let order: { k: string; asc: boolean } | null = null;
    let max = Infinity;
    const run = () => {
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (order) {
        const { k, asc } = order;
        hit = [...hit].sort((a, b) => cmp(a[k], b[k]) * (asc ? 1 : -1));
      }
      return { data: hit.slice(0, max).map((r) => ({ ...r })), error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (k: string, v: unknown) => ((eqs[k] = v), tests.push((r) => r[k] === v), q),
      in: (k: string, vs: unknown[]) => (tests.push((r) => vs.includes(r[k])), q),
      gte: (k: string, v: unknown) => (tests.push((r) => r[k] != null && cmp(r[k], v) >= 0), q),
      not: (k: string, o: string, v: unknown) => {
        if (o !== "is") throw new Error(`fake: not.${o}`);
        return tests.push((r) => (r[k] ?? null) !== v), q;
      },
      order: (k: string, o?: { ascending?: boolean }) => ((order = { k, asc: o?.ascending !== false }), q),
      limit: (n: number) => ((max = n), q),
      maybeSingle: async () => {
        const { data } = run();
        return { data: data[0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, bad),
    };
    return q;
  }
  return { admin: { from } as never, queries };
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
      w({ tool_call_id: "graph-a:memory", table_name: "client_notes", row_id: "note-a", after_image: { id: "note-a", client_id: "client-a" }, created_at: "2026-12-11T10:00:02.000Z" }),
      w({
        tool_call_id: "graph-a:deal", table_name: "transactions", row_id: "tx-a", action: "update",
        before_image: { id: "tx-a", address: "12 Elm St", date: "2026-12-20" },
        after_image: { id: "tx-a", address: "12 Elm St", date: "2026-12-22" },
        created_at: "2026-12-11T10:00:03.000Z",
      }),
      w({ tool_call_id: "graph-a:people", table_name: "work_contacts", row_id: "wc-a", after_image: { id: "wc-a", name: "Lee Lawyer" }, created_at: "2026-12-11T10:00:04.000Z" }),
      w({ tool_call_id: "graph-a:flags", table_name: "assistant_flags", row_id: "flag-a", after_image: { id: "flag-a" }, irreversible_reason: "a flag is cleared with Done", created_at: "2026-12-11T10:00:06.000Z" }),
      w({ tool_call_id: "graph-a:documents", table_name: "deal_files", row_id: "df-a", after_image: { id: "df-a", address: "12 Elm St" }, irreversible_reason: "a deal file is kept for the record", created_at: "2026-12-11T10:00:05.000Z" }),
      // Email B: a long Graph id, so hashed tool_call_ids. A receipt and its expense.
      w({ tool_call_id: LONG_TCID("receipt"), table_name: "mail_receipts", row_id: "r-b", after_image: { id: "r-b", vendor: "Staples" }, irreversible_reason: "receipt record", created_at: "2026-12-11T11:01:00.000Z" }),
      w({ tool_call_id: LONG_TCID("expense"), table_name: "receipt_expenses", row_id: "exp-b", after_image: { id: "exp-b", vendor: "Staples" }, created_at: "2026-12-11T11:01:01.000Z" }),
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
      mail({ graph_id: LONG, received_at: "2026-12-11T11:00:00.000Z", from_address: "billing@staples.example", subject: "Your receipt" }),
      mail({ id: "mm-c", graph_id: "graph-c", received_at: "2026-12-11T08:00:00.000Z", from_name: "Chris Sender", subject: "Next week", understanding: { contact: { matchedClientId: "client-c" } } }),
      mail({ graph_id: "graph-e", received_at: "2026-12-11T07:00:00.000Z", from_name: "Erin Sender" }),
      mail({ graph_id: "graph-f", received_at: "2026-12-11T10:29:00.000Z", from_name: "Fay Sender" }),
      mail({ id: "mm-old", graph_id: "graph-old", received_at: "2026-12-09T09:00:00.000Z", from_name: "Olive Sender", subject: "Old one" }),
      mail({ id: "mm-backfill", graph_id: "graph-backfill", received_at: "2026-10-01T12:00:00.000Z", from_name: "Bea Backfill" }),
      mail({ user_id: OTHER, graph_id: "graph-x", received_at: "2026-12-11T10:45:00.000Z", from_name: "Xavier" }),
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
    // Oldest first; with no name on record the label stays rather than an empty line.
    expect(a!.lines).toEqual(["Pat Example", "Email assistant", "Email assistant", "12 Elm St", "Lee Lawyer", "12 Elm St", "Email assistant"]);
    for (const line of a!.lines) expect(line.startsWith("Email assistant:")).toBe(false);
    expect(b).toMatchObject({ who: "billing", subject: "Your receipt", replyDrafted: false, taxRelated: true });
    expect(b!.lines).toEqual(["Staples", "Staples"]);
    // The undone timeline is gone; the client comes from the understanding.
    expect(c).toMatchObject({ who: "Chris Example", replyDrafted: false, taxRelated: false });
    expect(c!.lines).toEqual(["Call back"]);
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

  it("scopes every query to the user", async () => {
    const db = fakeDb(seed());
    await buildMorningList(db.admin, USER, NOW);
    const tables = new Set(db.queries.map((q) => q.table));
    for (const t of ["user_settings", "mail_sync_state", "ai_run_writes", "mail_messages", "clients", "mail_receipts", "assistant_flags"]) {
      expect(tables.has(t)).toBe(true);
    }
    for (const q of db.queries) expect(q.eqs.user_id, q.table).toBe(USER);
  });

  it("returns an empty list when there is nothing", async () => {
    const list = await buildMorningList(fakeDb({}).admin, USER, NOW);
    expect(list).toEqual({ since: DAY_AGO, questions: [], emails: [] });
  });
});
