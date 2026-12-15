/** Reply drafts and phone alerts for new mail. Made-up data only; an in-memory fake admin client and a fake Graph. */
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERTS_START, pushAt, runDraftsAndAlerts, type DraftsAlertsDeps } from "../mail/drafts-alerts";
import { NOTICE_ONLY_SENDERS } from "../mail/notice-senders";
import { resetApnsTokenCache } from "../push/apns";
import { alertAt } from "../mail/reply-rules";
import { validateUnderstanding, type MailUnderstanding, type MailUnderstandingRaw } from "../mail/understanding";

type Row = Record<string, unknown>;
type Err = { code?: string; message: string };

/** A LIKE / ILIKE pattern as a case-insensitive whole-value regex: % any run, _ one character, a backslash escapes. */
function likeRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\" && i + 1 < pattern.length) out += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else if (c === "%") out += ".*";
    else if (c === "_") out += ".";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "is");
}

/** A row's value at a PostgREST path: "col", "col->>key" or "col->a->>key" (text). */
function atPath(r: Row, path: string): unknown {
  const [head, text] = path.split("->>");
  const parts = head!.split("->");
  let v: unknown = r[parts[0]!];
  for (const k of parts.slice(1)) v = v && typeof v === "object" ? (v as Row)[k] : undefined;
  if (text === undefined) return v;
  const t = v && typeof v === "object" ? (v as Row)[text] : undefined;
  return t == null ? null : String(t);
}

const USER = "user-1";
const STARTED = "2026-12-01T00:00:00.000Z";
/** Monday 14 Dec 2026, 10:00 Atlantic (AST, UTC-4). */
const NOW = "2026-12-14T14:00:00.000Z";

const asTime = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : v);
const cmp = (a: unknown, b: unknown) => {
  const x = asTime(a) as number;
  const y = asTime(b) as number;
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * A small PostgREST look-alike over arrays: select, eq, in, is, not(is), gte,
 * lt, order, limit, update (returns the changed rows), upsert with
 * ignoreDuplicates (returns only rows it inserted). assistant_alerts rows get
 * created_at / updated_at from the clock, as the table default and trigger do.
 */
function fakeDb(seed: Record<string, Row[]>, clock: () => Date) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const failures: Array<{ table: string; op: string }> = [];
  const inCalls: Array<{ table: string; column: string; size: number }> = [];
  let broken = false;
  let n = 0;

  function from(table: string) {
    if (broken) throw new Error("database unreachable");
    const rows = (tables[table] ??= []);
    let op: "select" | "update" | "upsert" = "select";
    let payload: Row[] = [];
    let patch: Row = {};
    let conflict: string[] = ["id"];
    const tests: Array<(r: Row) => boolean> = [];
    let order: { k: string; asc: boolean } | null = null;
    let max = Infinity;

    const run = (): { data: Row[] | null; error: Err | null } => {
      if (failures.some((f) => f.table === table && f.op === op)) return { data: null, error: { code: "XX000", message: "boom" } };
      const stamp = clock().toISOString();
      if (op === "upsert") {
        const made: Row[] = [];
        for (const r of payload) {
          if (rows.some((x) => conflict.every((k) => x[k] === r[k]))) continue;
          const defaults: Row = table === "assistant_alerts" ? { event_id: null } : {};
          const row: Row = { id: `${table}-${++n}`, created_at: stamp, updated_at: stamp, ...defaults, ...r };
          rows.push(row);
          made.push({ ...row });
        }
        return { data: made, error: null };
      }
      let hit = rows.filter((r) => tests.every((t) => t(r)));
      if (op === "update") for (const r of hit) Object.assign(r, patch, table === "assistant_alerts" ? { updated_at: stamp } : {});
      if (order) {
        const { k, asc } = order;
        hit = [...hit].sort((a, b) => cmp(a[k], b[k]) * (asc ? 1 : -1));
      }
      return { data: hit.slice(0, max).map((r) => ({ ...r })), error: null };
    };

    const q: Record<string, unknown> = {
      select: () => q,
      update: (p: Row) => ((op = "update"), (patch = p), q),
      upsert: (r: Row | Row[], o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        if (!o?.ignoreDuplicates) throw new Error("fake: upsert only with ignoreDuplicates");
        op = "upsert";
        payload = Array.isArray(r) ? r : [r];
        conflict = (o.onConflict ?? "id").split(",").map((s) => s.trim());
        return q;
      },
      eq: (k: string, v: unknown) => {
        const [col, path] = k.split("->>");
        const val = (r: Row) => {
          if (path === undefined) return r[col!];
          const j = r[col!] as Row | null;
          return j == null || j[path] == null ? null : String(j[path]);
        };
        tests.push((r) => val(r) === v);
        return q;
      },
      in: (k: string, vs: unknown[]) => {
        inCalls.push({ table, column: k, size: vs.length });
        tests.push((r) => vs.includes(r[k]));
        return q;
      },
      is: (k: string, v: unknown) => (tests.push((r) => (r[k] ?? null) === v), q),
      neq: (k: string, v: unknown) => (tests.push((r) => r[k] !== v), q),
      ilike: (k: string, p: string) => {
        tests.push((r) => {
          const v = atPath(r, k);
          return typeof v === "string" && likeRegex(p).test(v);
        });
        return q;
      },
      not: (k: string, o: string, v: unknown) => {
        if (o !== "is") throw new Error(`fake: not.${o}`);
        tests.push((r) => (r[k] ?? null) !== v);
        return q;
      },
      gte: (k: string, v: unknown) => (tests.push((r) => r[k] != null && cmp(r[k], v) >= 0), q),
      lt: (k: string, v: unknown) => (tests.push((r) => r[k] != null && cmp(r[k], v) < 0), q),
      lte: (k: string, v: unknown) => (tests.push((r) => r[k] != null && cmp(r[k], v) <= 0), q),
      order: (k: string, o?: { ascending?: boolean }) => ((order = { k, asc: o?.ascending !== false }), q),
      limit: (k: number) => ((max = k), q),
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, bad),
    };
    return q;
  }

  return {
    admin: { from } as never,
    tables,
    rows: (t: string) => (tables[t] ??= []),
    inCalls,
    failOn: (table: string, op: string) => failures.push({ table, op }),
    breakAll: () => {
      broken = true;
    },
  };
}

function u(over: Partial<MailUnderstanding> = {}): MailUnderstanding {
  return {
    senderRole: "client",
    contact: { matchedClientId: "client-1", matchedWorkContactId: null, newPerson: null },
    deal: { ref: null, evidence: "" },
    facts: [],
    personalDetails: [],
    documents: [],
    signingNotice: null,
    receipt: null,
    lead: null,
    replyOwed: true,
    draftReply: "Thanks Pat, I will call you this afternoon.",
    confidence: { contact: "high", deal: "high" },
    ...over,
  };
}

function mail(over: Row = {}): Row {
  return {
    id: "m1",
    user_id: USER,
    graph_id: "g1",
    conversation_id: "conv-1",
    folder: "inbox",
    from_name: "Pat Example",
    from_address: "pat@example.test",
    subject: "Offer on 12 Elm",
    received_at: "2026-12-14T13:00:00.000Z",
    applied_at: "2026-12-14T13:05:00.000Z",
    understanding: u(),
    draft_state: "none",
    draft_graph_id: null,
    draft_web_link: null,
    draft_attempts: 0,
    replied_at: null,
    ...over,
  };
}

function sent(over: Row = {}): Row {
  return mail({ id: "s1", graph_id: "gs1", folder: "sent", from_name: "Agent", from_address: "agent@example.test", understanding: null, applied_at: null, ...over });
}

function setup(seed: Record<string, Row[]> = {}, start = NOW, push: DraftsAlertsDeps["push"] = null) {
  let now = new Date(start);
  const clock = () => now;
  const db = fakeDb({ mail_sync_state: [{ user_id: USER, folder: "inbox", started_at: STARTED }], mail_messages: [], ...seed }, clock);
  let k = 0;
  const graph = {
    createReplyDraft: vi.fn(async (_token: string, _id: string, _text: string, _opts?: { to?: string; subject?: string }) => {
      k++;
      return { id: `draft-${k}`, webLink: `https://outlook.example.test/draft-${k}` };
    }),
    findDraftInConversation: vi.fn(async (_token: string, _conv: string) => null as { id: string; webLink: string | null } | null),
    createAlert: vi.fn(async (_token: string, _input: unknown) => ({ id: `event-${++k}` })),
    deleteAlert: vi.fn(async (_token: string, _id: string) => undefined),
  };
  let token: string | null = "tok";
  const deps: DraftsAlertsDeps = {
    admin: db.admin,
    now: clock,
    tokenForUser: async () => token,
    graph: graph as never,
    push,
  };
  return {
    db,
    graph,
    run: (deadlineMs?: number) => runDraftsAndAlerts(deps, { deadlineMs }),
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    setNow: (iso: string) => {
      now = new Date(iso);
    },
    noToken: () => {
      token = null;
    },
    msg: (id = "m1") => db.rows("mail_messages").find((r) => r.id === id)!,
    alerts: () => db.rows("assistant_alerts"),
  };
}

