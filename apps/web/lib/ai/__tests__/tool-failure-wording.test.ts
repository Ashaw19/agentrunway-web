/**
 * REGRESSION: a write tool that can't tell whether it saved must not say
 * "Please try again" (2026-12-19).
 *
 * When a tool throws after its write landed, the model sees a failure and
 * calls it again under a new tool call id, so the record is saved twice
 * (vercel/ai #26220). The wording decides it: in one tester's runs Claude
 * Haiku 5.5 repeated a refund 8 times in 8 after "Please try again" and
 * 0 times in 20 after the real error. Until this date 56 Flight Crew write
 * tools answered a thrown error with "Failed to <do it>. Please try again."
 *
 * Pinned here:
 *   1. the shared message says the outcome is unknown and says to look first
 *   2. no write tool in lib/ai/tools.ts tells the model to try again; the
 *      only "Please try again" lines left are read-only tools
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unsureWrite } from "@/lib/ai/tool-failure";

const TOOLS = readFileSync(join(__dirname, "..", "tools.ts"), "utf8");
const PEOPLE = readFileSync(join(__dirname, "..", "people-tools.ts"), "utf8");

/** Read-only tools may still say it: running one twice changes nothing. */
const READ_ONLY = /^Failed to (load|generate|compare|look up) /;

describe("unsureWrite", () => {
  const text = unsureWrite("log the expense");

  it("names what was being done and says it may have saved", () => {
    expect(text).toContain("log the expense");
    expect(text).toContain("may still have been saved");
  });

  it("sends the model to look before writing again", () => {
    expect(text).toContain("Do not repeat it yet");
    expect(text).toContain("/ai-activity");
    expect(text.toLowerCase()).not.toContain("try again");
  });
});

describe("Flight Crew write tools", () => {
  it("only read-only tools say 'Please try again'", () => {
    const lines = [...TOOLS.matchAll(/"([^"\n]*Please try again\.)"/g)].map((m) => m[1]);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => !READ_ONLY.test(l))).toEqual([]);
  });

  it("every thrown write failure goes through unsureWrite", () => {
    const uses = TOOLS.match(/return unsureWrite\("/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(56);
    for (const action of ["create the client", "log the expense", "record the transaction", "create the task", "log the mileage"]) {
      expect(TOOLS).toContain(`unsureWrite("${action}")`);
    }
  });

  it("saving a new person says the outcome is unknown too", () => {
    expect(PEOPLE).toContain('unsureWrite("save this person")');
  });
});
