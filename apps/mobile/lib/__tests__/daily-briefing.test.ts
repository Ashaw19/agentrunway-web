/** The Next up card's number is what the briefing screen shows (2026-12-22: it said 9 over one line). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MorningList } from "@agent-runway/core/lib/morning-list-types";
import { briefingFor, briefingItemCount, toBriefing, type SavedBriefing } from "../daily-briefing";

const TODAY = "2026-12-22";
const saved = (over: Partial<SavedBriefing["briefing"]> = {}, day = TODAY): SavedBriefing =>
  ({ day, briefing: { greeting: "Good morning.", priorities: [], alerts: [], ...over } });
const questions = (n: number) => ({ questions: Array.from({ length: n }, () => ({})) as MorningList["questions"] });

describe("briefingItemCount", () => {
  it("one line in the briefing is 1 on the card", () => {
    expect(briefingItemCount(saved({ priorities: ["Call Pat Lee: their birthday is tomorrow."] }), questions(0), TODAY)).toBe(1);
  });
  it("adds alerts and the questions waiting for an answer", () => {
    expect(briefingItemCount(saved({ priorities: ["a"], alerts: ["b"] }), questions(2), TODAY)).toBe(4);
  });
  it("is 0 with nothing on record, so there is no card", () => {
    expect(briefingItemCount(saved(), questions(0), TODAY)).toBe(0);
    expect(briefingItemCount(null, null, TODAY)).toBe(0);
  });
  it("never counts yesterday's briefing", () => {
    const old = saved({ priorities: ["a", "b"] }, "2026-12-21");
    expect(briefingItemCount(old, null, TODAY)).toBe(0);
    expect(briefingFor(old, TODAY)).toBeNull();
  });
});

describe("toBriefing", () => {
  it("reads the route's body, and survives a missing or odd list", () => {
    expect(toBriefing({ briefing: { greeting: "Hi", priorities: ["a", 3], encouragement: "" } })).toEqual({ greeting: "Hi", priorities: ["a"], alerts: [] });
    expect(toBriefing({ error: "x" })).toBeNull();
    expect(toBriefing(null)).toBeNull();
  });
});

it("the dashboard card and the briefing screen read the same briefing", () => {
  const read = (p: string) => readFileSync(join(__dirname, "..", "..", p), "utf8");
  expect(read("app/(app)/(tabs)/index.tsx")).toContain("briefingCount: briefingItemCount(dailyBriefing, morningList, clock.today)");
  expect(read("app/(app)/profile/briefing.tsx")).toContain("briefingFor(dailyBriefing, ");
});
