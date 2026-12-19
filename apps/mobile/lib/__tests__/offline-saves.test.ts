/**
 * Saves made on a weak or missing connection (found 2026-12-18: the form
 * closed as if it had saved, the save was gone, and what did say "will sync
 * when online" was never sent). Each is kept on the phone, sent once the
 * connection is back, and never saved twice. Synthetic rows only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Row } from "../../../../packages/core/lib/__tests__/helpers/capture-fake-db";
import { rememberSignedInUser, whoIsWriting, SESSION_WAIT_MS } from "../signed-in-user";
import { describeSave, useOfflineQueueStore } from "../../stores/offline-queue";
import { useDataStore } from "../../stores/data-store";
import { useToastStore } from "../../stores/toast-store";

const { net, mem, USER } = vi.hoisted(() => {
  const USER = "00000000-0000-4000-8000-0000000000f1";
  return {
    USER,
    mem: new Map<string, string | number>(),
    net: {
      db: null as unknown as { from: (table: string) => unknown },
      getUser: vi.fn(async (): Promise<unknown> => ({ data: { user: { id: USER } } })),
      getSession: vi.fn(async (): Promise<unknown> => ({ data: { session: { access_token: "t", user: { id: USER } } }, error: null })),
    },
  };
});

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
    from: (table: string) => net.db.from(table),
    auth: { getUser: () => net.getUser(), getSession: () => net.getSession() },
  },
}));

const SAM = "00000000-0000-4000-8000-000000000001";
const DANA = "00000000-0000-4000-8000-0000000000d4";
const ALL = ["clients", "contact_activities", "receipt_expenses", "transactions", "pipeline_deals", "client_memory_profiles"];
const seed = (): Record<string, Row[]> => ({
  clients: [{ id: SAM, user_id: USER, name: "Sam Lee", name_search: "sam lee", status: "boarding", archived_at: null }],
});
const online = () => ({ data: { session: { access_token: "t", user: { id: USER } } }, error: null });
/** auth-js with no signal and a token that has run out. */
const cannotRenew = () => ({ data: { session: null }, error: { name: "AuthRetryableFetchError", message: "Network request failed" } });

const store = () => useDataStore.getState();
const queue = () => useOfflineQueueStore.getState();
const call = (extra: Record<string, unknown> = {}) => ({
  client_id: SAM, type: "call" as const, description: "Asked about the roof", activity_date: "2026-12-19T13:00:00.000Z", ...extra,
});
const newClient = (name: string) => ({ name, status: "boarding", tags: [] });
const receipt = {
  id: "00000000-0000-4000-8000-0000000000e1", vendor: "Irving", expense_date: "2026-12-19", total_amount: 64.4, tax_amount: 8.4,
  subtotal: 56, currency: "CAD", category_key: null, notes: null, receipt_path: "u/1.jpg", ocr_confidence: 0.9, ocr_raw: { vendor: "Irving" },
};

beforeEach(() => {
  mem.clear();
  net.getUser.mockReset();
  net.getUser.mockImplementation(async () => { throw new TypeError("Network request failed"); });
  net.getSession.mockReset();
  net.getSession.mockImplementation(async () => online());
  rememberSignedInUser(USER);
  useOfflineQueueStore.setState({ queue: [], failed: [], pendingCount: 0, failedCount: 0, _processing: false });
  useToastStore.setState({ message: null } as never);
  useDataStore.setState({
    fetchAll: vi.fn(async () => {}), fetchReceipts: vi.fn(async () => {}),
    clients: [], transactions: [], receipts: [], recentActivityDates: [], clientActivities: {}, _clientActivitiesFetchedAt: {},
  });
});
afterEach(() => { vi.useRealTimers(); });

