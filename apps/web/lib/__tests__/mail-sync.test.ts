/**
 * runMailSync with an in-memory db and fake Graph and model. Made-up data,
 * no network.
 */
import { describe, expect, it, vi } from "vitest";
import type { MailFolder, MailMessage, MailSyncState } from "@agent-runway/core/types/database";
import type { GraphMessage, GraphAttachmentMeta } from "@/lib/microsoft/mail-client";
import type { MailDirectory } from "@/lib/mail/triage";
import {
  mailSyncOutcome,
  runMailSync,
  supabaseMailSyncDb,
  type MailSyncConnection,
  type MailSyncDb,
  type NewMailRow,
} from "@/lib/mail/sync";

const NOW = new Date("2026-12-11T15:00:00Z");
const USER = "00000000-0000-4000-8000-000000000001";

const CONN: MailSyncConnection = {
  id: "conn-1",
  user_id: USER,
  email_address: "agent@example.test",
  access_token_enc: "enc",
  refresh_token_enc: "enc",
  expires_at: "2026-12-11T16:00:00Z",
};

const EMPTY_DIRECTORY: MailDirectory = { clients: [], workContacts: [], deals: [] };

class FakeDb implements MailSyncDb {
  connections: MailSyncConnection[] = [CONN];
  states = new Map<string, MailSyncState>();
  messages: MailMessage[] = [];
  directory: MailDirectory = EMPTY_DIRECTORY;
  directoryLoads = 0;
  private seq = 0;

  async listConnections() {
    return this.connections;
  }
  async userEmail() {
    return "Agent.Personal@example.test";
  }
  async getSyncState(userId: string, folder: MailFolder) {
    return this.states.get(`${userId}:${folder}`) ?? null;
  }
  async createSyncState(userId: string, folder: MailFolder, startedAt: string) {
    const s: MailSyncState = { user_id: userId, folder, delta_link: null, started_at: startedAt, last_run_at: null };
    this.states.set(`${userId}:${folder}`, s);
    return s;
  }
  async saveSyncState(userId: string, folder: MailFolder, patch: Partial<Pick<MailSyncState, "delta_link" | "last_run_at">>) {
    const s = this.states.get(`${userId}:${folder}`)!;
    Object.assign(s, patch);
  }
  async existingGraphIds(userId: string, graphIds: string[]) {
    return new Set(this.messages.filter((m) => m.user_id === userId && graphIds.includes(m.graph_id)).map((m) => m.graph_id));
  }
  async insertMessages(rows: NewMailRow[]) {
    const ids: string[] = [];
    for (const r of rows) {
      if (this.messages.some((m) => m.user_id === r.user_id && m.graph_id === r.graph_id)) continue;
      this.messages.push({
        id: `msg-${++this.seq}`,
        understanding: null,
        model: null,
        error: null,
        understood_at: null,
        claimed_at: null,
        applied_at: null,
        apply_error: null,
        apply_attempts: 0,
        created_at: NOW.toISOString(),
        ...r,
      } as MailMessage);
      ids.push(r.graph_id);
    }
    return ids;
  }
  claims: string[][] = [];
  async claimPending(userId: string, limit: number, claimedAt: string) {
    const rows = this.messages
      .filter((m) => m.user_id === userId && m.status === "pending")
      .sort((a, b) => a.received_at.localeCompare(b.received_at))
      .slice(0, limit);
    for (const m of rows) Object.assign(m, { status: "processing", claimed_at: claimedAt });
    this.claims.push(rows.map((m) => m.graph_id));
    return rows.map((m) => ({ ...m }));
  }
  async releaseClaims(ids: string[]) {
    for (const m of this.messages) {
      if (ids.includes(m.id) && m.status === "processing") Object.assign(m, { status: "pending", claimed_at: null });
    }
  }
  async releaseStaleClaims(claimedBefore: string) {
    let n = 0;
    for (const m of this.messages) {
      if (m.status === "processing" && m.claimed_at && m.claimed_at < claimedBefore) {
        Object.assign(m, { status: "pending", claimed_at: null });
        n++;
      }
    }
    return n;
  }
  async countClaimedSince(userId: string, since: string) {
    return this.messages.filter((m) => m.user_id === userId && m.claimed_at && m.claimed_at >= since).length;
  }
  async markUnderstood(id: string, patch: { understanding: unknown; model: string; understood_at: string }) {
    const m = this.messages.find((x) => x.id === id)!;
    Object.assign(m, { status: "understood", ...patch });
  }
  async markError(id: string, error: string) {
    const m = this.messages.find((x) => x.id === id)!;
    Object.assign(m, { status: "error", error });
  }
  async markApplied(id: string, appliedAt: string) {
    Object.assign(this.messages.find((x) => x.id === id)!, { applied_at: appliedAt, apply_error: null });
  }
  async claimApplyAttempt(id: string, attempts: number) {
    const m = this.messages.find((x) => x.id === id)!;
    if (m.applied_at != null || m.apply_attempts !== attempts) return false;
    Object.assign(m, { apply_attempts: attempts + 1, apply_error: "Interrupted before finishing" });
    return true;
  }
  async markApplyFailed(id: string, error: string) {
    Object.assign(this.messages.find((x) => x.id === id)!, { apply_error: error });
  }
  async listUnapplied(userId: string, limit: number) {
    const started = (folder: MailFolder) => this.states.get(`${userId}:${folder}`)?.started_at ?? null;
    return this.messages
      .filter((m) => {
        const from = started(m.folder);
        return (
          m.user_id === userId && m.status === "understood" && m.applied_at == null && m.apply_attempts < 3 &&
          from != null && m.received_at >= from
        );
      })
      .sort((a, b) => a.received_at.localeCompare(b.received_at))
      .slice(0, limit)
      .map((m) => ({ ...m }));
  }
  async loadDirectory() {
    this.directoryLoads++;
    return this.directory;
  }
}

