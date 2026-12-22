/**
 * No AI writes the morning briefing (2026-12-22): the route builds it from
 * records on each request, and neither it nor the nightly cron calls a model
 * or reads an activity score as a reason to reach out.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WEB = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(WEB, p), "utf8");
/** Code only: the comments say what was removed. */
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the morning briefing is built from records", () => {
  for (const file of ["app/api/briefing/route.ts", "lib/crm/morning-briefing.ts", "app/api/cron/precompute-briefings/route.ts"]) {
    it(`${file} calls no model`, () => {
      expect(code(file)).not.toMatch(/generateObject|generateText|streamText|from "ai"|ai\/provider|precomputed_insights/);
    });
  }

  it("never ranks people by activity score", () => {
    expect(code("lib/crm/morning-briefing.ts")).not.toContain("engagement_score");
  });

  it("the AI writer is gone", () => {
    expect(existsSync(join(WEB, "lib/ai/precompute.ts"))).toBe(false);
    expect(existsSync(join(WEB, "lib/ai/briefing-metrics.ts"))).toBe(false);
  });

  it("Flight Control makes no card for a contact with nothing on record", () => {
    const detect = code("app/api/ai/detect-opportunities/route.ts");
    expect(detect).not.toContain("sphereCandidates");
    expect(detect).not.toContain('opportunity_type: "buyer_inventory_match"');
  });
});
