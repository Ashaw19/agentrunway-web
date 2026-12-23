/**
 * Sorting people as family, friends and clients (lib/crm/people-groups.ts):
 * who counts as having a deal, what a sort saves, and which waiting messages
 * it clears. Synthetic rows only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOutreachThatDoesntFit, dealClientIds, labelPeople, saveFamilyLastNames } from "../people-groups";
import { fakeSupabase, type Row } from "@/lib/ai/__tests__/helpers/fake-supabase";

const USER = "user-1";
const person = (id: string, name: string, over: Row = {}): Row => ({
  id, user_id: USER, name, last_name: null, status: "cruising", personal_circle: null, is_client: false, archived_at: null, ...over,
});
const waiting = (id: string, client_id: string, opportunity_type: string, labels: Row, over: Row = {}): Row => ({
  id, user_id: USER, client_id, opportunity_type, status: "ready", final_body: null, context: { outreach_score: 60 },
  clients: { status: "cruising", personal_circle: null, is_client: false, ...labels }, ...over,
});

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const skipped = (queries: { op: string; table: string; filters: { op: string; column: string; value: unknown }[] }[]) =>
  queries.filter((q) => q.table === "outreach_queue" && q.op === "update").flatMap((q) => q.filters.find((f) => f.op === "in" && f.column === "id")?.value as string[]);

describe("dealClientIds", () => {
  it("counts a deal, a co-buyer and a potential deal, never a collapsed or lost one", async () => {
    const { client } = fakeSupabase({
      client_records: [
        { id: "r1", user_id: USER, client_id: "own", condition_status: "firmed" },
        { id: "r2", user_id: USER, client_id: "collapsed", condition_status: "collapsed" },
      ],
      client_record_co_parties: [{ id: "x1", user_id: USER, co_client_id: "co-buyer" }],
      pipeline_deals: [{ id: "p1", user_id: USER, client_id: "open", stage: "offer" }, { id: "p2", user_id: USER, client_id: "lost", stage: "lost" }],
      listing_appointments: [{ id: "l1", user_id: USER, client_id: "seller", status: "scheduled" }],
    });
    expect([...await dealClientIds(client, USER)].sort()).toEqual(["co-buyer", "open", "own", "seller"]);
  });
});

describe("clearOutreachThatDoesntFit", () => {
  it("clears a welcome waiting for a friend, and leaves a client's, an edited one and one the agent asked for", async () => {
    const rows = [
      waiting("friend", "a", "new_client_welcome", { personal_circle: "friend" }),
      waiting("unsorted", "b", "new_client_welcome", {}),
      waiting("client", "c", "new_client_welcome", { is_client: true }),
      waiting("has-deal", "d", "new_client_welcome", {}),
      waiting("edited", "e", "new_client_welcome", { personal_circle: "friend" }, { final_body: "Mine" }),
      waiting("asked-for", "f", "new_client_welcome", { personal_circle: "friend" }, { context: {} }),
      waiting("birthday", "g", "birthday", { personal_circle: "family" }),
    ];
    const { client, queries } = fakeSupabase({ outreach_queue: rows });
    expect(await clearOutreachThatDoesntFit(client, USER, new Set(["d"]))).toBe(2);
    expect(skipped(queries)).toEqual(["friend", "unsorted"]);
  });

  it("clears everything the app wrote for someone who is just known", async () => {
    const known = { personal_circle: "acquaintance" };
    const { client, queries } = fakeSupabase({
      outreach_queue: [waiting("season", "a", "seasonal_spring", known), waiting("mine", "a", "birthday", known, { final_body: "Hi" }), waiting("now-client", "b", "seasonal_spring", known)],
    });
    expect(await clearOutreachThatDoesntFit(client, USER, new Set(["b"]))).toBe(1);
    expect(skipped(queries)).toEqual(["season"]);
  });
});

describe("labelPeople", () => {
  it("changes only the label named, for this user's people", async () => {
    const { client, writes, queries } = fakeSupabase({ clients: [person("a", "Ann Example")] });
    expect((await labelPeople(client, USER, ["a"], { is_client: true })).ok).toBe(true);
    expect(writes[0].payload).toEqual({ is_client: true, updated_at: expect.any(String) });
    expect(queries[0].filters).toContainEqual({ op: "eq", column: "user_id", value: USER });
  });

  it("sets both labels in one save: a friend who is also a client", async () => {
    const { client, writes } = fakeSupabase({ clients: [person("a", "Ann Example")] });
    await labelPeople(client, USER, ["a"], { personal_circle: "friend", is_client: true });
    expect(writes[0].payload).toMatchObject({ personal_circle: "friend", is_client: true });
  });

  it("says so when it can't save", async () => {
    const { client } = fakeSupabase({}, { writeError: () => ({ message: "no" }) });
    expect(await labelPeople(client, USER, ["a"], { is_client: true })).toEqual({ ok: false, message: "Not saved. Try again." });
  });
});

describe("saveFamilyLastNames", () => {
  it("labels everyone with the name who has no label, and never changes a friend", async () => {
    const { client, queries } = fakeSupabase({
      user_settings: [{ user_id: USER }],
      clients: [person("a", "Ann Example"), person("b", "Bea Exampleson"), person("c", "Cal Example", { personal_circle: "friend" }), person("d", "Dee", { last_name: "example" })],
    });
    const res = await saveFamilyLastNames(client, USER, [" Example ", "example"]);
    expect(res).toMatchObject({ ok: true, names: ["Example"] });
    const label = queries.find((q) => q.table === "clients" && q.op === "update");
    expect(label?.payload).toMatchObject({ personal_circle: "family" });
    expect(label?.filters).toContainEqual({ op: "in", column: "id", value: ["a", "d"] });
  });
});