function gm(id: string, over: Partial<GraphMessage> = {}): GraphMessage {
  return {
    id,
    conversationId: `conv-${id}`,
    subject: `Offer on 12 Maple St (${id})`,
    from: { emailAddress: { address: "buyer@example.test", name: "Pat Buyer" } },
    toRecipients: [{ emailAddress: { address: "agent@example.test" } }],
    receivedDateTime: "2026-12-11T14:00:00Z",
    hasAttachments: false,
    body: { contentType: "text", content: "Hi, can we talk about the offer?" },
    ...over,
  };
}

type Page = { messages: GraphMessage[]; nextLink?: string; deltaLink?: string };

function fakeGraph(pages: Record<MailFolder, Page[]>, attachments: Record<string, GraphAttachmentMeta[]> = {}) {
  const calls: { folder: MailFolder; deltaLink?: string | null; since?: Date }[] = [];
  const cursor: Record<MailFolder, number> = { inbox: 0, sent: 0 };
  return {
    calls,
    graph: {
      deltaPage: vi.fn(async (_token: string, opts: { folder: MailFolder; deltaLink?: string | null; since?: Date }) => {
        calls.push(opts);
        const list = pages[opts.folder];
        const page = list[cursor[opts.folder]++] ?? { messages: [], deltaLink: `delta-${opts.folder}-end` };
        return page;
      }),
      listAttachments: vi.fn(async (_token: string, id: string) => attachments[id] ?? []),
    },
  };
}

const okUnderstand = vi.fn(async () => ({ understanding: { summary: "ok" } as never, model: "claude-sonnet-5-5" }));

const okApply = vi.fn(async (..._args: unknown[]) => undefined);

function deps(db: FakeDb, graph: ReturnType<typeof fakeGraph>["graph"], understand = okUnderstand, apply = okApply) {
  return {
    db,
    now: () => NOW,
    graph,
    understand: understand as never,
    apply: apply as never,
    tokenFor: async () => "access-token",
  };
}