describe("who is saving", () => {
  it("is read from the phone, not asked of the server", async () => {
    await expect(whoIsWriting()).resolves.toEqual({ userId: USER, offline: false });
    expect(net.getUser).not.toHaveBeenCalled();
  });

  it("is the last one signed in when the sign-in can't be renewed for lack of signal", async () => {
    net.getSession.mockImplementation(async () => cannotRenew());
    await expect(whoIsWriting()).resolves.toEqual({ userId: USER, offline: true });
  });

  it("doesn't wait out a renewal that hangs", async () => {
    vi.useFakeTimers();
    net.getSession.mockImplementation(() => new Promise(() => {}));
    const asked = whoIsWriting();
    await vi.advanceTimersByTimeAsync(SESSION_WAIT_MS);
    await expect(asked).resolves.toEqual({ userId: USER, offline: true });
  });

  it("is nobody after signing out, or when the sign-in was refused", async () => {
    net.getSession.mockImplementation(async () => ({ data: { session: null }, error: null }));
    await expect(whoIsWriting()).resolves.toEqual({ userId: null, offline: false });
    rememberSignedInUser(null);
    net.getSession.mockImplementation(async () => cannotRenew());
    await expect(whoIsWriting()).resolves.toEqual({ userId: null, offline: true });
  });
});

describe("with no connection", () => {
  it("a call, a client, a deal and a receipt are each kept, and each is saved once when it's back", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ALL });
    net.db = db;
    net.getSession.mockImplementation(async () => cannotRenew());

    await expect(store().addActivity(call())).resolves.toBe(true);
    await expect(store().addClient(newClient("Dana Whitfield") as never)).resolves.toBe(true);
    await expect(store().addTransaction({ date: "2026-12-19", address: "7 Birch Lane", client_name: "Pat Roy", sale_price: 450000, commission_pct: 0.025, side: "buyer", status: "closed" } as never)).resolves.toBe(true);
    await expect(store().addReceipt(receipt)).resolves.toBe(true);
    expect(queue().queue.map((m) => m.type)).toEqual(["addActivity", "addClient", "addTransaction", "addReceipt"]);
    expect(queue().queue.every((m) => typeof m.payload.id === "string" && m.userId === USER)).toBe(true);
    expect(store().receipts[0]).toMatchObject({ id: receipt.id, vendor: "Irving" });
    expect(store().receipts[0]).not.toHaveProperty("ocr_raw");

    options.offline = [];
    net.getSession.mockImplementation(async () => online());
    await expect(queue().processQueue()).resolves.toBe(4);
    expect(queue().queue).toEqual([]);
    expect(tables.contact_activities).toHaveLength(1);
    expect(tables.clients.map((c) => c.name)).toEqual(["Sam Lee", "Dana Whitfield"]);
    expect(tables.transactions).toHaveLength(1);
    expect(tables.receipt_expenses).toMatchObject([{ id: receipt.id, user_id: USER, total_amount: 64.4 }]);
  });

  it("trying again and again never uses up a save's tries", async () => {
    const { db } = fakeDb(seed(), { offline: ALL });
    net.db = db;
    await store().addActivity(call());
    for (let i = 0; i < 25; i++) await queue().processQueue();
    expect(queue().failed).toEqual([]);
    expect(queue().queue).toMatchObject([{ retryCount: 0 }]);
  });

  it("a call logged on a client added offline waits for them, and lands on them", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ["clients"] });
    net.db = db;
    await store().addClient(newClient("Dana Whitfield") as never);
    const id = store().clients[0].id;
    await expect(store().addActivity(call({ client_id: id }))).resolves.toBe(true);
    expect(tables.contact_activities ?? []).toEqual([]);

    options.offline = [];
    await queue().processQueue();
    expect(tables.clients.at(-1)).toMatchObject({ id, name: "Dana Whitfield" });
    expect(tables.contact_activities).toMatchObject([{ client_id: id }]);
  });

  it("a client added offline who was already on file takes their logged call with them", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ALL, unique: { clients: ["user_id", "name_search"] } });
    net.db = db;
    await store().addClient(newClient("Dana Whitfield") as never);
    await store().addActivity(call({ client_id: store().clients[0].id }));
    tables.clients.push({ id: DANA, user_id: USER, name: "Dana Whitfield", name_search: "dana whitfield", archived_at: null });

    options.offline = [];
    await queue().processQueue();
    expect(queue().queue).toEqual([]);
    expect(tables.clients.filter((c) => c.name === "Dana Whitfield")).toHaveLength(1);
    expect(tables.contact_activities).toMatchObject([{ client_id: DANA }]);
  });

  it("an edit says it didn't save, and isn't dropped without a word", async () => {
    net.getSession.mockImplementation(async () => cannotRenew());
    await expect(store().updateClient(SAM, { name: "Sam Leigh" })).resolves.toBe(false);
    expect(useToastStore.getState().message).toBeTruthy();
  });
});

