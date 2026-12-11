/**
 * The morning list in the phone's data store (stores/data-store.ts): the
 * fetch of GET /api/assistant/morning-list with the Bearer token, its offline
 * copy, and the four actions (a receipt answer, a flag dismissal, an email's
 * undo through core's runUndoSequence, Done), each asking for the list again
 * once it lands. Mocked: saved storage (lib/mmkv), the signed-in session
 * (lib/supabase) and the network (fetch). Every row is made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MorningEmailEntry, MorningList, MorningQuestion } from "@agent-runway/core/lib/morning-list-types";
// The vi.mock calls below are hoisted over these imports, so they load the mocks.
import { useDataStore } from "../../stores/data-store";
import { useOfflineQueueStore } from "../../stores/offline-queue";

const { mem, net, fetchMock } = vi.hoisted(() => ({
  mem: new Map<string, string | number>(),
  fetchMock: vi.fn(),
  net: { session: { access_token: "tok-1", user: { id: "u1" } } as unknown },
}));

vi.mock("../mmkv", () => ({
  isStorageReady: () => true,
  initStorage: async () => {},
  storage: {
    getString: (k: string) => (typeof mem.get(k) === "string" ? (mem.get(k) as string) : undefined),
    getNumber: (k: string) => (typeof mem.get(k) === "number" ? (mem.get(k) as number) : undefined),
    set: (k: string, v: string | number) => void mem.set(k, v),
    delete: (k: string) => void mem.delete(k),
  },
  mmkvStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

vi.mock("../supabase", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: net.session } }),
      getUser: async () => ({ data: { user: net.session ? { id: "u1" } : null } }),
    },
  },
}));

vi.stubGlobal("fetch", fetchMock);

// ── Fixtures ─────────────────────────────────────────────────────────────────

const RECEIPT_ID = "00000000-0000-4000-8000-00000000000a";
const FLAG_ID = "00000000-0000-4000-8000-00000000000b";

const receipt = (over: Partial<MorningQuestion> = {}): MorningQuestion => ({
  kind: "receipt",
  id: RECEIPT_ID,
  title: "Business or personal? Paper Shop $45.20",
  detail: "Fri 11 Dec",
  categoryKey: null,
  vendor: "Paper Shop",
  ...over,
});

const email = (over: Partial<MorningEmailEntry> = {}): MorningEmailEntry => ({
  graphId: "g-1",
  who: "Sam Example",
  subject: "Offer accepted",
  receivedAt: "2026-12-10T13:00:00.000Z",
  lines: [
    { text: "Logged the deal for Sam Example", link: { kind: "deals" } },
    { text: "Added Sam Example as a client", link: { kind: "client", id: "client-1" } },
  ],
  replyDrafted: true,
  taxRelated: true,
  undoParts: ["mail:g-1:deal:0", "mail:g-1:client:0"],
  ...over,
});

const LIST: MorningList = {
  since: "2026-12-09T14:00:00.000Z",
  questions: [receipt()],
  emails: [email()],
};
const EMPTY: MorningList = { since: "2026-12-10T12:00:00.000Z", questions: [], emails: [] };

const reply = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** Answers by path: each value is a reply, or a list of replies used in turn. */
function route(table: Record<string, unknown>) {
  const used: Record<string, number> = {};
  fetchMock.mockImplementation(async (url: string) => {
    const path = new URL(url).pathname;
    const entry = table[path];
    if (entry === undefined) throw new Error(`no reply for ${path}`);
    if (Array.isArray(entry)) {
      const i = used[path] ?? 0;
      used[path] = i + 1;
      return entry[Math.min(i, entry.length - 1)];
    }
    if (entry instanceof Error) throw entry;
    return entry;
  });
}

const calls = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    path: new URL(String(url)).pathname,
    method: (init as RequestInit | undefined)?.method ?? "GET",
    auth: ((init as RequestInit | undefined)?.headers as Record<string, string> | undefined)?.Authorization,
    body: (init as RequestInit | undefined)?.body ? JSON.parse(String((init as RequestInit).body)) : undefined,
  }));

