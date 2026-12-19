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
import { blankPotentialDeal, potentialDealFields, type PotentialDealForm } from "@agent-runway/core/lib/potential-deal";
import type { OpportunityType } from "@agent-runway/core/types/database";
import { withWaitingClients, withWaitingRows, withWaitingStages, type WaitingSave } from "../waiting-saves";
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
const ALL = ["clients", "contact_activities", "receipt_expenses", "transactions", "pipeline_deals", "client_memory_profiles", "contact_tasks", "listing_appointments", "referral_opportunities"];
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
const potential = (kind: OpportunityType, form: Partial<PotentialDealForm>) => {
  const out = potentialDealFields(kind, { ...blankPotentialDeal(kind, "2026-12-19"), ...form }, "2026-12-19");
  if (!out.ok) throw new Error(out.problem);
  return out.fields;
};
const todo = (extra: Record<string, unknown> = {}) => ({ title: "Order the sign", due_date: "2026-12-20", client_id: null, priority: "normal" as const, ...extra });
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
    clients: [], transactions: [], receipts: [], pipeline: [], listings: [], referrals: [], tasks: [], nextTask: null, schedule: [], recentActivityDates: [], clientActivities: {}, _clientActivitiesFetchedAt: {},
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

  it("each kind of potential deal and a to-do are kept, shown, counted, and saved once when it's back", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ALL });
    net.db = db;
    const sam = { id: SAM, name: "Sam Lee" };
    await expect(store().addPotentialDeal("listing_appointment", potential("listing_appointment", { address: "1 Elm St", price: "400,000" }))).resolves.toBe(true);
    await expect(store().addPotentialDeal("buyer_prospect", potential("buyer_prospect", { client: sam, price: "300,000" }))).resolves.toBe(true);
    await expect(store().addPotentialDeal("referral", potential("referral", { referredName: "Pat Roy", referrer: sam }))).resolves.toBe(true);
    await expect(store().addTask(todo())).resolves.toBe(true);
    expect(queue().queue.map((m) => describeSave(m).includes("undefined"))).toEqual([false, false, false, false]);
    expect(store().listings).toMatchObject([{ property_address: "1 Elm St" }]);
    expect(store().pipeline).toMatchObject([{ client_name: "Sam Lee", stage: "lead" }]);
    expect(store().referrals).toMatchObject([{ referred_person_name: "Pat Roy" }]);
    expect([store().pipelineCount(), store().pipelineValue()]).toEqual([3, 700000]);
    expect(store().nextTask).toMatchObject({ title: "Order the sign", completed_at: null });

    options.offline = [];
    await expect(queue().processQueue()).resolves.toBe(4);
    expect(tables.listing_appointments).toMatchObject([{ id: store().listings[0].id, user_id: USER, status: "scheduled", close_odds_pct: 0.4 }]);
    expect(tables.pipeline_deals).toMatchObject([{ id: store().pipeline[0].id, user_id: USER, side: "buyer", stage: "lead", client_id: SAM, address: "" }]);
    expect(tables.referral_opportunities).toMatchObject([{ id: store().referrals[0].id, user_id: USER, status: "open", referrer_client_id: SAM }]);
    expect(tables.contact_tasks).toMatchObject([{ id: store().tasks[0].id, user_id: USER, due_date: "2026-12-20" }]);
  });

  it("what was added for a client added offline follows them to the one already on file", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ALL, unique: { clients: ["user_id", "name_search"] } });
    net.db = db;
    await store().addClient(newClient("Dana Whitfield") as never);
    const dana = { id: store().clients[0].id, name: "Dana Whitfield" };
    await store().addPotentialDeal("buyer_prospect", potential("buyer_prospect", { client: dana }));
    await store().addPotentialDeal("referral", potential("referral", { referredName: "Pat Roy", referrer: dana }));
    await store().addTask(todo({ client_id: dana.id }));
    tables.clients.push({ id: DANA, user_id: USER, name: "Dana Whitfield-Roy", name_search: "dana whitfield", archived_at: null });

    options.offline = [];
    await queue().processQueue();
    expect(queue().queue).toEqual([]);
    expect(tables.pipeline_deals).toMatchObject([{ client_id: DANA, client_name: "Dana Whitfield-Roy" }]);
    expect(tables.referral_opportunities).toMatchObject([{ referrer_client_id: DANA, referrer_name: "Dana Whitfield-Roy" }]);
    expect(tables.contact_tasks).toMatchObject([{ client_id: DANA }]);
    expect(tables.contact_tasks[0]).not.toHaveProperty("client_name");
  });

  it("a potential deal or to-do still waiting can't be changed until it is sent", async () => {
    const { db } = fakeDb(seed(), { offline: ALL });
    net.db = db;
    await store().addPotentialDeal("buyer_prospect", potential("buyer_prospect", { client: { id: SAM, name: "Sam Lee" } }));
    await store().addTask(todo());
    await expect(store().advancePipelineStage(store().pipeline[0].id, "showing")).resolves.toBe(false);
    await expect(store().markPipelineDealLost(store().pipeline[0].id, "other" as never, "x")).resolves.toBe(false);
    await expect(store().markTaskDone(store().tasks[0])).resolves.toBe(false);
    expect(store().tasks).toHaveLength(1);
    expect(useToastStore.getState().message).toBe("saves.notSentYet");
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

describe("a new potential deal or to-do", () => {
  it("is not saved twice when the reply is lost", async () => {
    const { db, tables, options } = fakeDb(seed(), { lostReplies: ["listing_appointments", "contact_tasks"] });
    net.db = db;
    await store().addPotentialDeal("listing_appointment", potential("listing_appointment", { address: "1 Elm St" }));
    await store().addTask(todo());
    options.lostReplies = [];
    await queue().processQueue();
    expect(queue().queue).toEqual([]);
    expect(queue().failed).toEqual([]);
    expect(tables.listing_appointments).toHaveLength(1);
    expect(tables.contact_tasks).toHaveLength(1);
  });

  it("comes off the list when the database refuses it, and the form stays open", async () => {
    const refused = { code: "23514", message: "check" };
    net.db = fakeDb(seed(), { fail: { listing_appointments: refused, contact_tasks: refused } }).db;
    await expect(store().addPotentialDeal("listing_appointment", potential("listing_appointment", { address: "1 Elm St" }))).resolves.toBe(false);
    await expect(store().addTask(todo())).resolves.toBe(false);
    expect([store().listings, store().tasks, queue().queue]).toEqual([[], [], []]);
    expect(store().nextTask).toBeNull();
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

describe("a list read while something waits", () => {
  const CLOSED = { date: "2026-12-19", address: "7 Birch Lane", client_name: "Pat Roy", sale_price: 450000, commission_pct: 0.025, side: "buyer", status: "closed" };
  const saved = (m: Partial<WaitingSave>): WaitingSave => ({ type: "addActivity", payload: {}, userId: USER, createdAt: 1, ...m });

  it("keeps the waiting receipt on screen, once, and only for the one who saved it", async () => {
    const { db, options } = fakeDb(seed(), { offline: ["receipt_expenses"] });
    net.db = db;
    await store().addReceipt(receipt);
    options.offline = [];
    const { queue: q } = queue();
    expect(withWaitingRows([], q, USER, "addReceipt")).toMatchObject([{ id: receipt.id, vendor: "Irving" }]);
    expect(withWaitingRows([], q, USER, "addReceipt")[0]).not.toHaveProperty("ocr_raw");
    expect(withWaitingRows([{ id: receipt.id }], q, USER, "addReceipt")).toEqual([{ id: receipt.id }]);
    expect(withWaitingRows([], q, "someone-else", "addReceipt")).toEqual([]);
  });

  it("counts a waiting call as the client's last contact, but not a waiting note", () => {
    const sam = { id: SAM, last_contact_at: "2026-12-01T12:00:00.000Z" };
    const at = "2026-12-19T13:00:00.000Z";
    const log = (type: string) => [saved({ payload: { id: "a1", client_id: SAM, type, activity_date: at } })];
    expect(withWaitingClients([sam], log("call"), USER)[0].last_contact_at).toBe(at);
    expect(withWaitingClients([sam], log("note"), USER)[0]).toBe(sam);
  });

  it("shows a waiting stage move, unless the potential deal has moved on since", () => {
    const move = (fromStage: string, newStage: string) => saved({ type: "advanceStage", payload: { dealId: "d1", fromStage, newStage } });
    const moves = [move("lead", "offer"), move("offer", "conditional")];
    expect(withWaitingStages([{ id: "d1", stage: "lead" }], moves, USER)[0].stage).toBe("conditional");
    expect(withWaitingStages([{ id: "d1", stage: "firm" }], moves, USER)[0].stage).toBe("firm");
  });

  it("a waiting deal is sent before it is removed, so it can't come back", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ["transactions"] });
    net.db = db;
    await store().addTransaction(CLOSED as never);
    const { id } = store().transactions[0];
    await expect(store().deleteTransaction(id)).resolves.toBe(false);
    expect(store().transactions).toHaveLength(1);

    options.offline = [];
    await expect(store().deleteTransaction(id)).resolves.toBe(true);
    expect(tables.transactions).toEqual([]);
    expect(queue().queue).toEqual([]);
  });

  it("a change to a waiting client reaches the saved row", async () => {
    const { db, tables, options } = fakeDb(seed(), { offline: ["clients"] });
    net.db = db;
    await store().addClient(newClient("Dana Whitfield") as never);
    const { id } = store().clients[0];
    options.offline = [];
    await expect(store().updateClient(id, { phone: "506-555-0143" })).resolves.toBe(true);
    expect(tables.clients.find((c) => c.id === id)).toMatchObject({ name: "Dana Whitfield", phone: "506-555-0143" });
  });
});

describe("an open profile", () => {
  it("counts a logged call as the last contact at once, but not a note", async () => {
    net.db = fakeDb(seed(), { offline: ALL }).db as never;
    useDataStore.setState({ clients: [{ id: SAM, name: "Sam Lee", last_contact_at: null }] as never });
    await store().addActivity(call({ type: "note" }) as never);
    expect(store().clients[0].last_contact_at).toBeNull();
    await store().addActivity(call());
    expect(store().clients[0].last_contact_at).toBe("2026-12-19T13:00:00.000Z");
    // Logged later for an earlier day: the newer contact stands.
    await store().addActivity(call({ activity_date: "2026-12-01T13:00:00.000Z" }));
    expect(store().clients[0].last_contact_at).toBe("2026-12-19T13:00:00.000Z");
  });

  it("with no signal shows the call just logged, and one waiting from before a restart", async () => {
    net.db = fakeDb(seed(), { offline: ALL }).db as never;
    net.getSession.mockImplementation(async () => cannotRenew());
    await expect(store().addActivity(call())).resolves.toBe(true);
    useDataStore.setState({ clientActivities: {} });
    // False: their past activity wasn't read, so the screen can say so.
    await expect(store().fetchClientActivities(SAM)).resolves.toBe(false);
    expect(store().clientActivities[SAM]).toMatchObject([{ type: "call", description: "Asked about the roof" }]);
    // Not marked as read, so it is asked for once there is a connection.
    expect(store()._clientActivitiesFetchedAt[SAM] || 0).toBe(0);
    expect(net.getUser).not.toHaveBeenCalled();
  });
});

describe("an open profile on a bad connection", () => {
  it("shows what was just logged without waiting for the read to give up", async () => {
    net.db = fakeDb(seed(), { offline: ALL }).db;
    await store().addActivity(call());
    useDataStore.setState({ clientActivities: {} });
    // A read that never answers.
    const never: Record<string, unknown> = new Proxy({}, { get: (_t, k) => (k === "then" ? () => {} : () => never) });
    net.db = { from: () => never };
    void store().fetchClientActivities(SAM);
    await vi.waitFor(() => expect(store().clientActivities[SAM]).toMatchObject([{ description: "Asked about the roof" }]));
  });
});

describe("a waiting stage move", () => {
  const deal = { id: "d1", user_id: USER, stage: "lead" };

  it("is sent when the connection is back", async () => {
    const { db, tables, options } = fakeDb({ pipeline_deals: [deal] }, { offline: ["pipeline_deals"] });
    net.db = db;
    useDataStore.setState({ pipeline: [deal] as never });
    await expect(store().advancePipelineStage("d1", "offer")).resolves.toBe(true);
    options.offline = [];
    await queue().processQueue();
    expect(tables.pipeline_deals[0].stage).toBe("offer");
  });

  it("never undoes a later one, made here or on the web", async () => {
    const { db, tables, options } = fakeDb({ pipeline_deals: [deal] }, { offline: ["pipeline_deals"] });
    net.db = db;
    useDataStore.setState({ pipeline: [deal] as never });
    await store().advancePipelineStage("d1", "offer");
    tables.pipeline_deals[0].stage = "closed";
    options.offline = [];
    await queue().processQueue();
    expect(tables.pipeline_deals[0].stage).toBe("closed");

    // Moved on, then back to where it started: the old move must not fire.
    tables.pipeline_deals[0].stage = "lead";
    useDataStore.setState({ pipeline: [deal] as never });
    options.offline = ["pipeline_deals"];
    await store().advancePipelineStage("d1", "offer");
    options.offline = [];
    await store().advancePipelineStage("d1", "lead");
    expect(queue().queue).toEqual([]);
    expect(tables.pipeline_deals[0].stage).toBe("lead");
  });

  it("that hangs is kept after 8 seconds", async () => {
    vi.useFakeTimers();
    const hang: Record<string, unknown> = { then: () => {} };
    hang.eq = () => hang;
    net.db = { from: () => ({ update: () => hang }) };
    useDataStore.setState({ pipeline: [deal] as never });
    const moving = store().advancePipelineStage("d1", "offer");
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(moving).resolves.toBe(true);
    expect(queue().queue).toMatchObject([{ type: "advanceStage", payload: { fromStage: "lead", newStage: "offer" } }]);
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
