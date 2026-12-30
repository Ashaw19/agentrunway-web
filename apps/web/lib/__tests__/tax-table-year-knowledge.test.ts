/**
 * The tax engine holds a table per year and an estimate uses its income's year
 * (2026-12-30). Flight Crew names the years, and the latest year's figures.
 */
import { describe, expect, it } from "vitest";
import { FIRST_TABLE_YEAR, LATEST_TABLE_YEAR } from "@agent-runway/core/engines/canadian-tax-engine";
import { RRSP_DOLLAR_LIMITS } from "@agent-runway/core/engines/tax-optimization-engine";
import { KNOWLEDGE_BASE } from "../knowledge-base";
import { classifyTopic } from "../troubleshooting-classifier";
import { getPlaybook } from "../troubleshooting-playbooks";

describe("which year the tax tables are for", () => {
  it("the knowledge base names the engine's years", () => {
    expect(KNOWLEDGE_BASE).toContain(`a table for each year from ${FIRST_TABLE_YEAR} to ${LATEST_TABLE_YEAR}`);
  });

  it("the tax playbook names the engine's years", () => {
    expect(getPlaybook("tax")).toContain(`a table for each year from ${FIRST_TABLE_YEAR} to ${LATEST_TABLE_YEAR}`);
  });

  it("both carry New Brunswick's 2027 thresholds", () => {
    for (const text of [KNOWLEDGE_BASE, getPlaybook("tax")]) expect(text).toContain("$53,693");
  });

  it("both give the RRSP dollar limit for every year the engine holds", () => {
    expect(Object.keys(RRSP_DOLLAR_LIMITS).map(Number)).toEqual([FIRST_TABLE_YEAR, LATEST_TABLE_YEAR]);
    for (const text of [KNOWLEDGE_BASE, getPlaybook("tax")]) {
      for (const [year, limit] of Object.entries(RRSP_DOLLAR_LIMITS)) {
        expect(text).toContain(`$${limit.toLocaleString("en-CA")} (${year})`);
      }
    }
  });

  it.each(["what tax year is my estimate for", "is my tax estimate using next year's rates"])("%s", (message) => {
    expect(classifyTopic(message)).toBe("tax");
  });
});
