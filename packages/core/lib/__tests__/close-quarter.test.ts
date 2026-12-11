import { describe, expect, it } from "vitest";
import {
  closeDateIsExact,
  expectedCloseText,
  quarterEndISO,
  quarterLabel,
  quarterOfISO,
  quarterOptions,
  quarterValueOf,
  quarterValueToDate,
} from "../close-quarter";

describe("close-quarter (Andrew 2026-12-11: quarter until firm)", () => {
  it("finds the quarter of a date", () => {
    expect(quarterOfISO("2027-01-01")).toEqual({ year: 2027, quarter: 1 });
    expect(quarterOfISO("2027-03-31")).toEqual({ year: 2027, quarter: 1 });
    expect(quarterOfISO("2027-04-01")).toEqual({ year: 2027, quarter: 2 });
    expect(quarterOfISO("2026-12-31")).toEqual({ year: 2026, quarter: 4 });
    expect(quarterOfISO(null)).toBeNull();
    expect(quarterOfISO("TBD")).toBeNull();
  });

  it("saves the last day of the quarter", () => {
    expect(quarterEndISO(2027, 1)).toBe("2027-03-31");
    expect(quarterEndISO(2027, 2)).toBe("2027-06-30");
    expect(quarterEndISO(2027, 3)).toBe("2027-09-30");
    expect(quarterEndISO(2027, 4)).toBe("2027-12-31");
    expect(quarterValueToDate("2027-Q2")).toBe("2027-06-30");
    expect(quarterValueToDate("")).toBeNull();
    expect(quarterValueToDate("2027-Q5")).toBeNull();
  });

  it("round-trips a stored date through the select value", () => {
    expect(quarterValueOf("2027-05-14")).toBe("2027-Q2");
    expect(quarterValueOf(null)).toBe("");
    expect(quarterLabel("2027-05-14")).toBe("Q2 2027");
  });

  it("offers this quarter and the next seven, across the year end", () => {
    const opts = quarterOptions("2026-12-11");
    expect(opts).toHaveLength(8);
    expect(opts[0].label).toBe("Q4 2026");
    expect(opts[1].label).toBe("Q1 2027");
    expect(opts[7].label).toBe("Q3 2028");
    expect(opts[1].months).toBe("Jan to Mar");
  });

  it("keeps a stored quarter outside the window so an edit doesn't drop it", () => {
    const opts = quarterOptions("2026-12-11", 8, "2026-02-01");
    expect(opts[0].value).toBe("2026-Q1");
    expect(opts).toHaveLength(9);
  });

  it("exact date only once firm or closed", () => {
    expect(closeDateIsExact("firm")).toBe(true);
    expect(closeDateIsExact("closed")).toBe(true);
    for (const s of ["lead", "showing", "offer", "conditional", null, undefined]) {
      expect(closeDateIsExact(s)).toBe(false);
    }
    const fmt = (iso: string) => `exact ${iso}`;
    expect(expectedCloseText("2027-05-14", "conditional", fmt)).toBe("Q2 2027");
    expect(expectedCloseText("2027-05-14", "firm", fmt)).toBe("exact 2027-05-14");
    expect(expectedCloseText(null, "lead", fmt)).toBeNull();
  });
});

import { normalizeExpectedClose } from "../close-quarter";

describe("normalizeExpectedClose (what Claude may send)", () => {
  it("keeps an ISO date and turns a quarter into its last day", () => {
    expect(normalizeExpectedClose("2027-05-14")).toBe("2027-05-14");
    expect(normalizeExpectedClose("Q2 2027")).toBe("2027-06-30");
    expect(normalizeExpectedClose("q4 2026")).toBe("2026-12-31");
    expect(normalizeExpectedClose("2027-Q1")).toBe("2027-03-31");
    expect(normalizeExpectedClose(" Q3-2027 ")).toBe("2027-09-30");
  });
  it("rejects the rest", () => {
    expect(normalizeExpectedClose("Q5 2027")).toBeNull();
    expect(normalizeExpectedClose("spring")).toBeNull();
    expect(normalizeExpectedClose(null)).toBeNull();
  });
});
