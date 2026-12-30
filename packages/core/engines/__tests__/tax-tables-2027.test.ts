/**
 * Tax tables per year (2026-12-30). 2027 figures: CRA T4127 124th Edition and
 * T4032-NB, both effective January 1, 2027. 2026 stays as it was: a 2026
 * return is filed in spring 2027.
 */
import { describe, expect, it } from "vitest";
import { calculate, FEDERAL_BRACKETS, marginalRate, provincialInfo, TAX_YEAR, taxTables } from "../canadian-tax-engine";
import { calculateCorporateTax } from "../corporate-tax-engine";
import { planTakeHome } from "../year-plan-engine";
import { taxYearFiguresNote } from "../../tax-copy/engine-tables";
import { createTestSettings } from "./test-data";

describe("2027 tables", () => {
  it("are CRA's", () => {
    const t = taxTables(2027);
    expect(t.federalBrackets.map(([c]) => c)).toEqual([60_044, 120_088, 186_157, 265_203, Infinity]);
    expect([t.federalBpa, t.cppYmpe, t.cppYampe, t.cppBasicExemption]).toEqual([16_879, 76_700, 87_400, 3_500]);
    const nb = provincialInfo("newBrunswick", 2027);
    expect(nb.brackets).toEqual([[53_693, 0.094], [107_388, 0.14], [198_902, 0.16], [Infinity, 0.195]]);
    expect(nb.basicPersonalAmount).toBe(14_019);
  });

  it("reproduce CRA's published maximums: $8,418.00 CPP and 2 × $428.00 CPP2", () => {
    const r = calculate(150_000, "newBrunswick", 0, 2027);
    expect(r.cpp1Contribution).toBe(8_418);
    expect(r.cpp2Contribution).toBe(856);
    expect(r.taxYear).toBe(2027);
  });

  it("match a hand calculation at $60,000 in New Brunswick", () => {
    // CPP 56,500 × 11.5% = 6,497.50; taxable 60,000 − 3,248.75 = 56,751.25
    // federal 56,751.25 × 14% − 16,879 × 14% − 3,248.75 × 14% = 5,127.29
    // NB 53,693 × 9.4% + 3,058.25 × 14% − (14,019 + 3,248.75) × 9.4% = 3,852.13
    const r = calculate(60_000, "newBrunswick", 0, 2027);
    expect(r.totalCPP).toBe(6_497.5);
    expect(r.federalTax).toBeCloseTo(5_127.29, 2);
    expect(r.provincialTax).toBeCloseTo(3_852.13, 2);
  });
});

describe("2026 is unchanged", () => {
  it("figures captured before 2027 was added", () => {
    // main at d83c0c42
    const before: [number, number][] = [[25000, 4222.12], [60000, 15800.55], [90000, 27807.42], [150000, 50846.94], [280000, 111747.77]];
    for (const [income, total] of before) {
      expect(calculate(income, "newBrunswick", 0, 2026).totalBurden).toBe(total);
      expect(calculate(income, "newBrunswick", 0).totalBurden).toBe(total);
    }
  });

  it("the default and any earlier year use the 2026 tables, and say so", () => {
    expect(TAX_YEAR).toBe(2026);
    expect(FEDERAL_BRACKETS[0][0]).toBe(58_523);
    expect(calculate(80_000, "newBrunswick", 0, 2024).taxYear).toBe(2026);
    expect(calculate(0, "newBrunswick", 0, 2027).taxYear).toBe(2027);
    expect(calculate(80_000, "newBrunswick", 0, 2029).taxYear).toBe(2027);
  });
});

describe("the year reaches the engines on top", () => {
  it("a bracket edge between the two years' ceilings", () => {
    expect(marginalRate(59_000, "newBrunswick", 2026)).toBeCloseTo(0.205 + 0.14);
    expect(marginalRate(59_000, "newBrunswick", 2027)).toBeCloseTo(0.14 + 0.14);
  });

  it("the corporate comparison", () => {
    const at = (taxYear: number) => calculateCorporateTax({ corporateIncome: 90_000, province: "newBrunswick", compensationMethod: "dividends", taxYear });
    expect(at(2027).soleProprietorTax).toBe(calculate(90_000, "newBrunswick", 1, 2027).totalBurden);
    expect(at(2027).allDividendsTotalTax).toBeLessThan(at(2026).allDividendsTotalTax);
    expect(at(2027).taxYear).toBe(2027);
  });

  it("the next-year plan", () => {
    const p = planTakeHome({ gci: 120_000, settings: createTestSettings({ province: "newBrunswick" }), expenses: 10_000, dealCount: 10, year: 2027 });
    expect(p.incomeTaxAndCpp).toBe(calculate(p.netForTax, "newBrunswick", 10, 2027).totalBurden);
  });
});

describe("the note beside an estimate", () => {
  it("nothing for 2026; the source and CRA's caveat for 2027", () => {
    expect(taxYearFiguresNote(2026, "newBrunswick")).toBeNull();
    expect(taxYearFiguresNote(2027, "newBrunswick")).toMatch(/January 2027 payroll tables.*not law/);
    expect(taxYearFiguresNote(2027, "newBrunswick")).not.toMatch(/have not been updated/);
  });
  it("says when a province or a year has no table", () => {
    expect(taxYearFiguresNote(2027, "ontario")).toContain("The Ontario brackets have not been updated for 2027.");
    expect(taxYearFiguresNote(2028, "newBrunswick")).toContain("doesn't hold CRA's 2028 figures yet");
  });
});