describe("a save the database took, with the reply lost", () => {
  it("is not saved a second time", async () => {
    const { db, tables, options } = fakeDb(seed(), { lostReplies: ["contact_activities", "receipt_expenses"] });
    net.db = db;
    await expect(store().addActivity(call())).resolves.toBe(true);
    await expect(store().addReceipt(receipt)).resolves.toBe(true);
    options.lostReplies = [];
    await queue().processQueue();
    expect(queue().queue).toEqual([]);
    expect(tables.contact_activities).toHaveLength(1);
    expect(tables.receipt_expenses).toHaveLength(1);
  });

  it("a save that hangs is kept after 8 seconds", async () => {
    vi.useFakeTimers();
    net.db = { from: () => ({ insert: () => new Promise(() => {}) }) };
    const saving = store().addActivity(call());
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(saving).resolves.toBe(true);
    expect(queue().queue).toHaveLength(1);
  });
});

describe("a save the database refuses", () => {
  it("is reported as not saved, and the form can stay open", async () => {
    const { db } = fakeDb(seed(), { fail: { contact_activities: { code: "23514", message: "check" }, receipt_expenses: { code: "22007", message: "bad date" } } });
    net.db = db;
    await expect(store().addActivity(call())).resolves.toBe(false);
    await expect(store().addReceipt(receipt)).resolves.toBe(false);
    expect(queue().queue).toEqual([]);
    expect(store().receipts).toEqual([]);
  });

  it("while waiting in the queue ends up on the failed list, where it can be sent again", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ["contact_activities"] });
    net.db = db;
    await store().addActivity(call());
    options.offline = [];
    options.fail = { contact_activities: { code: "23514", message: "check" } };
    for (let i = 0; i < 10; i++) await queue().processQueue();
    expect(queue().queue).toEqual([]);
    expect(queue().failed).toHaveLength(1);
    expect(describeSave(queue().failed[0])).toContain("Asked about the roof");

    options.fail = {};
    await expect(queue().retryAllFailed()).resolves.toBe(1);
    expect(queue().failed).toEqual([]);
    expect(tables.contact_activities).toHaveLength(1);
  });
});

describe("what is waiting", () => {
  it("is never sent as someone else who signs in on this phone", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ALL });
    net.db = db;
    await store().addActivity(call());
    options.offline = [];
    net.getSession.mockImplementation(async () => ({ data: { session: { access_token: "t", user: { id: "someone-else" } } }, error: null }));
    await expect(queue().processQueue()).resolves.toBe(0);
    expect(tables.contact_activities ?? []).toEqual([]);
    expect(queue().queue).toHaveLength(1);
  });

  it("from before this build gets a row id when it is restored, the same one each time", () => {
    useOfflineQueueStore.setState({ queue: [] });
    queue().enqueue("addActivity", { client_id: SAM, type: "call" });
    const key = [...mem.keys()].find((k) => String(mem.get(k)).includes("addActivity"))!;
    const saved = JSON.parse(String(mem.get(key)));
    delete saved[0].payload.id;
    mem.set(key, JSON.stringify(saved));
    useOfflineQueueStore.setState({ queue: [] });
    queue().hydrate();
    const id = queue().queue[0].payload.id;
    expect(typeof id).toBe("string");
    useOfflineQueueStore.setState({ queue: [] });
    queue().hydrate();
    expect(queue().queue[0].payload.id).toBe(id);
  });
});

describe("the red number on Clients", () => {
  it("counts a new lead nobody has contacted once", () => {
    useDataStore.setState({ clients: [
      { id: "a", status: "boarding", last_contact_at: null },
      { id: "b", status: "in_flight", last_contact_at: "2026-01-01T12:00:00.000Z" },
      { id: "c", status: "cruising", last_contact_at: null },
    ] as never });
    expect(store().smartListCounts()).toMatchObject({ overdueFollowups: 2, uncontactedLeads: 1, needFollowUp: 2 });
  });
});