/** New inbox mail with no reply owed (so no draft), for flags to point at. */
const flagMailRow = () => mail({ understanding: u({ replyOwed: false }) });

type AlertArg = { at: Date; title: string; what: string; draftText?: string; draftWebLink?: string; arUrl?: string; transactionId?: string };
const alertArg = (s: ReturnType<typeof setup>, i = 0) => s.graph.createAlert.mock.calls[i]![1] as AlertArg;

const MIN = 60 * 1000;

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("no network in tests");
  });
  vi.stubGlobal("fetch", fetchSpy);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("runDraftsAndAlerts: drafts and reply alerts", () => {
  it("drafts the reply and raises one reply alert with the draft link", async () => {
    const s = setup({ mail_messages: [mail()] });
    const out = await s.run();

    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.graph.createReplyDraft.mock.calls[0]).toEqual(["tok", "g1", "Thanks Pat, I will call you this afternoon."]);
    expect(s.msg()).toMatchObject({
      draft_state: "created",
      draft_graph_id: "draft-1",
      draft_web_link: "https://outlook.example.test/draft-1",
      draft_attempts: 1,
    });
    const a = alertArg(s);
    expect(a.title).toBe("Reply drafted for Pat Example");
    expect(a.what).toBe("Email from Pat Example: Offer on 12 Elm");
    expect(a.draftText).toBe("Thanks Pat, I will call you this afternoon.");
    expect(a.draftWebLink).toBe("https://outlook.example.test/draft-1");
    expect(a.arUrl).toBe("https://agentrunway.ca/assistant");
    expect(a.at.toISOString()).toBe(new Date(Date.parse(NOW) + 5 * MIN).toISOString());
    expect(s.alerts()).toHaveLength(1);
    expect(s.alerts()[0]).toMatchObject({ user_id: USER, kind: "reply", source_id: "m1", status: "sent", event_id: "event-2" });
  });

  it("does nothing more on the next run", async () => {
    const s = setup({ mail_messages: [mail()] });
    await s.run();
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
  });

  it("uses the sender's address when there is no name, and no dashes in alert text", async () => {
    const s = setup({ mail_messages: [mail({ from_name: null, subject: "Offer \u2014 12 Elm \u2013 counter" })] });
    await s.run();
    const a = alertArg(s);
    expect(a.title).toBe("Reply drafted for pat");
    expect(a.what).not.toMatch(/[\u2013\u2014]/);
    expect(a.what).toBe("Email from pat: Offer - 12 Elm - counter");
  });

  it("says no subject when there is none", async () => {
    const s = setup({ mail_messages: [mail({ subject: "  " })] });
    await s.run();
    expect(alertArg(s).what).toBe("Email from Pat Example: no subject");
  });

  it("a request that died mid-call: finds the existing draft and never creates a second", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "requesting", draft_attempts: 1 })] });
    s.graph.findDraftInConversation.mockResolvedValueOnce({ id: "draft-old", webLink: "https://outlook.example.test/draft-old" });
    const out = await s.run();
    expect(s.graph.findDraftInConversation).toHaveBeenCalledWith("tok", "conv-1");
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.msg()).toMatchObject({ draft_state: "created", draft_graph_id: "draft-old", draft_attempts: 2 });
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/draft-old");
    expect(out.alerts).toBe(1);
  });

  it("a request that died mid-call with no draft in Outlook: creates it", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "requesting", draft_attempts: 1 })] });
    await s.run();
    expect(s.graph.findDraftInConversation).toHaveBeenCalledTimes(1);
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.msg()).toMatchObject({ draft_state: "created", draft_graph_id: "draft-1" });
  });

  it("a fresh row never looks in Drafts first", async () => {
    const s = setup({ mail_messages: [mail()] });
    await s.run();
    expect(s.graph.findDraftInConversation).not.toHaveBeenCalled();
  });

  it("createReplyDraft 401: back to none, no alert, error counted; failed after 3 then the alert goes without a link", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createReplyDraft.mockRejectedValue(Object.assign(new Error("Outlook draft create failed: 401"), { status: 401 }));

    const first = await s.run();
    expect(first).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 1 });
    expect(s.msg()).toMatchObject({ draft_state: "none", draft_attempts: 1 });
    expect(s.alerts()).toHaveLength(0);

    s.advance(5 * MIN);
    await s.run();
    expect(s.msg()).toMatchObject({ draft_state: "none", draft_attempts: 2 });

    s.advance(5 * MIN);
    const third = await s.run();
    expect(s.msg()).toMatchObject({ draft_state: "failed", draft_attempts: 3 });
    expect(third.alerts).toBe(1);
    const a = alertArg(s);
    expect(a.title).toBe("Reply needed: Pat Example");
    expect(a.draftWebLink).toBeUndefined();

    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(3);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
  });

  it("a draft call with no answer (timeout) is left requesting, so the next run looks in Drafts first", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createReplyDraft.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    await s.run();
    expect(s.msg()).toMatchObject({ draft_state: "requesting", draft_attempts: 1 });
    s.graph.findDraftInConversation.mockResolvedValueOnce({ id: "draft-x", webLink: null });
    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.msg()).toMatchObject({ draft_state: "created", draft_graph_id: "draft-x" });
  });

  it("an email whose draft already failed gets a Reply needed alert with no draft link", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "failed", draft_attempts: 3 })] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    const a = alertArg(s);
    expect(a.title).toBe("Reply needed: Pat Example");
    expect(a.draftWebLink).toBeUndefined();
    expect(a.title).not.toContain("drafted");
  });

  it("an email with a created draft keeps Reply drafted for, with the link", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "created", draft_graph_id: "d9", draft_web_link: "https://outlook.example.test/d9", draft_attempts: 1 })] });
    await s.run();
    expect(alertArg(s).title).toBe("Reply drafted for Pat Example");
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/d9");
  });

  it("a 429 from createReplyDraft is not a counted attempt: back to none, attempts unchanged, never failed", async () => {
    const s = setup({ mail_messages: [mail()] });
    const throttled = Object.assign(new Error("Outlook draft create failed: 429"), { status: 429 });
    s.graph.createReplyDraft.mockRejectedValueOnce(throttled).mockRejectedValueOnce(throttled)
      .mockRejectedValueOnce(throttled).mockRejectedValueOnce(throttled);
    for (let i = 0; i < 4; i++) {
      const out = await s.run();
      expect(out.drafts).toBe(0);
      expect(out.errors).toBe(1);
      expect(s.msg()).toMatchObject({ draft_state: "none", draft_attempts: 0 });
      expect(s.alerts()).toHaveLength(0);
      s.advance(5 * MIN);
    }
    const out = await s.run();
    expect(out.drafts).toBe(1);
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(5);
    expect(s.msg()).toMatchObject({ draft_state: "created", draft_attempts: 1 });
    expect(alertArg(s).title).toBe("Reply drafted for Pat Example");
  });

  it("a 429 on a stale claim puts it back to requesting with its attempts, so the next run still looks in Drafts", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "requesting", draft_attempts: 2 })] });
    s.graph.createReplyDraft.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 429 }));
    await s.run();
    expect(s.msg()).toMatchObject({ draft_state: "requesting", draft_attempts: 2 });
    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.findDraftInConversation).toHaveBeenCalledTimes(2);
    expect(s.msg()).toMatchObject({ draft_state: "created", draft_attempts: 3 });
  });

  it("drafts at most 10 per run, oldest first", async () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      mail({ id: `m${i}`, graph_id: `g${i}`, conversation_id: `conv-${i}`, received_at: new Date(Date.parse(NOW) - (60 - i) * MIN).toISOString() }),
    );
    const s = setup({ mail_messages: rows });
    const out = await s.run();
    expect(out.drafts).toBe(10);
    expect(s.graph.createReplyDraft.mock.calls.map((c) => c[1])).toEqual(rows.slice(0, 10).map((r) => r.graph_id));
    expect(s.msg("m11").draft_state).toBe("none");
  });
});

describe("runDraftsAndAlerts: finding the mail", () => {
  it("finds every email owing a reply even when 600 rows are in the window", async () => {
    const base = Date.parse(NOW) - 601 * MIN;
    const owed = new Set([0, 1, 2, 597, 598]);
    const rows = Array.from({ length: 600 }, (_, i) =>
      mail({
        id: `m${i}`, graph_id: `g${i}`, conversation_id: `conv-${i}`,
        received_at: new Date(base + i * MIN).toISOString(),
        understanding: owed.has(i) ? u() : u({ replyOwed: false }),
      }),
    );
    const s = setup({ mail_messages: rows });
    const out = await s.run();
    expect(out.drafts).toBe(5);
    expect(s.graph.createReplyDraft.mock.calls.map((c) => c[1])).toEqual(["g0", "g1", "g2", "g597", "g598"]);
  });

  it("looks up Sent by conversation in chunks of 20", async () => {
    const rows = Array.from({ length: 45 }, (_, i) =>
      mail({ id: `m${i}`, graph_id: `g${i}`, conversation_id: `conv-${i}`, received_at: new Date(Date.parse(NOW) - (50 - i) * MIN).toISOString() }),
    );
    const s = setup({ mail_messages: rows });
    await s.run();
    const sizes = s.db.inCalls.filter((c) => c.table === "mail_messages" && c.column === "conversation_id").map((c) => c.size);
    expect(sizes).toEqual([20, 20, 5]);
  });
});

