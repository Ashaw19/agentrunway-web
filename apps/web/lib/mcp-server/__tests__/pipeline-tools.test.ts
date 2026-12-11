/**
 * The Connector's pipeline tools (get_pipeline, get_pipeline_forecast): every
 * row is a potential deal, never a deal (Andrew, 2026-12-11), and coverage is
 * measured against the goal of the year each potential deal is expected to
 * close. Real handlers, in-memory data, made-up names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, fakeSupabase, loadTools, type Row } from "./tool-harness";

const USER = "user-under-test";
const OTHER = "someone-else";
const DEC_11 = new Date("2026-12-11T15:00:00Z");

const deal = (over: Row): Row => ({
  user_id: USER,
  address: "1 Example St",
  estimated_price: 400000,
  estimated_commission_pct: 0.025,
  stage: "lead",
  side: "buyer",
  probability_override: null,
  expected_close_date: "2027-01-28",
  client_name: "Pat Example",
  notes: null,
  created_at: "2026-12-01T00:00:00Z",
  ...over,
});

function db() {
  return fakeSupabase({
    pipeline_deals: [
      deal({ id: "pd-1", stage: "lead", probability_override: 0.5, expected_close_date: "2027-01-28" }),
      deal({ id: "pd-2", stage: "conditional", probability_override: 1, expected_close_date: "2026-12-20", estimated_price: 300000 }),
      deal({ id: "pd-3", stage: "showing", probability_override: 0.4, expected_close_date: null }),
      deal({ id: "pd-4", stage: "lost", probability_override: 0.75, expected_close_date: "2027-02-01" }),
      deal({ id: "pd-5", user_id: OTHER, stage: "firm", expected_close_date: "2027-01-01" }),
    ],
    income_goals: [
      { user_id: USER, year: 2026, goal_gci: 12000 },
      { user_id: USER, year: 2027, goal_gci: 100000 },
      { user_id: OTHER, year: 2027, goal_gci: 1 },
    ],
    user_settings: [{ user_id: USER, goal_gci: 12000 }],
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DEC_11);
});
afterEach(() => vi.useRealTimers());

describe("get_pipeline", () => {
  it("calls every row a potential deal, with what has happened so far", async () => {
    const tools = await loadTools("pipeline.ts", "getPipelineTools", db(), USER);
    const out = await callTool<{ about: string; potential_deal_count: number; potential_deals: Array<{ id: string; status: string }>; deals?: unknown; deal_count?: unknown }>(tools, "get_pipeline");
    expect(out.about).toMatch(/potential deals in the agent's pipeline, not deals/);
    expect(out).not.toHaveProperty("deals");
    expect(out).not.toHaveProperty("deal_count");
    expect(out.potential_deal_count).toBe(3);
    const status = Object.fromEntries(out.potential_deals.map((d) => [d.id, d.status]));
    expect(status).toEqual({
      "pd-1": "Potential deal: a lead, nothing signed",
      "pd-2": "Potential deal: accepted with conditions, not firm yet",
      "pd-3": "Potential deal: showings under way, nothing signed",
    });
    const tool = tools.find((t) => t.name === "get_pipeline")!;
    expect(tool.description).toMatch(/potential deals/);
    expect(tool.description).toMatch(/never deals/);
  });
});

describe("get_pipeline_forecast", () => {
  it("measures each close year against that year's own goal, never this year's", async () => {
    const tools = await loadTools("pipeline.ts", "getPipelineTools", db(), USER);
    const out = await callTool<{
      current_year: number;
      goal_gci?: unknown;
      coverage_ratio?: unknown;
      by_close_year: Array<{ year: number; potential_deal_count: number; weighted_gci: number; goal_gci: number | null; coverage_ratio: number | null }>;
      no_expected_close_date: { potential_deal_count: number; weighted_gci: number };
    }>(tools, "get_pipeline_forecast");
    expect(out.current_year).toBe(2026);
    expect(out).not.toHaveProperty("goal_gci");
    expect(out).not.toHaveProperty("coverage_ratio");
    // 2026: the conditional one, $300,000 × 2.5% × 100% = $7,500 against $12,000.
    // 2027: the lead, $400,000 × 2.5% × 50% = $5,000 against $100,000.
    expect(out.by_close_year).toEqual([
      expect.objectContaining({ year: 2026, potential_deal_count: 1, weighted_gci: 7500, goal_gci: 12000, coverage_ratio: 0.63 }),
      expect.objectContaining({ year: 2027, potential_deal_count: 1, weighted_gci: 5000, goal_gci: 100000, coverage_ratio: 0.05 }),
    ]);
    expect(out.no_expected_close_date).toEqual({ potential_deal_count: 1, weighted_gci: 4000 });
  });

  it("says plainly when a close year has no goal, and never carries a goal forward", async () => {
    const d = db();
    d.tables.pipeline_deals!.push(deal({ id: "pd-6", expected_close_date: "2028-05-01", probability_override: 0.2 }));
    const tools = await loadTools("pipeline.ts", "getPipelineTools", d, USER);
    const out = await callTool<{ by_close_year: Array<{ year: number; goal_gci: number | null; goal_note: string | null; coverage_ratio: number | null }> }>(tools, "get_pipeline_forecast");
    const y2028 = out.by_close_year.find((y) => y.year === 2028);
    expect(y2028).toMatchObject({ goal_gci: null, goal_note: "No income goal is set for 2028.", coverage_ratio: null });
  });
});
