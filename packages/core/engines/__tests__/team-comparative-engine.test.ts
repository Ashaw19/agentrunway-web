import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateTeamComparativeInsights, type TeamComparativeInput } from "../team-comparative-engine";

// Goal pace compares an agent with their own goal. The team's goals aren't an
// input, so that message can't say how the agent stands against the team.

const insights = (ytd_gci: number, team: Partial<TeamComparativeInput["team"]> = {}) =>
  generateTeamComparativeInsights({
    agent: { ytd_gci, deal_count: 2, pipeline_count: 1, pipeline_value: 0, goal_gci: 100_000, expense_ratio: null, ytd_touchpoints: 0 },
    team: {
      avg_ytd_gci: 0, avg_deal_count: 0, avg_pipeline_count: 0, avg_pipeline_value: 0,
      avg_expense_ratio: null, avg_ytd_touchpoints: 0, member_count: 7, ...team,
    },
    leaderFirstName: "Sam",
    teamName: "Test Team",
    seasonalFraction: 0.5,
  });

describe("team comparison wording", () => {
  it.each([
    ["ahead", 75_000, "Ahead of your goal pace", "50%"],
    ["behind", 25_000, "Behind your goal pace", "50%"],
  ])("goal pace, %s: speaks of the agent's own goal, not the team", (_, gci, title, percent) => {
    // The team average is far higher, so a claim about the team would be false.
    const pace = insights(gci, { avg_ytd_gci: 900_000 }).find((i) => i.category === "pace");
    expect(pace?.title).toBe(title);
    expect(pace?.message).toContain(percent);
    expect(`${pace?.title} ${pace?.message}`).not.toMatch(/team|pack|strongest|others/i);
  });

  it("calls pipeline rows potential deals, and says whose average it is", () => {
    const light = (team: object) => insights(50_000, { avg_pipeline_count: 4.5, ...team }).find((i) => i.id === "pipeline_low_vs_team")?.message;
    expect(light({})).toMatch(/1 potential deal\. The team average is 4\.5\./);
    expect(light({ others_rounded: true })).toContain("Your teammates' average is 4.5.");
  });

  it("doesn't work out a deal size from rounded averages", () => {
    const sizes = (others_rounded: boolean) =>
      insights(34_000, { avg_ytd_gci: 15_000, avg_deal_count: 0.5, others_rounded }).filter((i) => i.category === "deal_size");
    expect(sizes(false)).toHaveLength(1);
    expect(sizes(true)).toEqual([]);
  });

  it("never claims a rank or a cause", () => {
    const source = readFileSync(join(__dirname, "../team-comparative-engine.ts"), "utf8");
    expect(source).not.toMatch(/strongest|leading the pack|engagement leader|correlates|competitive advantage|premium/i);
  });
});