describe("runDraftsAndAlerts: Andrew already replied", () => {
  it("a reply in Sent before drafting: no draft, no alert, replied_at set", async () => {
    const s = setup({ mail_messages: [mail(), sent({ received_at: "2026-12-14T13:30:00.000Z" })] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.graph.createAlert).not.toHaveBeenCalled();
    expect(s.msg()).toMatchObject({ draft_state: "none", replied_at: "2026-12-14T13:30:00.000Z" });
  });

  it("a sent message from before the email, or in another conversation, is not a reply", async () => {
    const s = setup({
      mail_messages: [
        mail(),
        sent({ id: "s1", received_at: "2026-12-14T12:00:00.000Z" }),
        sent({ id: "s2", conversation_id: "conv-other", received_at: "2026-12-14T13:30:00.000Z" }),
      ],
    });
    const out = await s.run();
    expect(out.drafts).toBe(1);
    expect(s.msg().replied_at).toBeNull();
  });

  it("a reply after the alert: deletes the event, clears the row, leaves the draft", async () => {
    const s = setup({ mail_messages: [mail()] });
    await s.run();
    s.db.rows("mail_messages").push(sent({ received_at: "2026-12-14T14:03:00.000Z" }));
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 1, errors: 0 });
    expect(s.graph.deleteAlert).toHaveBeenCalledWith("tok", "event-2");
    expect(s.alerts()[0]).toMatchObject({ status: "cleared" });
    expect(s.msg()).toMatchObject({ replied_at: "2026-12-14T14:03:00.000Z", draft_state: "created", draft_graph_id: "draft-1" });
  });

  it("a pending alert is cleared without a Graph call", async () => {
    const s = setup({
      mail_messages: [mail({ draft_state: "created", draft_graph_id: "d", draft_attempts: 1 }), sent({ received_at: "2026-12-14T13:30:00.000Z" })],
      assistant_alerts: [{ id: "a1", user_id: USER, kind: "reply", source_id: "m1", event_id: null, status: "pending", attempts: 1, alert_at: NOW, updated_at: "2026-12-14T13:00:00.000Z" }],
    });
    const out = await s.run();
    expect(out.cleared).toBe(1);
    expect(s.graph.deleteAlert).not.toHaveBeenCalled();
    expect(s.alerts()[0]!.status).toBe("cleared");
  });

  it("a failed event delete keeps the alert sent and replied_at empty, so the next run tries again", async () => {
    const s = setup({ mail_messages: [mail()] });
    await s.run();
    s.db.rows("mail_messages").push(sent({ received_at: "2026-12-14T14:03:00.000Z" }));
    s.graph.deleteAlert.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 503 }));
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out.errors).toBe(1);
    expect(s.alerts()[0]!.status).toBe("sent");
    expect(s.msg().replied_at).toBeNull();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);

    s.advance(5 * MIN);
    const again = await s.run();
    expect(again.cleared).toBe(1);
    expect(s.alerts()[0]!.status).toBe("cleared");
    expect(s.msg().replied_at).toBe("2026-12-14T14:03:00.000Z");
  });
});

describe("runDraftsAndAlerts: mail that never gets a draft or alert", () => {
  it.each([
    ["backfill: received before the inbox sync began", mail({ received_at: "2026-11-30T12:00:00.000Z" })],
    ["not acted on yet", mail({ applied_at: null })],
    ["personal sender", mail({ understanding: u({ senderRole: "personal" }) })],
    ["receipt or bill", mail({ understanding: u({ senderRole: "receipt_or_bill" }) })],
    ["e-signature notice", mail({ understanding: u({ senderRole: "e_signature_service" }) })],
    ["no reply owed", mail({ understanding: u({ replyOwed: false }) })],
    ["empty draft", mail({ understanding: u({ draftReply: "   " }) })],
    ["no understanding", mail({ understanding: null })],
    ["sent folder", mail({ folder: "sent" })],
  ])("%s", async (_label, row) => {
    const s = setup({ mail_messages: [row] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.graph.createAlert).not.toHaveBeenCalled();
  });

  it("an old row (over 14 days) gets nothing, even after a long-running sync", async () => {
    const s = setup({
      mail_sync_state: [{ user_id: USER, folder: "inbox", started_at: "2026-10-01T00:00:00.000Z" }],
      mail_messages: [mail({ received_at: "2026-11-25T14:00:00.000Z" })],
    });
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 0 });
  });

  it("a user without an Outlook connection is skipped silently", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.noToken();
    expect(await s.run()).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
  });
});

