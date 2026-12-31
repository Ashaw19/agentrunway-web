/**
 * The tax engine holds a table per year and an estimate uses its income's year
 * (2026-12-30). Flight Crew names the years, and the latest year's figures.
 */
import { describe, expect, it } from "vitest";
import { FIRST_TABLE_YEAR, LATEST_TABLE_YEAR } from "@agent-runway/core/engines/canadian-tax-engine";
import { RRSP_DOLLAR_LIMITS } from "@agent-runway/core/engines/tax-optimization-engine";
import { AUTOMOBILE_LIMITS, CRA_ALLOWANCE_RATES } from "@agent-runway/core/tax-copy";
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

  it("vehicle rates and ceilings are held, and stated, for every year the engine holds", () => {
    for (const year of [FIRST_TABLE_YEAR, LATEST_TABLE_YEAR]) {
      const rates = CRA_ALLOWANCE_RATES.find((r) => r.year === year)!;
      const ceiling = AUTOMOBILE_LIMITS.find((r) => r.year === year)!.ccaCeiling;
      for (const text of [KNOWLEDGE_BASE, getPlaybook("expenses")]) {
        expect(text).toContain(`$${rates.first5000.toFixed(2)}/km`);
        expect(text).toContain(`CRA's ${year} rates`);
      }
      expect(KNOWLEDGE_BASE).toContain(`$${ceiling.toLocaleString("en-CA")} for a vehicle bought in ${year}`);
    }
  });

  it.each(["what tax year is my estimate for", "is my tax estimate using next year's rates"])("%s", (message) => {
    expect(classifyTopic(message)).toBe("tax");
  });
});
