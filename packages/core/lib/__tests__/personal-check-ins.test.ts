import { describe, expect, it } from "vitest";
import type { DismissalRow } from "../suggestion-dismissals";
import { CHECK_INS_PER_DAY, CHECK_IN_TYPE, checkInReason, coupleName, personalCheckIns, type CheckInPerson } from "../personal-check-ins";

const now = new Date("2026-12-22T15:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();
const person = (id: string, days: number | null, over: Partial<CheckInPerson> = {}): CheckInPerson => ({
  id, name: `Person ${id}`, personal_circle: "friend", last_contact_at: days === null ? null : daysAgo(days), archived_at: null, ...over,
});
const dismissal = (over: Partial<DismissalRow>): DismissalRow => ({
  client_id: "a", opportunity_type: CHECK_IN_TYPE, trigger_date: "2026-12-01", kind: "skip", until: null, dismissed_at: daysAgo(1), ...over,
});
const ids = (people: CheckInPerson[], dismissals: DismissalRow[] = [], more = {}) =>
  personalCheckIns(people, { now, dismissals, ...more }).map((c) => c.client_id);

describe("personalCheckIns", () => {
  it("is once a quarter for family and friends alike", () => {
    expect(ids([person("a", 89), person("b", 89, { personal_circle: "family" })])).toEqual([]);
    expect(ids([person("a", 90), person("b", 91, { personal_circle: "family" })])).toEqual(["b", "a"]);
  });

  it("leaves out clients, the unsorted and archived people", () => {
    expect(ids([person("a", 400, { personal_circle: null }), person("b", 400, { archived_at: daysAgo(3) })])).toEqual([]);
  });

  it("lists two a day at most, longest first, those never contacted last", () => {
    const people = [person("none", null), person("a", 100), person("b", 300), person("c", 200)];
    expect(ids(people)).toEqual(["b", "c"]);
    expect(ids([person("none", null), person("a", 100)])).toEqual(["a", "none"]);
  });

  it("doesn't bring up a third name once today's two are handled", () => {
    const people = [person("a", 0), person("b", 300), person("c", 200), person("d", 150)];
    expect(ids(people)).toEqual(["b"]);
    expect(ids(people, [dismissal({ client_id: "c", dismissed_at: now.toISOString() })])).toEqual([]);
    expect(CHECK_INS_PER_DAY).toBe(2);
  });

  it("holds the slot of someone put on Later today", () => {
    const until = new Date(now.getTime() + 3_600_000).toISOString();
    const held = dismissal({ client_id: "b", opportunity_type: "", kind: "later", until, dismissed_at: now.toISOString() });
    expect(ids([person("b", 300), person("c", 200), person("d", 150)], [held])).toEqual(["c"]);
  });

  it("takes a skip as this quarter's check-in, and only a check-in's skip", () => {
    expect(ids([person("a", 200)], [dismissal({ dismissed_at: daysAgo(30) })])).toEqual([]);
    expect(ids([person("a", 200)], [dismissal({ dismissed_at: daysAgo(90) })])).toEqual(["a"]);
    expect(ids([person("a", 200)], [dismissal({ opportunity_type: "birthday", dismissed_at: daysAgo(30) })])).toEqual(["a"]);
  });

  it("respects a Stop until it ends", () => {
    const stop = (until: string) => dismissal({ kind: "stop", opportunity_type: "", until, dismissed_at: daysAgo(100) });
    expect(ids([person("a", 200)], [stop(new Date(now.getTime() + 86_400_000).toISOString())])).toEqual([]);
    expect(ids([person("a", 200)], [stop(daysAgo(1))])).toEqual(["a"]);
  });

  it("counts a message sent since the last logged contact, and skips people on another list", () => {
    expect(ids([person("a", 200)], [], { lastSentAt: new Map([["a", daysAgo(10)]]) })).toEqual([]);
    expect(ids([person("a", 200)], [], { exclude: new Set(["a"]) })).toEqual([]);
  });

  it("files each check-in under the day it came due", () => {
    const [c] = personalCheckIns([person("a", 100)], { now, dismissals: [] });
    expect(c).toMatchObject({ circle: "friend", last_contact_on: "2026-09-13", trigger_date: "2026-12-12" });
    expect(personalCheckIns([person("a", null)], { now, dismissals: [] })[0].trigger_date).toBe("2026-12-22");
  });
});

it("never lists someone who is just known", () => {
  expect(ids([person("a", 400, { personal_circle: "acquaintance" })])).toEqual([]);
});

describe("one hello per couple", () => {
  const couples = [["a", "b"]] as const;
  const pair = (daysA: number | null, daysB: number | null, over: Partial<CheckInPerson> = {}, overB: Partial<CheckInPerson> = {}) =>
    [person("a", daysA, { name: "Ann Example", ...over }), person("b", daysB, { name: "Bob Example", ...overB })];

  it("lists them once, by both names, leaving the day's second name to someone else", () => {
    const list = personalCheckIns([...pair(200, 300), person("c", 100)], { now, dismissals: [], couples });
    expect(list.map((c) => [c.client_id, c.client_name, c.person_name])).toEqual([
      ["a", "Ann and Bob Example", "Ann Example"],
      ["c", "Person c", "Person c"],
    ]);
  });

  it("counts contact with either one for both", () => {
    expect(ids(pair(400, 30), [], { couples })).toEqual([]);
    expect(ids(pair(400, 30), [])).toEqual(["a"]);
    expect(personalCheckIns(pair(null, 100), { now, dismissals: [], couples })[0]).toMatchObject({ client_id: "b", last_contact_on: "2026-09-13" });
  });

  it("takes one of today's two names when either was contacted today", () => {
    expect(ids([...pair(0, 400), person("c", 300), person("d", 200)], [], { couples })).toEqual(["c"]);
  });

  it("holds both on a Skip, a Stop or another of today's lists for either", () => {
    const stop = dismissal({ client_id: "b", kind: "stop", opportunity_type: "", until: new Date(now.getTime() + 86_400_000).toISOString() });
    expect(ids(pair(400, 400), [stop], { couples })).toEqual([]);
    expect(ids(pair(400, 400), [dismissal({ client_id: "b", dismissed_at: daysAgo(30) })], { couples })).toEqual([]);
    expect(ids(pair(400, 400), [], { couples, exclude: new Set(["b"]) })).toEqual([]);
  });

  it("goes to the one who can be texted", () => {
    expect(ids(pair(100, 400, {}, { can_text: true }), [], { couples })).toEqual(["b"]);
  });

  it("needs both to be family or friends, and is family when either is", () => {
    expect(ids(pair(400, 10, {}, { personal_circle: null }), [], { couples })).toEqual(["a"]);
    expect(ids(pair(400, 10, {}, { archived_at: daysAgo(1) }), [], { couples })).toEqual(["a"]);
    expect(personalCheckIns(pair(400, 300, {}, { personal_circle: "family" }), { now, dismissals: [], couples })[0].circle).toBe("family");
  });

  it("names them the way people do", () => {
    expect(coupleName("Ann Example", "Bob Example")).toBe("Ann and Bob Example");
    expect(coupleName("Ann Example", "Bob Sample")).toBe("Ann Example and Bob Sample");
    expect(coupleName("Ann", "Bob")).toBe("Ann and Bob");
  });
});

describe("checkInReason", () => {
  it("says how long it has been, from the record", () => {
    expect(checkInReason({ last_contact_on: "2026-08-22" }, "2026-12-22")).toBe("4 months since you were last in touch.");
    expect(checkInReason({ last_contact_on: null }, "2026-12-22")).toBe("No contact logged yet.");
  });
});