describe("runDraftsAndAlerts: alert creation", () => {
  it("createAlert 500: row pending with attempts 1, retried next run, failed after 3", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createAlert.mockRejectedValue(Object.assign(new Error("Outlook alert create failed: 500"), { status: 500 }));

    const first = await s.run();
    expect(first).toEqual({ drafts: 1, alerts: 0, cleared: 0, errors: 1 });
    expect(s.alerts()).toHaveLength(1);
    expect(s.alerts()[0]).toMatchObject({ kind: "reply", status: "pending", attempts: 1, event_id: null });

    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(2);
    expect(s.alerts()[0]).toMatchObject({ status: "pending", attempts: 2 });

    s.advance(5 * MIN);
    await s.run();
    expect(s.alerts()[0]).toMatchObject({ status: "failed", attempts: 3 });

    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(3);
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
  });

  it("a 429 from createAlert is not a counted attempt: the row stays pending and never fails", async () => {
    const s = setup({ mail_messages: [mail()] });
    const throttled = Object.assign(new Error("Outlook alert create failed: 429"), { status: 429 });
    s.graph.createAlert.mockRejectedValueOnce(throttled).mockRejectedValueOnce(throttled)
      .mockRejectedValueOnce(throttled).mockRejectedValueOnce(throttled);
    for (let i = 0; i < 4; i++) {
      const out = await s.run();
      expect(out.alerts).toBe(0);
      expect(out.errors).toBe(1);
      expect(s.alerts()).toHaveLength(1);
      expect(s.alerts()[0]).toMatchObject({ status: "pending", attempts: 0 });
      s.advance(5 * MIN);
    }
    const out = await s.run();
    expect(out.alerts).toBe(1);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(5);
    expect(s.alerts()[0]).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("a 429 after counted failures leaves the count where it was", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createAlert
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 }))
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 }))
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 429 }));
    await s.run();
    s.advance(5 * MIN);
    await s.run();
    expect(s.alerts()[0]).toMatchObject({ status: "pending", attempts: 2 });
    s.advance(5 * MIN);
    await s.run();
    expect(s.alerts()[0]).toMatchObject({ status: "pending", attempts: 2 });
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out.alerts).toBe(1);
    expect(s.alerts()[0]).toMatchObject({ status: "sent", attempts: 3 });
  });

  it("a retry after a 500 succeeds and stores the event", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createAlert.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 }));
    await s.run();
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out.alerts).toBe(1);
    expect(s.alerts()[0]).toMatchObject({ status: "sent", attempts: 2 });
    expect(s.alerts()[0]!.event_id).toMatch(/^event-/);
  });

  it("quiet hours: 20:59 Atlantic would pop at 21:04, so it waits for 07:30 the next morning", async () => {
    // 14 Dec 20:59 AST = 15 Dec 00:59 UTC; 07:30 AST 15 Dec = 11:30 UTC.
    const s = setup({ mail_messages: [mail({ received_at: "2026-12-15T00:30:00.000Z" })] }, "2026-12-15T00:59:00.000Z");
    await s.run();
    const want = alertAt(new Date("2026-12-15T00:59:00.000Z"));
    expect(want.toISOString()).toBe("2026-12-15T11:30:00.000Z");
    expect(alertArg(s).at.toISOString()).toBe(want.toISOString());
    expect(s.alerts()[0]!.alert_at).toBe(want.toISOString());
  });

  it("quiet hours: 22:00 Atlantic waits for 07:30 the next morning", async () => {
    // 14 Dec 22:00 AST = 15 Dec 02:00 UTC; 07:30 AST 15 Dec = 11:30 UTC.
    const s = setup({ mail_messages: [mail({ received_at: "2026-12-15T01:30:00.000Z" })] }, "2026-12-15T02:00:00.000Z");
    await s.run();
    const want = alertAt(new Date("2026-12-15T02:00:00.000Z"));
    expect(want.toISOString()).toBe("2026-12-15T11:30:00.000Z");
    expect(alertArg(s).at.toISOString()).toBe(want.toISOString());
    expect(s.alerts()[0]!.alert_at).toBe(want.toISOString());
  });

  it("stops at 30 alerts sent today; the draft is still made and the alert waits", async () => {
    const today = Array.from({ length: 30 }, (_, i) => ({
      id: `old-${i}`, user_id: USER, kind: "flag", source_id: `f-${i}`, event_id: `e-${i}`, status: "sent", attempts: 1,
      alert_at: "2026-12-14T12:00:00.000Z", created_at: "2026-12-14T12:00:00.000Z", updated_at: "2026-12-14T12:00:00.000Z",
    }));
    const s = setup({ mail_messages: [mail()], assistant_alerts: today });
    const out = await s.run();
    expect(out.drafts).toBe(1);
    expect(out.alerts).toBe(0);
    expect(s.graph.createAlert).not.toHaveBeenCalled();
    expect(s.alerts()).toHaveLength(30);

    // Tomorrow the alert goes.
    s.setNow("2026-12-15T13:00:00.000Z");
    const next = await s.run();
    expect(next.alerts).toBe(1);
  });

  it("the cap counts alerts created today (sent or cleared, Atlantic day), not ones only touched today", async () => {
    const alert = (id: string, status: string, created: string, updated = created) => ({
      id, user_id: USER, kind: "flag", source_id: `f-${id}`, event_id: `e-${id}`, status, attempts: 1, alert_at: NOW, created_at: created, updated_at: updated,
    });
    const seen = [
      // 00:30 Atlantic today.
      ...Array.from({ length: 28 }, (_, i) => alert(`t-${i}`, "sent", "2026-12-14T04:30:00.000Z")),
      // Cleared after Andrew replied: still created today, still counts.
      alert("c-1", "cleared", "2026-12-14T05:00:00.000Z", "2026-12-14T13:00:00.000Z"),
      // Created 23:30 Atlantic yesterday, cleared today: does not count.
      alert("y-1", "cleared", "2026-12-14T03:30:00.000Z", "2026-12-14T12:00:00.000Z"),
      // Pending and failed rows were never sent: do not count.
      alert("p-1", "pending", "2026-12-14T05:00:00.000Z"),
      alert("x-1", "failed", "2026-12-14T05:00:00.000Z"),
    ];
    const s = setup({
      mail_messages: [mail(), mail({ id: "m2", graph_id: "g2", conversation_id: "conv-2", received_at: "2026-12-14T13:10:00.000Z" })],
      assistant_alerts: seen,
    });
    const out = await s.run();
    expect(out.drafts).toBe(2);
    expect(out.alerts).toBe(1);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
  });

  it("30 cleared alerts created today still stop new ones", async () => {
    const today = Array.from({ length: 30 }, (_, i) => ({
      id: `c-${i}`, user_id: USER, kind: "reply", source_id: `x-${i}`, event_id: null, status: "cleared", attempts: 1,
      alert_at: NOW, created_at: "2026-12-14T12:00:00.000Z", updated_at: "2026-12-14T13:00:00.000Z",
    }));
    const s = setup({ mail_messages: [mail()], assistant_alerts: today });
    const out = await s.run();
    expect(out.alerts).toBe(0);
    expect(s.graph.createAlert).not.toHaveBeenCalled();
  });

  it("every attempt sends the alert row id as transactionId, so a retry after a timeout can't make a second event", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createAlert.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    await s.run();
    const rowId = s.alerts()[0]!.id;
    expect(alertArg(s, 0).transactionId).toBe(rowId);
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out.alerts).toBe(1);
    expect(alertArg(s, 1).transactionId).toBe(rowId);
    expect(s.alerts()[0]).toMatchObject({ status: "sent", attempts: 2 });
    expect(s.alerts()[0]!.event_id).toMatch(/^event-/);
  });

  it("a 409 on a retry means the event already exists: row sent with no event id, no third call", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createAlert
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 500 }))
      .mockRejectedValueOnce(Object.assign(new Error("x"), { status: 409 }));
    await s.run();
    s.advance(5 * MIN);
    const out = await s.run();
    expect(out.errors).toBe(0);
    expect(s.alerts()[0]).toMatchObject({ status: "sent", event_id: null, attempts: 2 });
    s.advance(5 * MIN);
    await s.run();
    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(2);
  });
});

describe("runDraftsAndAlerts: unanswered", () => {
  // Thu 10 Dec 2026 11:00 AST; two business days later is Mon 14 Dec 11:00 AST.
  const THU = "2026-12-10T15:00:00.000Z";
  const MON_NOON = "2026-12-14T16:00:00.000Z";
  const drafted = (over: Row = {}) =>
    mail({ received_at: THU, applied_at: THU, draft_state: "created", draft_graph_id: "d1", draft_web_link: "https://outlook.example.test/d1", draft_attempts: 1, ...over });
  const replyAlert = { id: "a1", user_id: USER, kind: "reply", source_id: "m1", event_id: "e1", status: "sent", attempts: 1, alert_at: THU, updated_at: THU };

  it("raises one unanswered alert after two business days, with the draft link", async () => {
    const s = setup({ mail_messages: [drafted()], assistant_alerts: [replyAlert] }, MON_NOON);
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 1, cleared: 0, errors: 0 });
    const a = alertArg(s);
    expect(a.title).toBe("Still waiting on a reply: Pat Example");
    expect(a.what).toBe("Pat Example wrote on Thu 10 Dec: Offer on 12 Elm");
    expect(a.draftWebLink).toBe("https://outlook.example.test/d1");
    expect(a.draftText).toBe("Thanks Pat, I will call you this afternoon.");
    expect(a.arUrl).toBe("https://agentrunway.ca/assistant");
    expect(s.alerts().find((r) => r.kind === "unanswered")).toMatchObject({ source_id: "m1", status: "sent" });

    s.advance(60 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
  });

  it("not before two business days", async () => {
    const s = setup({ mail_messages: [drafted()], assistant_alerts: [replyAlert] }, "2026-12-14T14:00:00.000Z");
    const out = await s.run();
    expect(out.alerts).toBe(0);
  });

  it("a draft that failed still gets its unanswered alert, without a draft link", async () => {
    const s = setup({ mail_messages: [drafted({ draft_state: "failed", draft_graph_id: null, draft_web_link: null, draft_attempts: 3 })], assistant_alerts: [replyAlert] }, MON_NOON);
    const out = await s.run();
    expect(out.alerts).toBe(1);
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    const a = alertArg(s);
    expect(a.title).toBe("Still waiting on a reply: Pat Example");
    expect(a.draftWebLink).toBeUndefined();
  });

  it("never drafted yet: makes the draft, then one unanswered alert (no separate reply alert)", async () => {
    const s = setup({ mail_messages: [mail({ received_at: THU, applied_at: THU })] }, MON_NOON);
    const out = await s.run();
    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(alertArg(s).title).toBe("Still waiting on a reply: Pat Example");
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/draft-1");
    expect(s.alerts().map((r) => r.kind)).toEqual(["unanswered"]);
  });

  it("waits for an unsettled draft: a draft call with no answer means no unanswered alert this run", async () => {
    const s = setup({ mail_messages: [mail({ received_at: THU, applied_at: THU })] }, MON_NOON);
    s.graph.createReplyDraft.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    const out = await s.run();
    expect(out.alerts).toBe(0);
    expect(s.graph.createAlert).not.toHaveBeenCalled();
    expect(s.msg().draft_state).toBe("requesting");

    s.graph.findDraftInConversation.mockResolvedValueOnce({ id: "draft-x", webLink: "https://outlook.example.test/draft-x" });
    s.advance(5 * MIN);
    const next = await s.run();
    expect(next.alerts).toBe(1);
    expect(alertArg(s).title).toBe("Still waiting on a reply: Pat Example");
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/draft-x");
  });

  it("waits for an unsettled draft: a refused draft (back to none) means no unanswered alert this run", async () => {
    const s = setup({ mail_messages: [mail({ received_at: THU, applied_at: THU })] }, MON_NOON);
    s.graph.createReplyDraft.mockRejectedValueOnce(Object.assign(new Error("x"), { status: 401 }));
    const out = await s.run();
    expect(out.alerts).toBe(0);
    expect(s.msg().draft_state).toBe("none");
    s.advance(5 * MIN);
    const next = await s.run();
    expect(next.alerts).toBe(1);
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/draft-1");
  });

  it("a replied email gets no unanswered alert", async () => {
    const s = setup({ mail_messages: [drafted(), sent({ received_at: "2026-12-11T15:00:00.000Z" })], assistant_alerts: [replyAlert] }, MON_NOON);
    const out = await s.run();
    expect(out.alerts).toBe(0);
    expect(out.cleared).toBe(1);
    expect(s.graph.deleteAlert).toHaveBeenCalledWith("tok", "e1");
  });
});

