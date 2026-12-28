/**
 * The tax engine holds one year's tables and `calculate()` takes no year, so
 * once the calendar passes TAX_YEAR an estimate for the new year still runs on
 * the old tables. Flight Crew says so (2026-12-28).
 */
import { describe, expect, it } from "vitest";
import { TAX_YEAR } from "@agent-runway/core/engines/canadian-tax-engine";
import { KNOWLEDGE_BASE } from "../knowledge-base";
import { classifyTopic } from "../troubleshooting-classifier";
import { getPlaybook } from "../troubleshooting-playbooks";

describe("which year the tax tables are for", () => {
  it("the knowledge base names the engine's year", () => {
    expect(KNOWLEDGE_BASE).toContain(`the engine's only tables (${TAX_YEAR})`);
  });

  it("the tax playbook names the engine's year", () => {
    expect(getPlaybook("tax")).toContain(`one set of tables, for ${TAX_YEAR}`);
  });

  it.each(["what tax year is my estimate for", "is my tax estimate using next year's rates"])("%s", (message) => {
    expect(classifyTopic(message)).toBe("tax");
  });
});