const store = () => useDataStore.getState();
const savedCopy = () => JSON.parse(String(mem.get("data_store_cache") ?? "{}")) as { morningList?: MorningList | null };

beforeEach(() => {
  mem.clear();
  net.session = { access_token: "tok-1", user: { id: "u1" } };
  fetchMock.mockReset();
  useDataStore.setState({ morningList: null });
  useOfflineQueueStore.setState({ isOnline: true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── fetchMorningList ─────────────────────────────────────────────────────────

describe("fetchMorningList", () => {
  it("reads the list with the Bearer token and keeps it, on screen and in the offline copy", async () => {
    route({ "/api/assistant/morning-list": reply(200, LIST) });

    await store().fetchMorningList();

    expect(calls()).toEqual([{ path: "/api/assistant/morning-list", method: "GET", auth: "Bearer tok-1", body: undefined }]);
    expect(store().morningList).toEqual(LIST);
    expect(savedCopy().morningList).toEqual(LIST);
  });

  it("keeps the last list when the route refuses or the network fails", async () => {
    useDataStore.setState({ morningList: LIST });
    route({ "/api/assistant/morning-list": reply(500, { error: "Couldn't load the list. Try again." }) });
    await store().fetchMorningList();
    expect(store().morningList).toEqual(LIST);

    route({ "/api/assistant/morning-list": new Error("Network request failed") });
    await store().fetchMorningList();
    expect(store().morningList).toEqual(LIST);
  });

  it("keeps the last list when the body is not a list", async () => {
    useDataStore.setState({ morningList: LIST });
    route({ "/api/assistant/morning-list": reply(200, { nope: true }) });
    await store().fetchMorningList();
    expect(store().morningList).toEqual(LIST);
  });

  it("asks nothing offline or signed out", async () => {
    useOfflineQueueStore.setState({ isOnline: false });
    await store().fetchMorningList();
    useOfflineQueueStore.setState({ isOnline: true });
    net.session = null;
    await store().fetchMorningList();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("comes back from the offline copy", async () => {
    route({ "/api/assistant/morning-list": reply(200, LIST) });
    await store().fetchMorningList();
    useDataStore.setState({ morningList: null, lastFetched: null });

    store().hydrate();

    expect(store().morningList).toEqual(LIST);
  });
});

// ── answerMorningReceipt ─────────────────────────────────────────────────────

describe("answerMorningReceipt", () => {
  it("posts the answer with the picked category, then reads the list again", async () => {
    route({
      "/api/assistant/receipt-answer": reply(200, { ok: true, settled: 1, expenseMade: true, noExpenseReason: null }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });

    const result = await store().answerMorningReceipt(receipt(), "business", true, "office_supplies");

    expect(result).toEqual({ ok: true, expenseMade: true, noExpenseReason: null });
    expect(calls()[0]).toEqual({
      path: "/api/assistant/receipt-answer",
      method: "POST",
      auth: "Bearer tok-1",
      body: { receiptId: RECEIPT_ID, decision: "business", always: true, categoryKey: "office_supplies" },
    });
    expect(calls()[1].path).toBe("/api/assistant/morning-list");
    expect(store().morningList).toEqual(EMPTY);
  });

  it("says when no expense was made, and why", async () => {
    route({
      "/api/assistant/receipt-answer": reply(200, { ok: true, settled: 1, expenseMade: false, noExpenseReason: "no_total" }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });
    expect(await store().answerMorningReceipt(receipt({ categoryKey: "meals_client" }), "business", false, null)).toEqual({
      ok: true,
      expenseMade: false,
      noExpenseReason: "no_total",
    });
    expect(calls()[0].body).toEqual({ receiptId: RECEIPT_ID, decision: "business", always: false });
  });

  it("passes on a 409's reason without reading the list, and sends confirm when asked to", async () => {
    useDataStore.setState({ morningList: LIST });
    const reason = "a recurring expense for this vendor";
    route({
      "/api/assistant/receipt-answer": [
        reply(409, { ok: false, needsConfirm: true, reason }),
        reply(200, { ok: true, settled: 1, expenseMade: true, noExpenseReason: null }),
      ],
      "/api/assistant/morning-list": reply(200, EMPTY),
    });
    const q = receipt({ categoryKey: "office_supplies" });
    expect(await store().answerMorningReceipt(q, "business", true, null)).toEqual({ ok: false, needsConfirm: true, reason });
    expect(calls().map((c) => c.path)).toEqual(["/api/assistant/receipt-answer"]);
    expect(store().morningList).toEqual(LIST);

    expect(await store().answerMorningReceipt(q, "business", true, null, true)).toMatchObject({ ok: true, expenseMade: true });
    expect(calls()[1].body).toEqual({ receiptId: RECEIPT_ID, decision: "business", always: true, confirm: true });
  });

  it("returns the route's error on a 400 and leaves the list as it was", async () => {
    useDataStore.setState({ morningList: LIST });
    route({ "/api/assistant/receipt-answer": reply(400, { ok: false, error: "Pick a category first." }) });

    expect(await store().answerMorningReceipt(receipt(), "business", true, null)).toEqual({
      ok: false,
      error: "Pick a category first.",
    });
    expect(calls().map((c) => c.path)).toEqual(["/api/assistant/receipt-answer"]);
    expect(store().morningList).toEqual(LIST);
  });

  it("reads the list again on a 404 (already answered elsewhere) and returns its error", async () => {
    useDataStore.setState({ morningList: LIST });
    route({
      "/api/assistant/receipt-answer": reply(404, { ok: false, error: "That receipt was already answered." }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });

    expect(await store().answerMorningReceipt(receipt(), "personal", true, null)).toEqual({
      ok: false,
      error: "That receipt was already answered.",
    });
    expect(store().morningList).toEqual(EMPTY);
  });

  it("returns no error text when the network fails, so the screen shows its own", async () => {
    route({ "/api/assistant/receipt-answer": new Error("Network request failed") });
    expect(await store().answerMorningReceipt(receipt(), "personal", true, null)).toEqual({ ok: false, error: null });
  });

  it("asks nothing signed out", async () => {
    net.session = null;
    expect(await store().answerMorningReceipt(receipt(), "personal", true, null)).toEqual({ ok: false, error: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── dismissMorningFlag ───────────────────────────────────────────────────────

describe("dismissMorningFlag", () => {
  it("posts the flag id, then reads the list again", async () => {
    route({
      "/api/assistant/flags/dismiss": reply(200, { ok: true }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });

    expect(await store().dismissMorningFlag(FLAG_ID)).toEqual({ ok: true, error: null });
    expect(calls()[0]).toEqual({
      path: "/api/assistant/flags/dismiss",
      method: "POST",
      auth: "Bearer tok-1",
      body: { flagId: FLAG_ID },
    });
    expect(store().morningList).toEqual(EMPTY);
  });

  it("counts a flag that is already gone (404) as dismissed", async () => {
    route({
      "/api/assistant/flags/dismiss": reply(404, { ok: false, error: "That note is already gone." }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });
    expect(await store().dismissMorningFlag(FLAG_ID)).toEqual({ ok: true, error: null });
    expect(store().morningList).toEqual(EMPTY);
  });

  it("returns the route's error otherwise", async () => {
    route({ "/api/assistant/flags/dismiss": reply(500, { ok: false, error: "Couldn't dismiss that. Try again." }) });
    expect(await store().dismissMorningFlag(FLAG_ID)).toEqual({ ok: false, error: "Couldn't dismiss that. Try again." });
  });
});

// ── undoMorningEmail ─────────────────────────────────────────────────────────

describe("undoMorningEmail", () => {
  it("undoes each part in the list's order with the Bearer token, then reads the list again", async () => {
    route({
      "/api/ai-activity/undo": reply(200, { ok: true, status: "undone", message: "Undone.", restored: 1 }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });

    expect(await store().undoMorningEmail(email())).toEqual({ ok: true, message: null });
    const undo = calls().filter((c) => c.path === "/api/ai-activity/undo");
    expect(undo.map((c) => c.body)).toEqual([{ toolCallId: "mail:g-1:deal:0" }, { toolCallId: "mail:g-1:client:0" }]);
    expect(undo.every((c) => c.method === "POST" && c.auth === "Bearer tok-1")).toBe(true);
    expect(store().morningList).toEqual(EMPTY);
  });

  it("after some parts, says how far it got and why it stopped", async () => {
    route({
      "/api/ai-activity/undo": [
        reply(200, { ok: true, status: "undone", message: "Undone." }),
        reply(409, { ok: false, status: "refused", message: "Nothing was undone: the client changed since." }),
      ],
      "/api/assistant/morning-list": reply(200, LIST),
    });
    expect(await store().undoMorningEmail(email())).toEqual({
      ok: false,
      message: "Undid 1 of 2 changes from this email. Stopped: the client changed since.",
    });
  });

  it("stops at the first refusal, returns its message, and still reads the list again", async () => {
    route({
      "/api/ai-activity/undo": [reply(409, { ok: false, status: "refused", message: "The deal changed since. Undo it from the deal." })],
      "/api/assistant/morning-list": reply(200, LIST),
    });

    expect(await store().undoMorningEmail(email())).toEqual({
      ok: false,
      message: "The deal changed since. Undo it from the deal.",
    });
    expect(calls().filter((c) => c.path === "/api/ai-activity/undo")).toHaveLength(1);
    expect(calls().some((c) => c.path === "/api/assistant/morning-list")).toBe(true);
  });

  it("goes on past a part that was already undone", async () => {
    route({
      "/api/ai-activity/undo": [
        reply(200, { ok: false, status: "already", message: "Already undone." }),
        reply(200, { ok: true, status: "undone", message: "Undone." }),
      ],
      "/api/assistant/morning-list": reply(200, EMPTY),
    });
    expect(await store().undoMorningEmail(email())).toEqual({ ok: true, message: null });
    expect(calls().filter((c) => c.path === "/api/ai-activity/undo")).toHaveLength(2);
  });

  it("returns no message when the network fails, so the screen shows its own", async () => {
    route({
      "/api/ai-activity/undo": new Error("Network request failed"),
      "/api/assistant/morning-list": reply(200, LIST),
    });
    expect(await store().undoMorningEmail(email())).toEqual({ ok: false, message: null });
  });

  it("asks nothing signed out", async () => {
    net.session = null;
    expect(await store().undoMorningEmail(email())).toEqual({ ok: false, message: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── markMorningListDone ──────────────────────────────────────────────────────

describe("markMorningListDone", () => {
  it("posts Done, then reads the list again", async () => {
    route({
      "/api/assistant/morning-list/done": reply(200, { ok: true }),
      "/api/assistant/morning-list": reply(200, EMPTY),
    });

    expect(await store().markMorningListDone()).toEqual({ ok: true, error: null });
    expect(calls()[0]).toMatchObject({ path: "/api/assistant/morning-list/done", method: "POST", auth: "Bearer tok-1" });
    expect(store().morningList).toEqual(EMPTY);
  });

  it("returns the route's error and keeps the list", async () => {
    useDataStore.setState({ morningList: LIST });
    route({ "/api/assistant/morning-list/done": reply(500, { ok: false, error: "Couldn't save that. Try again." }) });
    expect(await store().markMorningListDone()).toEqual({ ok: false, error: "Couldn't save that. Try again." });
    expect(store().morningList).toEqual(LIST);
  });
});