describe("runDraftsAndAlerts: flags and receipt questions", () => {
  const flag = (over: Row = {}) => ({
    id: "f1", user_id: USER, kind: "discrepancy", mail_message_id: "mf", status: "open", title: "Closing date differs from the deal", created_at: "2026-12-12T15:00:00.000Z", ...over,
  });
  /** The new inbox mail the flags came from (no reply owed, so no draft). */
  const flagMail = (over: Row = {}) =>
    mail({ id: "mf", graph_id: "gf", conversation_id: "conv-f", understanding: u({ replyOwed: false }), ...over });
  const receipt = (over: Row = {}) => ({
    id: "r1", user_id: USER, mail_message_id: "mx", vendor: "Staples", total: 45.2, decision: "ask", created_at: "2026-12-12T16:00:00.000Z", ...over,
  });

  it("ALERTS_START is 11 Dec 2026", () => {
    expect(ALERTS_START.toISOString()).toBe("2026-12-11T00:00:00.000Z");
  });

  it("alerts each new open flag once, titled with the flag title", async () => {
    const s = setup({ mail_messages: [flagMail()], assistant_flags: [flag(), flag({ id: "f2", kind: "condition_email", title: "A condition email came in" })] });
    const out = await s.run();
    expect(out.alerts).toBe(2);
    const a = alertArg(s);
    expect(a.title).toBe("Closing date differs from the deal");
    expect(a.what).toBe("Agent Runway noticed this in an email. Open the Assistant page to look.");
    expect(a.arUrl).toBe("https://agentrunway.ca/assistant");
    expect(s.alerts().map((r) => [r.kind, r.source_id])).toEqual([["flag", "f1"], ["flag", "f2"]]);
    s.advance(5 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(2);
  });

  it("a flag created before ALERTS_START never alerts; dismissed flags and other kinds neither", async () => {
    const s = setup({
      mail_messages: [flagMail()],
      assistant_flags: [
        flag({ created_at: "2026-12-10T23:59:00.000Z" }),
        flag({ id: "f2", status: "dismissed" }),
        flag({ id: "f3", kind: "signing_link" }),
      ],
    });
    const out = await s.run();
    expect(out.alerts).toBe(0);
    expect(s.graph.createAlert).not.toHaveBeenCalled();
  });

  it("asks about a receipt once; decided or older receipts never alert", async () => {
    const s = setup({
      mail_receipts: [receipt(), receipt({ id: "r2", decision: "business" }), receipt({ id: "r3", created_at: "2026-12-09T12:00:00.000Z" })],
    });
    const out = await s.run();
    expect(out.alerts).toBe(1);
    const a = alertArg(s);
    expect(a.title).toBe("Business or personal? Staples $45.20");
    expect(a.what).toBe("Agent Runway needs to know if this receipt is for the business.");
    expect(s.alerts()[0]).toMatchObject({ kind: "receipt_question", source_id: "r1", status: "sent" });
  });

  it("at most 20 flag and receipt alerts per run", async () => {
    const flags = Array.from({ length: 25 }, (_, i) => flag({ id: `f${i}`, created_at: new Date(Date.parse("2026-12-12T00:00:00.000Z") + i * MIN).toISOString() }));
    const s = setup({ mail_messages: [flagMail()], assistant_flags: flags });
    const out = await s.run();
    expect(out.alerts).toBe(20);
  });

  it("only flags from mail received since the inbox sync began alert; backfill flags and flags with no email never do", async () => {
    const s = setup({
      mail_messages: [
        flagMail(),
        // Old mail read by the backfill after ALERTS_START: received before the sync began.
        flagMail({ id: "m-old", graph_id: "g-old", conversation_id: "conv-old", received_at: "2026-11-20T15:00:00.000Z" }),
      ],
      assistant_flags: [
        flag({ id: "f-old", mail_message_id: "m-old", title: "From old mail" }),
        flag({ id: "f-none", mail_message_id: null, title: "From no email" }),
        flag({ id: "f-gone", mail_message_id: "m-missing", title: "From a missing email" }),
        flag({ id: "f-new", title: "From new mail" }),
      ],
    });
    const out = await s.run();
    expect(out.alerts).toBe(1);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
    expect(alertArg(s).title).toBe("From new mail");
    expect(s.alerts().map((r) => r.source_id)).toEqual(["f-new"]);
  });

  it("another user's mail never qualifies a flag", async () => {
    const s = setup({
      mail_messages: [flagMail({ user_id: "user-2" })],
      assistant_flags: [flag()],
    });
    const out = await s.run();
    expect(out.alerts).toBe(0);
  });
});

describe("runDraftsAndAlerts: Graph throttling stops the user's run", () => {
  const too = () => Object.assign(new Error("throttled"), { status: 429 });
  const two = () => [
    mail(),
    mail({ id: "m2", graph_id: "g2", conversation_id: "conv-2", received_at: "2026-12-14T13:10:00.000Z" }),
  ];
  const flagRows = [
    { id: "f1", user_id: USER, kind: "discrepancy", mail_message_id: "m1", status: "open", title: "Check one", created_at: "2026-12-12T15:00:00.000Z" },
    { id: "f2", user_id: USER, kind: "discrepancy", mail_message_id: "m1", status: "open", title: "Check two", created_at: "2026-12-12T16:00:00.000Z" },
  ];

  it("a 429 from createReplyDraft: no more Graph calls for that user this run; the next run carries on", async () => {
    const s = setup({ mail_messages: two(), assistant_flags: flagRows });
    s.graph.createReplyDraft.mockRejectedValueOnce(too());
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 1 });
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.graph.createAlert).not.toHaveBeenCalled();
    expect(s.graph.findDraftInConversation).not.toHaveBeenCalled();

    s.advance(5 * MIN);
    const next = await s.run();
    expect(next.drafts).toBe(2);
    expect(next.alerts).toBe(4);
  });

  it("a 429 from findDraftInConversation stops the user's run before any draft is created", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "requesting", draft_attempts: 1 }), two()[1]!] });
    s.graph.findDraftInConversation.mockRejectedValueOnce(too());
    await s.run();
    expect(s.graph.findDraftInConversation).toHaveBeenCalledTimes(1);
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.graph.createAlert).not.toHaveBeenCalled();
    expect(s.msg()).toMatchObject({ draft_state: "requesting", draft_attempts: 1 });
  });

  it("a 429 from createAlert stops the user's run", async () => {
    const s = setup({ mail_messages: [flagMailRow()], assistant_flags: flagRows });
    s.graph.createAlert.mockRejectedValueOnce(too());
    const out = await s.run();
    expect(out.alerts).toBe(0);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
    s.advance(5 * MIN);
    const next = await s.run();
    expect(next.alerts).toBe(2);
  });

  it("a 429 from deleteAlert while clearing stops the user's run", async () => {
    const alertRow = (id: string, src: string, ev: string) => ({
      id, user_id: USER, kind: "reply", source_id: src, event_id: ev, status: "sent", attempts: 1, alert_at: NOW, created_at: NOW, updated_at: NOW,
    });
    const s = setup({
      mail_messages: [
        mail({ draft_state: "created", draft_graph_id: "d1", draft_attempts: 1 }),
        mail({ id: "m2", graph_id: "g2", conversation_id: "conv-2", draft_state: "created", draft_graph_id: "d2", draft_attempts: 1 }),
        mail({ id: "m3", graph_id: "g3", conversation_id: "conv-3" }),
        sent({ id: "s1", received_at: "2026-12-14T13:30:00.000Z" }),
        sent({ id: "s2", conversation_id: "conv-2", received_at: "2026-12-14T13:30:00.000Z" }),
      ],
      assistant_alerts: [alertRow("a1", "m1", "e1"), alertRow("a2", "m2", "e2")],
    });
    s.graph.deleteAlert.mockRejectedValueOnce(too());
    const out = await s.run();
    expect(s.graph.deleteAlert).toHaveBeenCalledTimes(1);
    expect(out.cleared).toBe(0);
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.graph.createAlert).not.toHaveBeenCalled();

    s.advance(5 * MIN);
    const next = await s.run();
    expect(next.cleared).toBe(2);
    expect(next.drafts).toBe(1);
  });

  it("throttling one user does not stop the next user", async () => {
    const s = setup({
      mail_sync_state: [
        { user_id: USER, folder: "inbox", started_at: STARTED },
        { user_id: "user-2", folder: "inbox", started_at: STARTED },
      ],
      mail_messages: [mail(), mail({ id: "u2m", user_id: "user-2", graph_id: "u2g", conversation_id: "u2c" })],
    });
    s.graph.createReplyDraft.mockRejectedValueOnce(too());
    const out = await s.run();
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(2);
    expect(s.graph.createReplyDraft.mock.calls[1]![1]).toBe("u2g");
    expect(out.drafts).toBe(1);
  });
});