describe("runMailSync", () => {
  it("first run creates the state row, passes since = started_at and stores the delta link", async () => {
    const db = new FakeDb();
    const { graph, calls } = fakeGraph({
      inbox: [{ messages: [gm("a")], deltaLink: "delta-inbox-1" }],
      sent: [{ messages: [], deltaLink: "delta-sent-1" }],
    });
    const res = await runMailSync(deps(db, graph));
    const inbox = db.states.get(`${USER}:inbox`)!;
    expect(inbox.started_at).toBe(NOW.toISOString());
    expect(inbox.delta_link).toBe("delta-inbox-1");
    expect(inbox.last_run_at).toBe(NOW.toISOString());
    expect(calls[0]).toMatchObject({ folder: "inbox" });
    expect(calls[0].deltaLink ?? null).toBeNull();
    expect(calls[0].since?.toISOString()).toBe(NOW.toISOString());
    expect(db.states.get(`${USER}:sent`)!.delta_link).toBe("delta-sent-1");
    expect(res).toMatchObject({ users: 1, stored: 1, skipped: 0, understood: 1, errors: 0 });
  });

  it("a later run starts from the stored delta link", async () => {
    const db = new FakeDb();
    await db.createSyncState(USER, "inbox", "2026-12-10T00:00:00Z");
    await db.saveSyncState(USER, "inbox", { delta_link: "stored-inbox" });
    const { graph, calls } = fakeGraph({ inbox: [{ messages: [], deltaLink: "next" }], sent: [] });
    await runMailSync(deps(db, graph));
    expect(calls[0]).toMatchObject({ folder: "inbox", deltaLink: "stored-inbox" });
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("next");
  });

  it("a message delivered on two pages is stored once", async () => {
    const db = new FakeDb();
    const { graph, calls } = fakeGraph({
      inbox: [
        { messages: [gm("a"), gm("b")], nextLink: "page-2" },
        { messages: [gm("b"), gm("c")], deltaLink: "delta-inbox-1" },
      ],
      sent: [],
    });
    const res = await runMailSync(deps(db, graph));
    expect(calls[1]).toMatchObject({ folder: "inbox", deltaLink: "page-2" });
    expect(db.messages.map((m) => m.graph_id).sort()).toEqual(["a", "b", "c"]);
    expect(res.stored).toBe(3);
  });

  it("stores attachment metadata before understanding", async () => {
    const db = new FakeDb();
    const att: GraphAttachmentMeta = { id: "att-1", name: "offer.pdf", contentType: "application/pdf", size: 1200, isInline: false };
    const { graph } = fakeGraph(
      { inbox: [{ messages: [gm("a", { hasAttachments: true }), gm("b")], deltaLink: "d" }], sent: [] },
      { a: [att] },
    );
    const understand = vi.fn(async (msg: { attachments: unknown[] }) => {
      expect(msg.attachments).toBeDefined();
      return { understanding: { summary: "ok" } as never, model: "m" };
    });
    await runMailSync(deps(db, graph, understand as never));
    expect(graph.listAttachments).toHaveBeenCalledTimes(1);
    expect(db.messages.find((m) => m.graph_id === "a")!.attachments).toEqual([att]);
    expect(db.messages.find((m) => m.graph_id === "b")!.attachments).toEqual([]);
    expect((understand.mock.calls as unknown as [{ attachments: unknown[] }][]).some(([m]) => m.attachments.length === 1)).toBe(true);
  });

  it("a skipped newsletter is never passed to understand", async () => {
    const db = new FakeDb();
    const news = gm("news", {
      from: { emailAddress: { address: "deals@shop.example.test" } },
      body: { contentType: "text", content: "Big sale. Unsubscribe here." },
    });
    const { graph } = fakeGraph({ inbox: [{ messages: [news, gm("real")], deltaLink: "d" }], sent: [] });
    const understand = vi.fn(async () => ({ understanding: {} as never, model: "m" }));
    const res = await runMailSync(deps(db, graph, understand as never));
    const row = db.messages.find((m) => m.graph_id === "news")!;
    expect(row.status).toBe("skipped");
    expect(row.skip_reason).toBe("newsletter");
    expect(understand).toHaveBeenCalledTimes(1);
    expect((understand.mock.calls[0] as unknown as [{ subject: string }])[0].subject).toContain("real");
    expect(res).toMatchObject({ stored: 2, skipped: 1, understood: 1 });
  });

  it("a known client's mail with an unsubscribe line is not skipped", async () => {
    const db = new FakeDb();
    db.directory = { clients: [{ id: "c1", name: "Pat Buyer", email: "buyer@example.test" }], workContacts: [], deals: [] };
    const m = gm("a", { body: { contentType: "text", content: "Forwarding this. Unsubscribe link below." } });
    const { graph } = fakeGraph({ inbox: [{ messages: [m], deltaLink: "d" }], sent: [] });
    await runMailSync(deps(db, graph));
    expect(db.messages[0].status).toBe("understood");
  });

  it("own address in inbox (not a reply) is skipped as self, using the connection and auth emails", async () => {
    const db = new FakeDb();
    const self1 = gm("s1", { subject: "note to self", from: { emailAddress: { address: "AGENT@example.test" } } });
    const self2 = gm("s2", { subject: "note", from: { emailAddress: { address: "agent.personal@example.test" } } });
    const { graph } = fakeGraph({ inbox: [{ messages: [self1, self2], deltaLink: "d" }], sent: [] });
    await runMailSync(deps(db, graph));
    expect(db.messages.map((m) => m.skip_reason)).toEqual(["self", "self"]);
  });

  it("with 30 pending and maxUnderstand 25, the 25 oldest are understood and 5 stay pending", async () => {
    const db = new FakeDb();
    const msgs = Array.from({ length: 30 }, (_, i) =>
      gm(`m${String(i).padStart(2, "0")}`, {
        receivedDateTime: new Date(Date.UTC(2026, 11, 11, 10, 59 - i)).toISOString(),
      }),
    );
    const { graph } = fakeGraph({ inbox: [{ messages: msgs, deltaLink: "d" }], sent: [] });
    const res = await runMailSync(deps(db, graph), { maxUnderstand: 25 });
    const pending = db.messages.filter((m) => m.status === "pending").map((m) => m.graph_id).sort();
    expect(pending).toEqual(["m00", "m01", "m02", "m03", "m04"]);
    expect(db.messages.filter((m) => m.status === "understood")).toHaveLength(25);
    expect(res.understood).toBe(25);
    expect(db.directoryLoads).toBe(1);
  });

  it("an understand throw marks that message error and the run continues", async () => {
    const db = new FakeDb();
    const { graph } = fakeGraph({
      inbox: [{
        messages: [
          gm("a", { receivedDateTime: "2026-12-11T10:00:00Z" }),
          gm("b", { receivedDateTime: "2026-12-11T11:00:00Z" }),
        ],
        deltaLink: "d",
      }],
      sent: [],
    });
    let n = 0;
    const understand = vi.fn(async () => {
      if (n++ === 0) throw new Error("model said no");
      return { understanding: { summary: "ok" } as never, model: "m" };
    });
    const res = await runMailSync(deps(db, graph, understand as never));
    const a = db.messages.find((m) => m.graph_id === "a")!;
    expect(a.status).toBe("error");
    expect(a.error).toContain("model said no");
    expect(db.messages.find((m) => m.graph_id === "b")!.status).toBe("understood");
    expect(res).toMatchObject({ understood: 1, errors: 1 });
  });

  it("a revoked token counts an error and skips that user without throwing", async () => {
    const db = new FakeDb();
    db.connections = [CONN, { ...CONN, id: "conn-2", user_id: "00000000-0000-4000-8000-000000000002", email_address: "other@example.test" }];
    const { graph } = fakeGraph({ inbox: [{ messages: [gm("a")], deltaLink: "d" }], sent: [] });
    const tokenFor = vi.fn(async (c: MailSyncConnection) => {
      if (c.id === "conn-1") throw Object.assign(new Error("revoked"), { status: 401 });
      return "token";
    });
    const res = await runMailSync({ ...deps(db, graph), tokenFor });
    expect(res.errors).toBe(1);
    expect(res.users).toBe(2);
    expect(db.messages.every((m) => m.user_id !== USER)).toBe(true);
    expect(db.messages).toHaveLength(1);
  });

  it("a 410 on the stored delta link clears it and restarts from started_at", async () => {
    const db = new FakeDb();
    await db.createSyncState(USER, "inbox", "2026-12-10T00:00:00.000Z");
    await db.saveSyncState(USER, "inbox", { delta_link: "stale" });
    const calls: { deltaLink?: string | null; since?: Date }[] = [];
    const graph = {
      deltaPage: vi.fn(async (_t: string, opts: { folder: MailFolder; deltaLink?: string | null; since?: Date }) => {
        calls.push(opts);
        if (opts.folder === "inbox" && opts.deltaLink === "stale") throw Object.assign(new Error("gone"), { status: 410 });
        return { messages: opts.folder === "inbox" ? [gm("a")] : [], deltaLink: `fresh-${opts.folder}` };
      }),
      listAttachments: vi.fn(async () => []),
    };
    const res = await runMailSync(deps(db, graph));
    expect(calls[1].deltaLink ?? null).toBeNull();
    expect(calls[1].since?.toISOString()).toBe("2026-12-10T00:00:00.000Z");
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("fresh-inbox");
    expect(res).toMatchObject({ stored: 1, errors: 0 });
  });

  it("stops starting delta pages after the deadline, keeps the next link and returns partial", async () => {
    const db = new FakeDb();
    let t = NOW.getTime();
    const graph = {
      deltaPage: vi.fn(async (_tok: string, opts: { folder: MailFolder; deltaLink?: string | null }) => {
        t += 5 * 60_000; // each page takes five minutes
        if (opts.folder === "inbox" && !opts.deltaLink) return { messages: [gm("a")], nextLink: "page-2" };
        return { messages: [gm("z")], deltaLink: "never" };
      }),
      listAttachments: vi.fn(async () => []),
    };
    const understand = vi.fn(async () => ({ understanding: {} as never, model: "m" }));
    const res = await runMailSync(
      { ...deps(db, graph, understand as never), now: () => new Date(t) },
      { deadlineMs: NOW.getTime() + 4 * 60_000 },
    );
    expect(graph.deltaPage).toHaveBeenCalledTimes(1);
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("page-2");
    expect(db.states.has(`${USER}:sent`)).toBe(false);
    expect(understand).not.toHaveBeenCalled();
    expect(res).toMatchObject({ stored: 1, understood: 0, partial: true });
    expect(db.messages[0].status).toBe("pending");
  });

  it("stops starting understand calls after the deadline", async () => {
    const db = new FakeDb();
    let t = NOW.getTime();
    const msgs = ["a", "b", "c", "d"].map((id, i) => gm(id, { receivedDateTime: `2026-12-11T1${i}:00:00Z` }));
    const { graph } = fakeGraph({ inbox: [{ messages: msgs, deltaLink: "d" }], sent: [] });
    const understand = vi.fn(async (_m: unknown, _c: unknown, _d: unknown, _u: unknown, o: { abortSignal?: AbortSignal }) => {
      expect(o.abortSignal).toBeInstanceOf(AbortSignal);
      t += 60_000;
      return { understanding: {} as never, model: "m" };
    });
    const res = await runMailSync(
      { ...deps(db, graph, understand as never), now: () => new Date(t) },
      { deadlineMs: NOW.getTime() + 2 * 60_000 },
    );
    expect(understand).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({ stored: 4, understood: 2, partial: true });
    expect(db.messages.filter((m) => m.status === "pending").map((m) => m.graph_id)).toEqual(["c", "d"]);
  });

  it("a run inside its deadline is not partial", async () => {
    const db = new FakeDb();
    const { graph } = fakeGraph({ inbox: [{ messages: [gm("a")], deltaLink: "d" }], sent: [] });
    const res = await runMailSync(deps(db, graph), { deadlineMs: NOW.getTime() + 60_000 });
    expect(res.partial).toBe(false);
  });

  it("a NUL in a body is stored stripped", async () => {
    const db = new FakeDb();
    const m = gm("a", { subject: "Off\u0000er", body: { contentType: "text", content: "Hel\u0000lo\nthere" } });
    const { graph } = fakeGraph({ inbox: [{ messages: [m], deltaLink: "d" }], sent: [] });
    await runMailSync(deps(db, graph));
    expect(db.messages[0].body_text).toBe("Hello\nthere");
    expect(db.messages[0].subject).toBe("Offer");
  });

  it("a listAttachments throw still stores the message and advances", async () => {
    const db = new FakeDb();
    const { graph } = fakeGraph({ inbox: [{ messages: [gm("a", { hasAttachments: true })], deltaLink: "d-ok" }], sent: [] });
    graph.listAttachments.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    const res = await runMailSync(deps(db, graph));
    expect(db.messages[0]).toMatchObject({ graph_id: "a", attachments: [] });
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("d-ok");
    expect(res.errors).toBe(0);
  });

  it("a failing row doesn't block the next page's delta link save", async () => {
    const db = new FakeDb();
    const realInsert = db.insertMessages.bind(db);
    db.insertMessages = async (rows: NewMailRow[]) => {
      if (rows.some((r) => r.graph_id === "bad" && r.status !== "error")) throw new Error("invalid byte sequence");
      return realInsert(rows);
    };
    const { graph } = fakeGraph({
      inbox: [
        { messages: [gm("ok1"), gm("bad")], nextLink: "page-2" },
        { messages: [gm("ok2")], deltaLink: "d-final" },
      ],
      sent: [],
    });
    const res = await runMailSync(deps(db, graph));
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("d-final");
    const bad = db.messages.find((m) => m.graph_id === "bad")!;
    expect(bad.status).toBe("error");
    expect(bad.error).toContain("invalid byte sequence");
    expect(bad.body_text).toBeNull();
    expect(db.messages.filter((m) => m.status === "understood").map((m) => m.graph_id).sort()).toEqual(["ok1", "ok2"]);
    expect(res).toMatchObject({ stored: 2, errors: 1 });
  });

  it("sent mail to a client quoting an unsubscribe footer stays pending for understanding", async () => {
    const db = new FakeDb();
    db.directory = { clients: [{ id: "c1", name: "Pat Buyer", email: "buyer@example.test" }], workContacts: [], deals: [] };
    const sent = gm("s", {
      from: { emailAddress: { address: "agent@example.test" } },
      toRecipients: [{ emailAddress: { address: "buyer@example.test" } }],
      body: { contentType: "text", content: "Sounds good.\n> To unsubscribe click here" },
    });
    const { graph } = fakeGraph({ inbox: [], sent: [{ messages: [sent], deltaLink: "d" }] });
    const understand = vi.fn(async () => ({ understanding: {} as never, model: "m" }));
    await runMailSync(deps(db, graph, understand as never), { maxUnderstand: 0 });
    expect(db.messages[0]).toMatchObject({ folder: "sent", status: "pending", skip_reason: null });
  });

  it("a database outage on insert keeps the old delta link so the next run retries", async () => {
    const db = new FakeDb();
    await db.createSyncState(USER, "inbox", "2026-12-10T00:00:00.000Z");
    await db.saveSyncState(USER, "inbox", { delta_link: "old-inbox" });
    const realInsert = db.insertMessages.bind(db);
    db.insertMessages = async () => {
      throw new Error("connection refused");
    };
    const pages = () => ({
      inbox: [{ messages: [gm("a"), gm("b")], nextLink: "page-2" }, { messages: [gm("c")], deltaLink: "new-inbox" }],
      sent: [{ messages: [gm("s1")], deltaLink: "new-sent" }],
    });
    const first = fakeGraph(pages());
    const res = await runMailSync(deps(db, first.graph));
    expect(res.errors).toBe(2);
    expect(res.stored).toBe(0);
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("old-inbox");
    expect(db.states.get(`${USER}:sent`)!.delta_link).toBeNull();
    expect(db.messages).toHaveLength(0);

    db.insertMessages = realInsert;
    const second = fakeGraph(pages());
    const again = await runMailSync(deps(db, second.graph));
    expect(second.calls[0]).toMatchObject({ folder: "inbox", deltaLink: "old-inbox" });
    expect(again).toMatchObject({ stored: 4, errors: 0 });
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("new-inbox");
  });

  it("a single bad row on a one-message page with a working fallback still advances", async () => {
    const db = new FakeDb();
    const realInsert = db.insertMessages.bind(db);
    db.insertMessages = async (rows: NewMailRow[]) => {
      if (rows.some((r) => r.status !== "error")) throw new Error("invalid byte sequence");
      return realInsert(rows);
    };
    const { graph } = fakeGraph({ inbox: [{ messages: [gm("bad")], deltaLink: "d-next" }], sent: [] });
    const res = await runMailSync(deps(db, graph));
    expect(db.states.get(`${USER}:inbox`)!.delta_link).toBe("d-next");
    expect(db.messages[0]).toMatchObject({ graph_id: "bad", status: "error" });
    expect(res.errors).toBe(1);
  });

  it("never understands a row another run has claimed, and claims before calling the model", async () => {
    const db = new FakeDb();
    const { graph } = fakeGraph({
      inbox: [{ messages: [gm("a", { receivedDateTime: "2026-12-11T10:00:00Z" }), gm("b")], deltaLink: "d" }],
      sent: [],
    });
    const seen: string[] = [];
    const understand = vi.fn(async (m: { subject: string | null }) => {
      // By the time the model is called, the row is already 'processing'.
      const row = db.messages.find((x) => x.subject === m.subject)!;
      seen.push(row.status);
      return { understanding: {} as never, model: "m" };
    });
    // Another run already holds "a" (claimed two minutes ago).
    await db.insertMessages([
      { ...(await import("@/lib/microsoft/mail-client")).toStoredMessage(gm("a"), "inbox"), user_id: USER, attachments: [], status: "pending", skip_reason: null },
    ]);
    const a = db.messages.find((m) => m.graph_id === "a")!;
    Object.assign(a, { status: "processing", claimed_at: new Date(NOW.getTime() - 2 * 60_000).toISOString() });

    const res = await runMailSync(deps(db, graph, understand as never));
    expect(understand).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(["processing"]);
    expect(a.status).toBe("processing");
    expect(db.messages.find((m) => m.graph_id === "b")!.status).toBe("understood");
    expect(res.understood).toBe(1);
  });

  it("returns rows left 'processing' over 15 minutes to pending at the start of a run", async () => {
    const db = new FakeDb();
    const { graph } = fakeGraph({ inbox: [{ messages: [gm("a")], deltaLink: "d" }], sent: [] });
    await runMailSync(deps(db, graph, vi.fn(async () => { throw new Error("x"); }) as never), { maxUnderstand: 0 });
    const a = db.messages.find((m) => m.graph_id === "a")!;
    Object.assign(a, { status: "processing", claimed_at: new Date(NOW.getTime() - 16 * 60_000).toISOString() });
    const fresh = await db.insertMessages([
      { ...(await import("@/lib/microsoft/mail-client")).toStoredMessage(gm("f"), "inbox"), user_id: USER, attachments: [], status: "processing", skip_reason: null },
    ]);
    expect(fresh).toEqual(["f"]);
    const f = db.messages.find((m) => m.graph_id === "f")!;
    f.claimed_at = new Date(NOW.getTime() - 14 * 60_000).toISOString();

    const understand = vi.fn(async () => ({ understanding: {} as never, model: "m" }));
    const { graph: g2 } = fakeGraph({ inbox: [], sent: [] });
    await runMailSync(deps(db, g2, understand as never));
    expect(a.status).toBe("understood");
    expect(f.status).toBe("processing");
    expect(understand).toHaveBeenCalledTimes(1);
  });

  it("caps model calls at 300 per account per Atlantic day", async () => {
    const db = new FakeDb();
    // NOW is 11:00 Atlantic on 2026-12-11; the Atlantic day began 04:00 UTC.
    const today = "2026-12-11T05:00:00.000Z";
    const yesterday = "2026-12-11T03:59:00.000Z";
    for (let i = 0; i < 298; i++) {
      db.messages.push({ id: `old-${i}`, user_id: USER, graph_id: `old-${i}`, status: "understood", claimed_at: today, received_at: today } as never);
    }
    for (let i = 0; i < 50; i++) {
      db.messages.push({ id: `y-${i}`, user_id: USER, graph_id: `y-${i}`, status: "understood", claimed_at: yesterday, received_at: yesterday } as never);
    }
    const msgs = ["a", "b", "c", "d", "e"].map((id, i) => gm(id, { receivedDateTime: `2026-12-11T1${i}:00:00Z` }));
    const { graph } = fakeGraph({ inbox: [{ messages: msgs, deltaLink: "d" }], sent: [] });
    const understand = vi.fn(async () => ({ understanding: {} as never, model: "m" }));
    const res = await runMailSync(deps(db, graph, understand as never));
    expect(understand).toHaveBeenCalledTimes(2);
    expect(res.understood).toBe(2);
    expect(res.capped).toBe(1);
    expect(db.messages.filter((m) => ["c", "d", "e"].includes(m.graph_id)).every((m) => m.status === "pending")).toBe(true);
  });

  it("the daily cap can be set per run", async () => {
    const db = new FakeDb();
    const msgs = ["a", "b", "c"].map((id, i) => gm(id, { receivedDateTime: `2026-12-11T1${i}:00:00Z` }));
    const { graph } = fakeGraph({ inbox: [{ messages: msgs, deltaLink: "d" }], sent: [] });
    const res = await runMailSync(deps(db, graph), { dailyCap: 1 });
    expect(res).toMatchObject({ understood: 1, capped: 1 });
  });

  it("counts a failed token separately", async () => {
    const db = new FakeDb();
    const { graph } = fakeGraph({ inbox: [], sent: [] });
    const res = await runMailSync({ ...deps(db, graph), tokenFor: async () => { throw new Error("revoked"); } });
    expect(res).toMatchObject({ errors: 1, tokenFailures: 1 });
  });
});