describe("runDraftsAndAlerts: draft time budget", () => {
  it("starts no new draft with under 50 seconds left, but still raises alerts for settled drafts", async () => {
    const s = setup({
      mail_messages: [
        mail(),
        mail({ id: "m2", graph_id: "g2", conversation_id: "conv-2", draft_state: "created", draft_graph_id: "d2", draft_web_link: "https://outlook.example.test/d2", draft_attempts: 1 }),
      ],
    });
    const out = await s.run(Date.parse(NOW) + 49_999);
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.msg()).toMatchObject({ draft_state: "none", draft_attempts: 0 });
    expect(out.alerts).toBe(1);
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/d2");
  });

  it("a stale claim is not looked up in Drafts with under 50 seconds left", async () => {
    const s = setup({ mail_messages: [mail({ draft_state: "requesting", draft_attempts: 1 })] });
    await s.run(Date.parse(NOW) + 10_000);
    expect(s.graph.findDraftInConversation).not.toHaveBeenCalled();
    expect(s.msg()).toMatchObject({ draft_state: "requesting", draft_attempts: 1 });
  });

  it("drafts with exactly 50 seconds left", async () => {
    const s = setup({ mail_messages: [mail()] });
    const out = await s.run(Date.parse(NOW) + 50_000);
    expect(out.drafts).toBe(1);
  });

  it("an overdue email needing a draft waits (no draft, no unanswered alert) with under 50 seconds left", async () => {
    const THU = "2026-12-10T15:00:00.000Z";
    const MON_NOON = "2026-12-14T16:00:00.000Z";
    const s = setup({ mail_messages: [mail({ received_at: THU, applied_at: THU })] }, MON_NOON);
    const out = await s.run(Date.parse(MON_NOON) + 30_000);
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(out.alerts).toBe(0);
  });
});

describe("runDraftsAndAlerts: leads", () => {
  const LEAD = {
    name: "Sam Sample",
    email: "Sam.Sample@example.test",
    phone: "(506) 555-0142",
    property: "10 Example Court",
    message: null,
    side: "buyer" as const,
    source: "REALTOR.ca",
  };
  const leadU = (lead: Partial<typeof LEAD> = {}) =>
    u({ senderRole: "new_lead", lead: { ...LEAD, ...lead }, draftReply: "Hi Sam, thanks for reaching out about 10 Example Court." });
  const fub = (over: Row = {}) =>
    mail({ from_address: "leads@followupboss.com", from_name: "Follow Up Boss", subject: "Lead assigned - Sam Sample", understanding: leadU(), ...over });
  const forward = (over: Row = {}) =>
    mail({
      id: "m2", graph_id: "g2", conversation_id: "conv-2", from_address: "erin@team.example.test", from_name: "Erin Leader",
      subject: "Fwd: Showing request for 10 Example Court", received_at: "2026-12-14T13:01:00.000Z", applied_at: "2026-12-14T13:06:00.000Z",
      understanding: leadU({ email: "sam.sample@EXAMPLE.test" }), ...over,
    });
  const ERIN = { id: "wc-erin", user_id: USER, email: "Erin@Team.Example.test", role: "other", confirmed_at: "2026-12-01T00:00:00.000Z" };

  it("drafts a lead's reply to the lead, with the home as the subject, and titles the alert by the lead", async () => {
    const s = setup({ mail_messages: [fub()] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft.mock.calls[0]).toEqual([
      "tok", "g1", "Hi Sam, thanks for reaching out about 10 Example Court.", { to: "Sam.Sample@example.test", subject: "10 Example Court" },
    ]);
    expect(s.msg()).toMatchObject({ draft_state: "created" });
    expect(alertArg(s).title).toBe("New lead: Sam Sample");
    expect(alertArg(s).what).toBe("Email from Follow Up Boss: Lead assigned - Sam Sample");
  });

  it("with no home named the subject is a thank-you", async () => {
    const s = setup({ mail_messages: [fub({ understanding: leadU({ property: null as never }) })] });
    await s.run();
    expect(s.graph.createReplyDraft.mock.calls[0]![3]).toEqual({ to: "Sam.Sample@example.test", subject: "Thanks for reaching out" });
  });

  it("a second email for the same lead (a trusted forward) is skipped: one draft, one alert", async () => {
    const s = setup({ mail_messages: [fub(), forward()], work_contacts: [ERIN] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.msg("m1")).toMatchObject({ draft_state: "created" });
    expect(s.msg("m2")).toMatchObject({ draft_state: "skipped", draft_attempts: 0 });
    expect(s.alerts().map((a) => a.source_id)).toEqual(["m1"]);

    // Nothing more for it later, the unanswered alert included.
    s.setNow("2026-12-17T16:00:00.000Z");
    await s.run();
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(1);
    expect(s.alerts().filter((a) => a.source_id === "m2")).toEqual([]);
  });

  it("the same lead already drafted from later mail also skips (whichever is drafted first wins)", async () => {
    const s = setup({ mail_messages: [fub({ received_at: "2026-12-14T13:02:00.000Z" }), forward({ draft_state: "created", draft_graph_id: "d-old", draft_attempts: 1 })], work_contacts: [ERIN] });
    await s.run();
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.msg("m1")).toMatchObject({ draft_state: "skipped" });
  });

  it("a different lead, or the same lead more than 7 days apart, is drafted", async () => {
    const other = forward({ understanding: leadU({ name: "Jo Other", email: "jo@example.test" }) });
    const s = setup({ mail_messages: [fub(), other], work_contacts: [ERIN] });
    await s.run();
    expect(s.graph.createReplyDraft).toHaveBeenCalledTimes(2);

    const old = fub({ id: "m0", graph_id: "g0", received_at: "2026-12-06T12:00:00.000Z", draft_state: "created", draft_attempts: 1 });
    const t = setup({ mail_messages: [old, forward()], work_contacts: [ERIN] });
    await t.run();
    expect(t.msg("m2")).toMatchObject({ draft_state: "created" });
  });

  it("the unanswered alert for a lead is titled by the lead", async () => {
    const THU = "2026-12-10T15:00:00.000Z";
    const s = setup({ mail_messages: [fub({ received_at: THU, applied_at: THU })] }, "2026-12-14T16:00:00.000Z");
    await s.run();
    expect(alertArg(s).title).toBe("New lead: Sam Sample");
    // Names the lead, never the service as the writer.
    expect(alertArg(s).what).toBe("Sam Sample reached out on Thu 10 Dec: 10 Example Court");
    expect(s.alerts().map((r) => r.kind)).toEqual(["unanswered"]);
  });

  it("a lead who wrote in themselves (their address is the sender's) is drafted as usual", async () => {
    const own = mail({ from_address: "sam.sample@example.test", from_name: "Sam Sample", understanding: leadU() });
    const s = setup({ mail_messages: [own] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft.mock.calls[0]).toEqual(["tok", "g1", "Hi Sam, thanks for reaching out about 10 Example Court."]);
    expect(alertArg(s).title).toBe("Reply drafted for Sam Sample");
    expect(alertArg(s).draftWebLink).toBe("https://outlook.example.test/draft-1");
  });

  it("a lead no draft can reach gets no draft, but a New lead alert with no draft link", async () => {
    const cases: Array<[Row, Row[]]> = [
      [forward({ id: "m1", graph_id: "g1" }), []], // forwarded by someone not trusted
      [forward({ id: "m1", graph_id: "g1", subject: "Showing request for 10 Example Court" }), [ERIN]], // a trusted forwarder's own email
      [fub({ understanding: leadU({ email: null as never }) }), []], // a lead source, but no email for the lead
    ];
    for (const [row, contacts] of cases) {
      const s = setup({ mail_messages: [row], work_contacts: contacts });
      const out = await s.run();
      expect(out).toEqual({ drafts: 0, alerts: 1, cleared: 0, errors: 0 });
      expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
      expect(s.graph.findDraftInConversation).not.toHaveBeenCalled();
      expect(s.msg()).toMatchObject({ draft_state: "skipped", draft_attempts: 0 });
      const a = alertArg(s);
      expect(a.title).toBe("New lead: Sam Sample");
      expect(a.draftWebLink).toBeUndefined();
      expect(s.alerts()).toEqual([expect.objectContaining({ kind: "reply", source_id: "m1", status: "sent" })]);

      // Next run: nothing more.
      s.advance(5 * MIN);
      await s.run();
      expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
      expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    }
  });

  it("an overdue lead no draft can reach gets one unanswered alert, titled by the lead, with no draft link", async () => {
    const THU = "2026-12-10T15:00:00.000Z";
    const s = setup({ mail_messages: [forward({ id: "m1", graph_id: "g1", received_at: THU, applied_at: THU })] }, "2026-12-14T16:00:00.000Z");
    await s.run();
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.msg()).toMatchObject({ draft_state: "skipped" });
    expect(alertArg(s).title).toBe("New lead: Sam Sample");
    expect(alertArg(s).draftWebLink).toBeUndefined();
    expect(s.alerts().map((r) => r.kind)).toEqual(["unanswered"]);
  });

  it("a direct inquiry the model still filled as a lead keeps its normal reply draft (through validateUnderstanding)", async () => {
    const body = "Hi Andrew,\nCan I see 12 Main St Saturday?\nJane";
    const raw: MailUnderstandingRaw = {
      ...u({ senderRole: "new_lead", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null }, draftReply: "Hi Jane, Saturday works. Andrew" }),
      deal: { ref: null, evidence: "" },
      lead: { name: "Jane", email: "jane@gmail.com", phone: null, property: "12 Main St", message: "Can I see 12 Main St Saturday?", side: "buyer", source: null },
    };
    const none = { clients: [], workContacts: [], deals: [] };
    // Without the sender's address the email isn't in the body and would be dropped.
    expect(validateUnderstanding(raw, body, none, []).lead!.email).toBeNull();
    const understood = validateUnderstanding(raw, body, none, [], "jane@gmail.com");
    expect(understood.lead).toMatchObject({ name: "Jane", email: "jane@gmail.com" });

    const s = setup({ mail_messages: [mail({ from_address: "jane@gmail.com", from_name: "Jane", subject: "12 Main St", understanding: understood })] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft.mock.calls[0]).toEqual(["tok", "g1", "Hi Jane, Saturday works. Andrew"]);
    expect(s.msg()).toMatchObject({ draft_state: "created" });
    expect(alertArg(s).title).toBe("Reply drafted for Jane");
  });

  it("a stale claim on a lead draft looks in Drafts for one addressed to the lead alone", async () => {
    const s = setup({ mail_messages: [fub({ draft_state: "requesting", draft_attempts: 1 })] });
    await s.run();
    expect(s.graph.findDraftInConversation.mock.calls[0]).toEqual(["tok", "conv-1", { to: "Sam.Sample@example.test" }]);
    expect(s.graph.createReplyDraft.mock.calls[0]![3]).toEqual({ to: "Sam.Sample@example.test", subject: "10 Example Court" });
  });

  it("when who is trusted can't be read, lead emails are left untouched this run; others go on", async () => {
    const s = setup({ mail_messages: [fub(), forward(), mail({ id: "m9", graph_id: "g9", received_at: "2026-12-14T13:02:00.000Z" })], work_contacts: [ERIN] });
    s.db.failOn("work_contacts", "select");
    const out = await s.run();
    expect(out.errors).toBe(1);
    expect(s.msg("m1")).toMatchObject({ draft_state: "none", draft_attempts: 0 });
    expect(s.msg("m2")).toMatchObject({ draft_state: "none", draft_attempts: 0 });
    expect(s.msg("m9")).toMatchObject({ draft_state: "created" });
    expect(s.alerts().map((a) => a.source_id)).toEqual(["m9"]);
    const logged = (console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logged).toContain("XX000");
    expect(logged).not.toContain("Sam");
  });

  it("the duplicate check matches the lead's email exactly: LIKE wildcards in it match only themselves", async () => {
    const first = fub({ understanding: leadU({ email: "samXsample@example.test" }), draft_state: "created", draft_attempts: 1 });
    const second = fub({ id: "m2", graph_id: "g2", received_at: "2026-12-14T13:01:00.000Z", understanding: leadU({ email: "sam_sample@example.test" }) });
    const s = setup({ mail_messages: [first, second] });
    await s.run();
    expect(s.msg("m2")).toMatchObject({ draft_state: "created" });
  });

  it("mail with no lead never reads work contacts", async () => {
    const s = setup({ mail_messages: [mail()], work_contacts: [ERIN] });
    const spy = vi.spyOn(s.db.admin as unknown as { from: (t: string) => unknown }, "from");
    await s.run();
    expect(spy.mock.calls.map((c) => c[0])).not.toContain("work_contacts");
  });
});

describe("runDraftsAndAlerts: notice-only senders (Touchbase)", () => {
  const tb = (over: Row = {}) =>
    mail({
      id: "t1", graph_id: "gt1", conversation_id: "conv-t1", from_address: "touchbase@telmatik.com", from_name: "Touchbase",
      subject: "Showing confirmation - Jo Agent,  Sample Realty...", status: "understood",
      // As stored before this change: understood as a co-op agent owing a reply.
      understanding: u({ senderRole: "co_op_agent", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null }, draftReply: "Hi Jo, thanks for booking." }),
      ...over,
    });

  it("no draft and no reply alert, but one notice alert with no draft link", async () => {
    const s = setup({ mail_messages: [tb()] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 0, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
    expect(s.msg("t1")).toMatchObject({ draft_state: "none" });
    const a = alertArg(s);
    expect(a.title).toBe("Touchbase: Showing confirmation - Jo Agent, Sample Realty");
    expect(a.what).toBe("A Touchbase notice came in. Open Outlook to see it.");
    expect(a.draftText).toBeUndefined();
    expect(a.draftWebLink).toBeUndefined();
    expect(a.at.toISOString()).toBe(new Date(Date.parse(NOW) + 5 * MIN).toISOString());
    expect(s.alerts()).toEqual([expect.objectContaining({ kind: "notice", source_id: "t1", status: "sent" })]);

    // Once only, and never an unanswered alert later.
    s.setNow("2026-12-17T16:00:00.000Z");
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
  });

  it("a notice that owes no reply (as understood now), or isn't understood yet, still gets its alert", async () => {
    const s = setup({ mail_messages: [
      tb({ understanding: u({ senderRole: "co_op_agent", replyOwed: false, draftReply: null }) }),
      tb({ id: "t2", graph_id: "gt2", subject: "Notice on property - MLS: NB000001, 10 Example Court Saint John", understanding: null, applied_at: null, status: "pending", received_at: "2026-12-14T13:30:00.000Z" }),
    ] });
    const out = await s.run();
    expect(out.alerts).toBe(2);
    expect(s.graph.createAlert.mock.calls.map((c) => (c[1] as AlertArg).title)).toEqual([
      "Touchbase: Showing confirmation - Jo Agent, Sample Realty",
      "Touchbase: Notice on property - MLS: NB000001, 10 Example Court Saint John",
    ]);
  });

  it("no alert for a notice skipped at intake, sent mail, mail from before the inbox sync or over 14 days old", async () => {
    const s = setup({ mail_messages: [
      tb({ status: "skipped" }),
      tb({ id: "t2", graph_id: "gt2", folder: "sent" }),
      tb({ id: "t3", graph_id: "gt3", received_at: "2026-11-30T12:00:00.000Z" }),
    ] });
    expect((await s.run()).alerts).toBe(0);
    const late = setup({ mail_messages: [tb({ received_at: "2026-12-02T12:00:00.000Z" })] }, "2026-12-17T14:00:00.000Z");
    expect((await late.run()).alerts).toBe(0);
  });

  it("waits past the daily cap, and a 429 is not a counted try", async () => {
    const today = Array.from({ length: 30 }, (_, i) => ({
      id: `old-${i}`, user_id: USER, kind: "flag", source_id: `f-${i}`, event_id: `e-${i}`, status: "sent", attempts: 1,
      alert_at: "2026-12-14T12:00:00.000Z", created_at: "2026-12-14T12:00:00.000Z", updated_at: "2026-12-14T12:00:00.000Z",
    }));
    const s = setup({ mail_messages: [tb()], assistant_alerts: today });
    await s.run();
    expect(s.graph.createAlert).not.toHaveBeenCalled();

    const t = setup({ mail_messages: [tb()] });
    t.graph.createAlert.mockRejectedValueOnce(Object.assign(new Error("throttled"), { status: 429 }));
    await t.run();
    expect(t.alerts()).toEqual([expect.objectContaining({ kind: "notice", status: "pending", attempts: 0 })]);
    t.advance(5 * MIN);
    await t.run();
    expect(t.alerts()).toEqual([expect.objectContaining({ kind: "notice", status: "sent" })]);
  });

  it("other mail is drafted and alerted as before alongside a notice", async () => {
    const s = setup({ mail_messages: [mail(), tb()] });
    const out = await s.run();
    expect(out).toEqual({ drafts: 1, alerts: 2, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft.mock.calls.map((c) => c[1])).toEqual(["g1"]);
    expect(s.alerts().map((a) => a.kind).sort()).toEqual(["notice", "reply"]);
  });
});

describe("runDraftsAndAlerts: safety", () => {
  it("never sends: no network call, and only the four draft and alert calls are used", async () => {
    const s = setup({
      mail_messages: [mail()],
      assistant_flags: [{ id: "f1", user_id: USER, kind: "discrepancy", status: "open", title: "Check this", created_at: "2026-12-12T15:00:00.000Z" }],
    });
    await s.run();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Object.keys(s.graph).sort()).toEqual(["createAlert", "createReplyDraft", "deleteAlert", "findDraftInConversation"]);
    const src = readFileSync(join(__dirname, "../mail/drafts-alerts.ts"), "utf8");
    expect(src).not.toMatch(/\/(send|sendMail|reply|replyAll|forward)\b(?!-)|sendMail|fetch\(/);
  });

  it("stops at the deadline", async () => {
    const s = setup({ mail_messages: [mail()] });
    const out = await s.run(Date.parse(NOW) - 1);
    expect(out).toEqual({ drafts: 0, alerts: 0, cleared: 0, errors: 0 });
    expect(s.graph.createReplyDraft).not.toHaveBeenCalled();
  });

  it("never throws: a broken database is counted as an error", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.db.breakAll();
    const out = await s.run();
    expect(out.errors).toBeGreaterThanOrEqual(1);
  });

  it("a database error for one step is counted and the run goes on", async () => {
    const s = setup({ mail_messages: [mail()], assistant_flags: [{ id: "f1", user_id: USER, kind: "discrepancy", status: "open", title: "Check this", created_at: "2026-12-12T15:00:00.000Z" }] });
    s.db.failOn("mail_receipts", "select");
    const out = await s.run();
    expect(out.errors).toBe(1);
    expect(out.drafts).toBe(1);
  });

  it("logs only ids and status codes, never email content", async () => {
    const s = setup({ mail_messages: [mail()] });
    s.graph.createReplyDraft.mockRejectedValue(Object.assign(new Error("Outlook draft create failed: 401 Offer on 12 Elm"), { status: 401 }));
    await s.run();
    const logged = (console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logged).toContain("m1");
    expect(logged).toContain("401");
    expect(logged).not.toContain("Offer on 12 Elm");
    expect(logged).not.toContain("Pat");
  });
});

describe("runDraftsAndAlerts: push to the phone", () => {
  const TOKEN = "a".repeat(64);
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = { keyId: "KEY1234567", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const phone = (over: Row = {}): Row => ({
    id: "phone-1", user_id: USER, apns_token: TOKEN, apns_environment: "production", disabled_at: null, ...over,
  });

  /** A fake Apple: answers from the queue (200 when empty), records every call. */
  function apple(answers: Array<{ status: number; body?: string }> = []) {
    const calls: Array<{ origin: string; path: string; headers: Record<string, string>; body: unknown }> = [];
    const post = vi.fn(async (origin: string, path: string, headers: Record<string, string>, body: string) => {
      calls.push({ origin, path, headers, body: JSON.parse(body) });
      const a = answers.shift() ?? { status: 200 };
      return { status: a.status, body: a.body ?? "" };
    });
    return { post, calls };
  }

  beforeEach(() => resetApnsTokenCache());

  it("with a phone registered, the alert is a push, not a calendar event", async () => {
    const a = apple();
    const s = setup({ mail_messages: [mail()], push_tokens: [phone()] }, NOW, { key, post: a.post });
    const out = await s.run();

    expect(out).toEqual({ drafts: 1, alerts: 1, cleared: 0, errors: 0 });
    expect(s.graph.createAlert).not.toHaveBeenCalled();
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]!.origin).toBe("https://api.push.apple.com");
    expect(a.calls[0]!.path).toBe(`/3/device/${TOKEN}`);
    expect(a.calls[0]!.headers["apns-topic"]).toBe("com.agentrunway.app");
    expect(a.calls[0]!.body).toEqual({
      aps: { alert: { title: "Reply drafted for Pat Example", body: "Email from Pat Example: Offer on 12 Elm" }, sound: "default" },
      body: { url: "https://outlook.example.test/draft-1" },
    });
    expect(s.alerts()[0]).toMatchObject({ kind: "reply", channel: "push", status: "sent", attempts: 1, alert_at: NOW });
  });

  it("at night it waits for 7:30 the next morning, then sends", async () => {
    // Monday 14 Dec, 22:00 Atlantic.
    const night = "2026-12-15T02:00:00.000Z";
    const a = apple();
    const s = setup({ mail_messages: [mail({ received_at: "2026-12-15T01:30:00.000Z" })], push_tokens: [phone()] }, night, { key, post: a.post });
    await s.run();
    expect(a.calls).toHaveLength(0);
    expect(s.alerts()[0]).toMatchObject({ channel: "push", status: "pending", alert_at: "2026-12-15T11:30:00.000Z" });

    s.setNow("2026-12-15T11:31:00.000Z");
    const out = await s.run();
    expect(a.calls).toHaveLength(1);
    expect(out.alerts).toBe(1);
    expect(s.alerts()[0]).toMatchObject({ status: "sent" });
    expect(s.graph.createAlert).not.toHaveBeenCalled();
  });

  it("an email answered before its 7:30 push is cleared and never sent", async () => {
    const night = "2026-12-15T02:00:00.000Z";
    const a = apple();
    const s = setup({ mail_messages: [mail({ received_at: "2026-12-15T01:30:00.000Z" })], push_tokens: [phone()] }, night, { key, post: a.post });
    await s.run();
    s.db.rows("mail_messages").push(sent({ received_at: "2026-12-15T03:00:00.000Z" }));
    s.setNow("2026-12-15T11:31:00.000Z");
    const out = await s.run();
    expect(out.cleared).toBe(1);
    expect(a.calls).toHaveLength(0);
    expect(s.alerts()[0]).toMatchObject({ status: "cleared" });
  });

  it("a phone Apple says is gone is switched off and the alert goes on the calendar", async () => {
    const a = apple([{ status: 410, body: JSON.stringify({ reason: "Unregistered" }) }]);
    const s = setup({ mail_messages: [mail()], push_tokens: [phone()] }, NOW, { key, post: a.post });
    await s.run();
    expect(s.db.rows("push_tokens")[0]).toMatchObject({ last_error: "Unregistered" });
    expect(s.db.rows("push_tokens")[0]!.disabled_at).toBeTruthy();
    expect(s.alerts()[0]).toMatchObject({ channel: "calendar", status: "pending", attempts: 0 });

    s.advance(3 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
    expect(s.alerts()[0]).toMatchObject({ channel: "calendar", status: "sent" });
    expect(a.calls).toHaveLength(1);
  });

  it("three failed tries two minutes apart, then the calendar", async () => {
    const busy = { status: 503, body: JSON.stringify({ reason: "ServiceUnavailable" }) };
    const a = apple([busy, busy, busy]);
    const s = setup({ mail_messages: [mail()], push_tokens: [phone()] }, NOW, { key, post: a.post });
    await s.run();
    expect(s.alerts()[0]).toMatchObject({ channel: "push", status: "pending", attempts: 1 });
    s.advance(1 * MIN);
    await s.run();
    expect(a.calls).toHaveLength(1);
    s.advance(2 * MIN);
    await s.run();
    s.advance(3 * MIN);
    await s.run();
    expect(a.calls).toHaveLength(3);
    expect(s.alerts()[0]).toMatchObject({ channel: "calendar", status: "pending" });
    expect(s.db.rows("push_tokens")[0]!.disabled_at).toBeNull();
  });

  it("a production token Apple calls bad is tried on the sandbox and remembered there", async () => {
    const a = apple([{ status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) }, { status: 200 }]);
    const s = setup({ mail_messages: [mail()], push_tokens: [phone()] }, NOW, { key, post: a.post });
    await s.run();
    expect(a.calls.map((c) => c.origin)).toEqual(["https://api.push.apple.com", "https://api.sandbox.push.apple.com"]);
    expect(s.db.rows("push_tokens")[0]).toMatchObject({ apns_environment: "development", disabled_at: null });
    expect(s.alerts()[0]).toMatchObject({ status: "sent" });
  });

  it("push switched off with a push waiting: it goes on the calendar instead", async () => {
    const s = setup({
      mail_messages: [mail({ draft_state: "created", draft_web_link: "https://outlook.example.test/d", draft_attempts: 1 })],
      assistant_alerts: [{
        id: "al-1", user_id: USER, kind: "reply", source_id: "m1", event_id: null, status: "pending", attempts: 0,
        channel: "push", alert_at: "2026-12-14T11:30:00.000Z", push_title: "t", push_body: "b", push_url: null,
        created_at: "2026-12-14T02:00:00.000Z", updated_at: "2026-12-14T02:00:00.000Z",
      }],
    });
    await s.run();
    expect(s.alerts()[0]).toMatchObject({ channel: "calendar", status: "pending" });
    s.advance(3 * MIN);
    await s.run();
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
    expect(s.alerts()[0]).toMatchObject({ status: "sent", channel: "calendar" });
  });

  it("no phone registered: calendar as before", async () => {
    const a = apple();
    const s = setup({ mail_messages: [mail()], push_tokens: [phone({ disabled_at: "2026-12-01T00:00:00.000Z" })] }, NOW, { key, post: a.post });
    await s.run();
    expect(a.calls).toHaveLength(0);
    expect(s.graph.createAlert).toHaveBeenCalledTimes(1);
  });

  it("a notice push opens Outlook; a receipt question opens the Assistant page", async () => {
    expect(pushAt(new Date(NOW)).toISOString()).toBe(NOW);
    const a = apple();
    const s = setup({
      mail_messages: [mail({ id: "n1", from_address: [...NOTICE_ONLY_SENDERS.keys()][0], understanding: u({ replyOwed: false }), subject: "Showing booked" })],
      mail_receipts: [{ id: "r1", user_id: USER, vendor: "Staples", total: 12.5, decision: "ask", created_at: "2026-12-14T13:00:00.000Z" }],
      push_tokens: [phone()],
    }, NOW, { key, post: a.post });
    await s.run();
    const urls = a.calls.map((c) => (c.body as { body?: { url?: string } }).body?.url);
    expect(urls).toEqual(["ms-outlook://", "https://agentrunway.ca/assistant"]);
  });
});