describe("mailSyncOutcome", () => {
  const r = { users: 1, stored: 0, skipped: 0, understood: 0, errors: 0, tokenFailures: 0, applied: 0, applyErrors: 0, capped: 0, partial: false };
  it("is ok for a quiet run and for a run that did useful work despite errors", () => {
    expect(mailSyncOutcome(r)).toBe("ok");
    expect(mailSyncOutcome({ ...r, stored: 3, errors: 1 })).toBe("ok");
    expect(mailSyncOutcome({ ...r, understood: 1, errors: 2 })).toBe("ok");
  });
  it("is error when any token failed, even if other accounts worked", () => {
    expect(mailSyncOutcome({ ...r, users: 2, stored: 5, understood: 5, errors: 1, tokenFailures: 1 })).toBe("error");
  });
  it("is error when there were errors and nothing was stored or understood", () => {
    expect(mailSyncOutcome({ ...r, errors: 1 })).toBe("error");
    expect(mailSyncOutcome({ ...r, errors: 2, skipped: 4 })).toBe("error");
  });
});


describe("runMailSync: acting on understood mail", () => {
  const EARLY = "2026-12-10T00:00:00.000Z";
  async function dbWithStates() {
    const db = new FakeDb();
    await db.createSyncState(USER, "inbox", EARLY);
    await db.createSyncState(USER, "sent", EARLY);
    return db;
  }
  const oneMail = () => fakeGraph({ inbox: [{ messages: [gm("a")], deltaLink: "d" }], sent: [] });

  it("applies an understood row and marks it applied", async () => {
    const db = await dbWithStates();
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    const res = await runMailSync(deps(db, oneMail().graph, okUnderstand, apply));
    expect(apply).toHaveBeenCalledTimes(1);
    const [row, understanding, ctx] = apply.mock.calls[0] as unknown as [MailMessage, unknown, Record<string, unknown>];
    expect(row.graph_id).toBe("a");
    expect(understanding).toMatchObject({ summary: "ok" });
    expect(ctx).toEqual({
      userId: USER,
      ownAddresses: ["agent@example.test", "agent.personal@example.test"],
      accessToken: "access-token",
    });
    expect(db.messages[0].applied_at).toBe(NOW.toISOString());
    expect(res).toMatchObject({ understood: 1, applied: 1, applyErrors: 0, errors: 0 });
  });

  it("an apply throw leaves the row understood, counts the attempt, and is not an understanding error", async () => {
    const db = await dbWithStates();
    const apply = vi.fn(async (..._a: unknown[]) => {
      throw new Error("part timeline failed: ".padEnd(400, "x"));
    });
    const res = await runMailSync(deps(db, oneMail().graph, okUnderstand, apply));
    const m = db.messages[0];
    expect(m.status).toBe("understood");
    expect(m.applied_at).toBeNull();
    expect(m.apply_attempts).toBe(1);
    expect(m.apply_error!.length).toBe(300);
    expect(res).toMatchObject({ understood: 1, errors: 0, applied: 0, applyErrors: 1 });
    expect(mailSyncOutcome(res)).toBe("ok");
  });

  it("the next run retries a failed apply and marks it applied", async () => {
    const db = await dbWithStates();
    const failing = vi.fn(async (..._a: unknown[]) => {
      throw new Error("boom");
    });
    await runMailSync(deps(db, oneMail().graph, okUnderstand, failing));
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    const res = await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, apply));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(db.messages[0].applied_at).toBe(NOW.toISOString());
    expect(res).toMatchObject({ applied: 1, applyErrors: 0, understood: 0 });
  });

  it("stops retrying at 3 attempts and keeps the error", async () => {
    const db = await dbWithStates();
    const failing = vi.fn(async (..._a: unknown[]) => {
      throw new Error("boom");
    });
    await runMailSync(deps(db, oneMail().graph, okUnderstand, failing));
    for (let i = 0; i < 2; i++) {
      await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, failing));
    }
    expect(failing).toHaveBeenCalledTimes(3);
    expect(db.messages[0]).toMatchObject({ apply_attempts: 3, apply_error: "boom", applied_at: null, status: "understood" });
    await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, failing));
    expect(failing).toHaveBeenCalledTimes(3);
  });

  it("retries at most 5 rows a run", async () => {
    const db = await dbWithStates();
    const failing = vi.fn(async (..._a: unknown[]) => {
      throw new Error("boom");
    });
    const msgs = Array.from({ length: 7 }, (_, i) => gm(`m${i}`, { receivedDateTime: `2026-12-11T0${i}:00:00Z` }));
    await runMailSync(deps(db, fakeGraph({ inbox: [{ messages: msgs, deltaLink: "d" }], sent: [] }).graph, okUnderstand, failing));
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, apply));
    expect(apply).toHaveBeenCalledTimes(5);
  });

  it("a run past its deadline does not start a retry", async () => {
    const db = await dbWithStates();
    const failing = vi.fn(async (..._a: unknown[]) => {
      throw new Error("boom");
    });
    await runMailSync(deps(db, oneMail().graph, okUnderstand, failing));
    let t = NOW.getTime();
    const graph = {
      deltaPage: vi.fn(async () => {
        t += 5 * 60_000;
        return { messages: [], deltaLink: "d2" };
      }),
      listAttachments: vi.fn(async () => []),
    };
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    const res = await runMailSync(
      { ...deps(db, graph, okUnderstand, apply), now: () => new Date(t) },
      { deadlineMs: NOW.getTime() + 4 * 60_000 },
    );
    expect(apply).not.toHaveBeenCalled();
    expect(res.partial).toBe(true);
  });

  it("mail received before the sync began is never applied, new or retried", async () => {
    const db = new FakeDb();
    await db.createSyncState(USER, "inbox", "2026-12-11T20:00:00.000Z");
    await db.createSyncState(USER, "sent", "2026-12-11T20:00:00.000Z");
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    const res = await runMailSync(deps(db, oneMail().graph, okUnderstand, apply));
    expect(res.understood).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, apply));
    expect(apply).not.toHaveBeenCalled();
    expect(db.messages[0].applied_at).toBeNull();
  });

  it("a stored understanding in an old shape does not crash the retry", async () => {
    const db = await dbWithStates();
    await runMailSync(deps(db, oneMail().graph, okUnderstand, vi.fn(async () => { throw new Error("x"); }) as never));
    db.messages[0].understanding = { summary: "old" };
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, apply));
    const u = (apply.mock.calls[0] as unknown as [unknown, { contact: unknown; deal: unknown }])[1];
    expect(u.contact).toBeDefined();
    expect(u.deal).toBeDefined();
  });

  it("M1: the attempt is counted before apply runs, so a run killed mid-apply still counts it", async () => {
    const db = await dbWithStates();
    const seen: number[] = [];
    const never = vi.fn(async (row: unknown) => {
      seen.push(db.messages.find((m) => m.id === (row as MailMessage).id)!.apply_attempts);
      return new Promise<void>(() => undefined); // never returns: the run is killed here
    });
    void runMailSync(deps(db, oneMail().graph, okUnderstand, never as never));
    await vi.waitFor(() => expect(never).toHaveBeenCalledTimes(1));
    expect(seen).toEqual([1]);
    expect(db.messages[0]).toMatchObject({ apply_attempts: 1, applied_at: null, status: "understood" });
  });

  it("M1: a run that loses the conditional update skips the row", async () => {
    const db = await dbWithStates();
    await runMailSync(deps(db, oneMail().graph, okUnderstand, vi.fn(async () => { throw new Error("boom"); }) as never));
    expect(db.messages[0].apply_attempts).toBe(1);
    // Another run bumps the count between this run's read and its claim.
    const list = db.listUnapplied.bind(db);
    db.listUnapplied = async (userId: string, limit: number) => {
      const rows = await list(userId, limit);
      for (const r of rows) db.messages.find((m) => m.id === r.id)!.apply_attempts++;
      return rows;
    };
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    const res = await runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, apply));
    expect(apply).not.toHaveBeenCalled();
    expect(db.messages[0]).toMatchObject({ apply_attempts: 2, applied_at: null });
    expect(res).toMatchObject({ applied: 0, applyErrors: 0 });
  });

  it("M1: a failed apply keeps the counted attempt and stores the error", async () => {
    const db = await dbWithStates();
    const failing = vi.fn(async (..._a: unknown[]) => { throw new Error("boom"); });
    await runMailSync(deps(db, oneMail().graph, okUnderstand, failing));
    expect(db.messages[0]).toMatchObject({ apply_attempts: 1, apply_error: "boom" });
  });

  it("M6: received_at and started_at compare as times, not strings", async () => {
    const db = new FakeDb();
    // 09:00 at UTC-5 is 14:00Z; the mail came at 13:30Z, before the sync began.
    await db.createSyncState(USER, "inbox", "2026-12-11T09:00:00-05:00");
    await db.createSyncState(USER, "sent", "2026-12-11T09:00:00-05:00");
    const apply = vi.fn(async (..._a: unknown[]) => undefined);
    const graph = fakeGraph({ inbox: [{ messages: [gm("a", { receivedDateTime: "2026-12-11T13:30:00Z" })], deltaLink: "d" }], sent: [] }).graph;
    await runMailSync(deps(db, graph, okUnderstand, apply));
    expect(apply).not.toHaveBeenCalled();

    // And the other way: a later instant written with an offset applies.
    const db2 = new FakeDb();
    await db2.createSyncState(USER, "inbox", "2026-12-11T14:00:00.000Z");
    await db2.createSyncState(USER, "sent", "2026-12-11T14:00:00.000Z");
    const graph2 = fakeGraph({ inbox: [{ messages: [gm("b", { receivedDateTime: "2026-12-11T10:30:00-04:00" })], deltaLink: "d" }], sent: [] }).graph;
    await runMailSync(deps(db2, graph2, okUnderstand, apply));
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("re-review 4: a run killed mid-apply leaves a placeholder error; three of them stop with it", async () => {
    const db = await dbWithStates();
    const never = vi.fn(() => new Promise<void>(() => undefined));
    void runMailSync(deps(db, oneMail().graph, okUnderstand, never as never));
    await vi.waitFor(() => expect(never).toHaveBeenCalledTimes(1));
    expect(db.messages[0]).toMatchObject({ apply_attempts: 1, apply_error: "Interrupted before finishing" });
    for (let i = 2; i <= 3; i++) {
      void runMailSync(deps(db, fakeGraph({ inbox: [], sent: [] }).graph, okUnderstand, never as never));
      await vi.waitFor(() => expect(never).toHaveBeenCalledTimes(i));
    }
    expect(db.messages[0]).toMatchObject({ apply_attempts: 3, apply_error: "Interrupted before finishing", applied_at: null });
  });

  it("re-review 4: a finished apply clears the placeholder", async () => {
    const db = await dbWithStates();
    await runMailSync(deps(db, oneMail().graph, okUnderstand, vi.fn(async () => undefined) as never));
    expect(db.messages[0]).toMatchObject({ apply_attempts: 1, apply_error: null, applied_at: NOW.toISOString() });
  });

  it("re-review 4: the Supabase claim is conditional and sets the placeholder; markApplied clears it", async () => {
    const seen: Array<{ op: string; payload?: unknown; filters: string[] }> = [];
    const admin = {
      from: () => {
        const entry: { op: string; payload?: unknown; filters: string[] } = { op: "", filters: [] };
        seen.push(entry);
        const q: Record<string, unknown> = {
          update: (p: unknown) => ((entry.op = "update"), (entry.payload = p), q),
          eq: (c: string, v: unknown) => (entry.filters.push(`${c}=${v}`), q),
          is: (c: string, v: unknown) => (entry.filters.push(`${c} is ${v}`), q),
          select: () => q,
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: [{ id: "m1" }], error: null }).then(ok),
        };
        return q;
      },
    };
    const db = supabaseMailSyncDb(admin as never);
    expect(await db.claimApplyAttempt("m1", 2)).toBe(true);
    expect(seen[0]).toEqual({
      op: "update",
      payload: { apply_attempts: 3, apply_error: "Interrupted before finishing" },
      filters: ["id=m1", "apply_attempts=2", "applied_at is null"],
    });
    await db.markApplied("m1", "2026-12-11T15:00:00.000Z");
    expect(seen[1]!.payload).toEqual({ applied_at: "2026-12-11T15:00:00.000Z", apply_error: null });
  });
});
