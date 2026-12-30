// CanadianTaxEngine — ported from Swift
// Comprehensive Canadian self-employed income tax estimator.
// Federal + all 13 provinces/territories, CPP/QPP, Ontario surtax, Quebec abatement.
// Tax years: 2026 (CRA / canada.ca; verified 2026-06-26) and 2027 (CRA's January
// 2027 payroll tables, T4127 124th Ed. and T4032-NB; verified 2026-12-30).
//
// ESTIMATE ONLY — Not legal or tax advice.

import type { Province } from "../types/database";

// ⚠️  A new year is a new entry in TAX_TABLES; the years before it stay, because
// a return is filed the spring after its year. Update all FOUR tax files together:
// - canadian-tax-engine.ts
// - corporate-tax-engine.ts
// - tax-optimization-engine.ts
// - apps/web/supabase/functions/mcp-server/lib/canadian-tax-engine.ts (Deno MCP mirror)

/** Round to the nearest cent (CRA rounds to the penny). */
const cents = (n: number) => Math.round(n * 100) / 100;

// ── Result ──────────────────────────────────────────────────────────────────

export interface CanadianTaxResult {
  grossIncome: number;
  cpp1Contribution: number;
  cpp2Contribution: number;
  totalCPP: number;
  federalTax: number;
  provincialTax: number;
  totalTax: number;
  totalBurden: number;
  effectiveRate: number;
  quarterlyEstimate: number;
  perDealSetAside: number;
  projectedDealCount: number;
  provinceName: string;
  taxYear: number;
}

// ── Constants ───────────────────────────────────────────────────────────────

/**
 * The year the estimate is on when no year is passed: the public pages,
 * articles and estimator, which print it beside every figure
 * (apps/web/lib/__tests__/tax-year-label-copy.test.ts).
 *
 * The app's own estimates pass the year the income falls in
 * (apps/web/lib/__tests__/tax-year-callers.test.ts holds every caller to it).
 */
export const TAX_YEAR = 2026;

/** One year's federal and CPP figures. The provincial ones are in {@link provincialInfo}. */
export interface TaxTables {
  year: number;
  /** Federal basic personal amount, at its maximum. */
  federalBpa: number;
  /** First-bracket rate, which is also the credit rate. */
  federalBpaRate: number;
  federalBrackets: [number, number][];
  cppBasicExemption: number;
  /** Year's Maximum Pensionable Earnings (first ceiling). */
  cppYmpe: number;
  /** Year's Additional Maximum Pensionable Earnings (second ceiling). */
  cppYampe: number;
  /** Self-employed rates: the employee and employer halves together. */
  cpp1SelfRate: number;
  cpp2SelfRate: number;
  qpp1SelfRate: number;
  qpp2SelfRate: number;
}

const TAX_TABLES: readonly TaxTables[] = [
  {
    // Federal 2026 (CRA, verified 2026-06-26). First-bracket rate is a flat 14%
    // (the 2025 mid-year 15%→14% cut is fully in effect; no more blended 14.5%).
    // Source: canada.ca/en/revenue-agency/services/tax/individuals/frequently-asked-questions-individuals/canadian-income-tax-rates-individuals-current-previous-years/current-year.html
    // CPP: canada.ca/en/revenue-agency/services/tax/businesses/topics/payroll/payroll-deductions-contributions/canada-pension-plan-cpp/cpp-contribution-rates-maximums-exemptions.html
    // CPP2: canada.ca/en/revenue-agency/services/tax/businesses/topics/payroll/calculating-deductions/making-deductions/second-additional-cpp-contribution-rates-maximums.html
    // CPP pages re-read 2026-10-13: 2026 rows unchanged.
    year: 2026,
    federalBpa: 16_452, // NI ≤ $181,440; TD1 2026 + T4127 122nd Ed.
    federalBpaRate: 0.14,
    federalBrackets: [
      [58_523,  0.14],
      [117_045, 0.205],
      [181_440, 0.260],
      [258_482, 0.290],
      [Infinity, 0.330],
    ],
    cppBasicExemption: 3_500,
    cppYmpe: 74_600,
    cppYampe: 85_000,
    cpp1SelfRate: 0.0595 * 2, // 11.90%
    cpp2SelfRate: 0.04   * 2, //  8.00%
    qpp1SelfRate: 0.064  * 2, // 12.80%
    qpp2SelfRate: 0.04   * 2, //  8.00%
  },
  {
    // 2027 (CRA, verified 2026-12-30): T4127 124th Edition, Table 8.1, and
    // T4032-NB effective January 1, 2027. Base CPP goes from 4.95% to 4.75%
    // each side, so the rate with the first additional 1% is 5.75%.
    // Source: canada.ca/en/revenue-agency/services/forms-publications/payroll/t4127-payroll-deductions-formulas/t4127-jan/t4127-jan-payroll-deductions-formulas-computer-programs.html
    // Source: canada.ca/en/revenue-agency/services/forms-publications/payroll/t4032-payroll-deductions-tables/t4032nb-jan/t4032nb-january-general-information.html
    year: 2027,
    federalBpa: 16_879,
    federalBpaRate: 0.14,
    federalBrackets: [
      [60_044,  0.14],
      [120_088, 0.205],
      [186_157, 0.260],
      [265_203, 0.290],
      [Infinity, 0.330],
    ],
    cppBasicExemption: 3_500,
    cppYmpe: 76_700,
    cppYampe: 87_400,
    cpp1SelfRate: 0.0575 * 2, // 11.50%
    cpp2SelfRate: 0.04   * 2, //  8.00%
    // QPP: the 2026 rates, not checked for 2027 (Quebec is not offered).
    qpp1SelfRate: 0.064  * 2,
    qpp2SelfRate: 0.04   * 2,
  },
];

/** The first and last years there are tables for. */
export const FIRST_TABLE_YEAR = TAX_TABLES[0].year;
export const LATEST_TABLE_YEAR = TAX_TABLES[TAX_TABLES.length - 1].year;

/**
 * The tables for a year. A year before the first or after the last uses the
 * nearest one, and `year` on the result (and `calculate(...).taxYear`) says
 * which, so a label never names a year whose figures weren't used.
 */
export function taxTables(year: number): TaxTables {
  const y = Math.min(Math.max(year, FIRST_TABLE_YEAR), LATEST_TABLE_YEAR);
  return TAX_TABLES.find((t) => t.year === y) ?? TAX_TABLES[TAX_TABLES.length - 1];
}

/** The {@link provincialInfo} tables that are kept per year. The others hold one set. */
export function hasProvincialTableFor(province: Province, year: number): boolean {
  return year <= FIRST_TABLE_YEAR || province === "newBrunswick";
}

// `TAX_YEAR`'s figures, so copy prints them instead of retyping them
// (tax-copy/engine-tables.ts).
const DEFAULT_TABLES = taxTables(TAX_YEAR);
export const FEDERAL_BPA = DEFAULT_TABLES.federalBpa;
export const FEDERAL_BPA_RATE = DEFAULT_TABLES.federalBpaRate;
export const FEDERAL_BRACKETS = DEFAULT_TABLES.federalBrackets;
export const CPP_BASIC_EXEMPTION = DEFAULT_TABLES.cppBasicExemption;
export const CPP_YMPE = DEFAULT_TABLES.cppYmpe;
export const CPP_YAMPE = DEFAULT_TABLES.cppYampe;
export const CPP1_SELF_RATE = DEFAULT_TABLES.cpp1SelfRate;
export const CPP2_SELF_RATE = DEFAULT_TABLES.cpp2SelfRate;
export const QPP1_SELF_RATE = DEFAULT_TABLES.qpp1SelfRate;
export const QPP2_SELF_RATE = DEFAULT_TABLES.qpp2SelfRate;

// ── Main calculation ────────────────────────────────────────────────────────

export function calculate(
  netIncome: number,
  province: Province,
  dealCount: number,
  /** The year the income falls in. */
  year: number = TAX_YEAR,
): CanadianTaxResult {
  const tables = taxTables(year);
  if (netIncome <= 0) return zeroResult(province, dealCount, tables.year);

  // Step 1: CPP/QPP contributions
  const { cpp1, cpp2 } = cppContributions(netIncome, province, tables);
  const totalCPP = cpp1 + cpp2;

  // Self-employed deduction:
  //   CPP1 — 50% deductible from income (employer half); employee half → credit below
  //   CPP2 — 100% deductible from income (CRA confirmed for 2024+)
  const cppDeduction = cpp1 * 0.5 + cpp2;

  // Step 2: Federal income tax
  const fedTaxable = Math.max(0, netIncome - cppDeduction);
  let fedTax = bracketTax(fedTaxable, tables.federalBrackets);

  // Federal BPA non-refundable credit
  fedTax = Math.max(0, fedTax - tables.federalBpa * tables.federalBpaRate);

  // CPP employee-portion credit (14.5% of employee-half CPP1 only; CPP2 is a deduction)
  const cppEmployeeHalf = cpp1 * 0.5;
  const cppFedCredit = cppEmployeeHalf * tables.federalBpaRate;
  fedTax = Math.max(0, fedTax - cppFedCredit);

  // Quebec Abatement: 16.5% off federal tax
  if (province === "quebec") fedTax *= 1.0 - 0.165;

  // Step 3: Provincial income tax (includes provincial CPP credit)
  const provTaxable = fedTaxable;
  const provTax = provincialTax(provTaxable, province, cppEmployeeHalf, tables.year);

  const totalTax = fedTax + provTax;
  const totalBurden = totalTax + totalCPP;
  const effRate = totalBurden / netIncome;

  return {
    grossIncome: cents(netIncome),
    cpp1Contribution: cents(cpp1),
    cpp2Contribution: cents(cpp2),
    totalCPP: cents(totalCPP),
    federalTax: cents(fedTax),
    provincialTax: cents(provTax),
    totalTax: cents(totalTax),
    totalBurden: cents(totalBurden),
    effectiveRate: Math.round(effRate * 10000) / 10000, // 4 decimal places for rate
    quarterlyEstimate: cents(totalBurden / 4),
    perDealSetAside: cents(dealCount > 0 ? totalBurden / dealCount : 0),
    projectedDealCount: dealCount,
    provinceName: province,
    taxYear: tables.year,
  };
}

// ── CPP/QPP contributions ───────────────────────────────────────────────────

function cppContributions(
  netIncome: number,
  province: Province,
  tables: TaxTables,
): { cpp1: number; cpp2: number } {
  const isQuebec = province === "quebec";
  const rate1 = isQuebec ? tables.qpp1SelfRate : tables.cpp1SelfRate;
  const rate2 = isQuebec ? tables.qpp2SelfRate : tables.cpp2SelfRate;

  // CPP1/QPP1: on earnings from $3,500 up to YMPE
  const cpp1Earnings = Math.max(
    0,
    Math.min(netIncome, tables.cppYmpe) - tables.cppBasicExemption,
  );
  const cpp1 = cpp1Earnings * rate1;

  // CPP2/QPP2: on earnings above YMPE up to YAMPE
  const cpp2Earnings = Math.max(0, Math.min(netIncome, tables.cppYampe) - tables.cppYmpe);
  const cpp2 = cpp2Earnings * rate2;

  return { cpp1, cpp2 };
}

// ── Provincial tax dispatcher ───────────────────────────────────────────────

function provincialTax(income: number, province: Province, cppEmployeeHalf: number, year: number): number {
  const info = provincialInfo(province, year);
  let tax = bracketTax(income, info.brackets);

  // Provincial BPA credit
  const bpaCredit = info.basicPersonalAmount * info.lowestRate;
  tax = Math.max(0, tax - bpaCredit);

  // Provincial CPP/QPP employee-portion non-refundable credit
  // Each province gives a credit at its lowest marginal rate on the employee half of CPP1
  if (cppEmployeeHalf > 0) {
    const cppProvCredit = cppEmployeeHalf * info.lowestRate;
    tax = Math.max(0, tax - cppProvCredit);
  }

  // Ontario surtax (applied after all credits)
  if (province === "ontario") {
    tax = Math.max(0, tax + ontarioSurtax(tax));
  }

  return Math.max(0, tax);
}

// ── Ontario Surtax (2025 confirmed thresholds) ──────────────────────────────

function ontarioSurtax(provTax: number): number {
  let surtax = 0;
  if (provTax > 5_710) surtax += (provTax - 5_710) * 0.20;
  if (provTax > 7_307) surtax += (provTax - 7_307) * 0.36;
  return surtax;
}

// ── Generic bracket calculator ──────────────────────────────────────────────

export function bracketTax(
  income: number,
  brackets: [number, number][],
): number {
  let tax = 0;
  let prev = 0;
  for (const [limit, rate] of brackets) {
    if (income <= prev) break;
    tax += (Math.min(income, limit) - prev) * rate;
    prev = limit;
  }
  return tax;
}

// ── Provincial Info Table (2025 confirmed rates) ─────────────────────────────

interface ProvincialInfo {
  basicPersonalAmount: number;
  lowestRate: number;
  brackets: [number, number][];
}

export function provincialInfo(province: Province, year: number = TAX_YEAR): ProvincialInfo {
  switch (province) {
    case "alberta":
      // 2025: New 8% first bracket introduced; BPA raised to $22,323
      return {
        basicPersonalAmount: 22_323, lowestRate: 0.08,
        brackets: [
          [60_000,  0.08],
          [151_234, 0.10],
          [181_481, 0.12],
          [241_974, 0.13],
          [362_961, 0.14],
          [Infinity, 0.15],
        ],
      };
    case "britishColumbia":
      return {
        basicPersonalAmount: 12_932, lowestRate: 0.0506,
        brackets: [
          [49_279,  0.0506],
          [98_560,  0.077],
          [113_158, 0.105],
          [137_407, 0.1229],
          [186_306, 0.147],
          [259_829, 0.168],
          [Infinity, 0.205],
        ],
      };
    case "manitoba":
      return {
        basicPersonalAmount: 15_780, lowestRate: 0.108,
        brackets: [[47_000, 0.108], [100_000, 0.1275], [Infinity, 0.174]],
      };
    case "newBrunswick":
      // NB 2027 (CRA T4032-NB Jan 2027 and T4127 124th Ed., verified 2026-12-30).
      if (taxTables(year).year >= 2027) {
        return {
          basicPersonalAmount: 14_019, lowestRate: 0.094,
          brackets: [
            [53_693,  0.094],
            [107_388, 0.14],
            [198_902, 0.16],
            [Infinity, 0.195],
          ],
        };
      }
      // NB 2026 (CRA T4032-NB Jan 2026, verified 2026-06-26). BPA $13,664.
      // Source: canada.ca/en/revenue-agency/services/forms-publications/payroll/t4032-payroll-deductions-tables/t4032nb-jan/t4032nb-january-general-information.html
      return {
        basicPersonalAmount: 13_664, lowestRate: 0.094,
        brackets: [
          [52_333,  0.094],
          [104_666, 0.14],
          [193_861, 0.16],
          [Infinity, 0.195],
        ],
      };
    case "newfoundland":
      return {
        basicPersonalAmount: 11_067, lowestRate: 0.087,
        brackets: [
          [44_192,    0.087],
          [88_382,    0.145],
          [157_792,   0.158],
          [220_910,   0.178],
          [282_214,   0.198],
          [564_429,   0.208],
          [1_128_858, 0.213],
          [Infinity,  0.218],
        ],
      };
    case "northwestTerritories":
      return {
        basicPersonalAmount: 17_842, lowestRate: 0.059,
        brackets: [
          [51_964,  0.059],
          [103_930, 0.086],
          [168_967, 0.122],
          [Infinity, 0.1405],
        ],
      };
    case "novaScotia":
      // 2025: NS budget raised BPA to $11,744 and indexed brackets
      return {
        basicPersonalAmount: 11_744, lowestRate: 0.0879,
        brackets: [
          [30_507,  0.0879],
          [61_015,  0.1495],
          [95_883,  0.1667],
          [154_650, 0.175],
          [Infinity, 0.21],
        ],
      };
    case "nunavut":
      return {
        basicPersonalAmount: 19_274, lowestRate: 0.04,
        brackets: [
          [54_707,  0.04],
          [109_413, 0.07],
          [177_881, 0.09],
          [Infinity, 0.115],
        ],
      };
    case "ontario":
      return {
        basicPersonalAmount: 12_747, lowestRate: 0.0505,
        brackets: [
          [52_886,  0.0505],
          [105_775, 0.0915],
          [150_000, 0.1116],
          [220_000, 0.1216],
          [Infinity, 0.1316],
        ],
      };
    case "princeEdwardIsland":
      // 2025: Rates reduced; BPA raised to $14,650
      return {
        basicPersonalAmount: 14_650, lowestRate: 0.095,
        brackets: [
          [33_328,  0.095],
          [64_656,  0.1347],
          [105_000, 0.166],
          [140_000, 0.1762],
          [Infinity, 0.19],
        ],
      };
    case "quebec":
      // BPA raised to $18,571; brackets confirmed correct for 2025
      return {
        basicPersonalAmount: 18_571, lowestRate: 0.14,
        brackets: [
          [53_255,  0.14],
          [106_495, 0.19],
          [129_590, 0.24],
          [Infinity, 0.2575],
        ],
      };
    case "saskatchewan":
      return {
        basicPersonalAmount: 19_491, lowestRate: 0.105,
        brackets: [
          [53_463,  0.105],
          [152_750, 0.125],
          [Infinity, 0.145],
        ],
      };
    case "yukon":
      // Yukon 2026 (CRA, verified 2026-06-26). Bracket ceilings track the federal
      // thresholds by statute; Yukon BPA tracks the federal BPA ($16,452).
      // Source: canada.ca/en/revenue-agency/.../canadian-income-tax-rates-individuals-current-previous-years/current-year.html
      return {
        basicPersonalAmount: 16_452, lowestRate: 0.064,
        brackets: [
          [58_523,  0.064],
          [117_045, 0.09],
          [181_440, 0.109],
          [500_000, 0.128],
          [Infinity, 0.15],
        ],
      };
  }
}

// ── Bracket Breakdown Helper (for transparency UI) ──────────────────────────

export interface BracketSlice {
  /** Lower bound of this bracket (inclusive). */
  from: number;
  /** Upper bound of this bracket (or Infinity). */
  to: number;
  /** Marginal rate for this bracket. */
  rate: number;
  /** Income that falls into this bracket. */
  incomeInBracket: number;
  /** Tax produced by income in this bracket. */
  taxInBracket: number;
}

/**
 * Decompose a `bracketTax` calculation into per-bracket slices for display.
 * The sum of `taxInBracket` equals `bracketTax(income, brackets)`.
 */
export function bracketBreakdown(
  income: number,
  brackets: [number, number][],
): BracketSlice[] {
  const slices: BracketSlice[] = [];
  let prev = 0;
  for (const [limit, rate] of brackets) {
    const inBracket = Math.max(0, Math.min(income, limit) - prev);
    slices.push({
      from: prev,
      to: limit,
      rate,
      incomeInBracket: cents(inBracket),
      taxInBracket: cents(inBracket * rate),
    });
    prev = limit;
    if (income <= limit) break;
  }
  return slices;
}

// ── Marginal Rate Helper ────────────────────────────────────────────────────

/** Combined marginal rate (federal + provincial) at a given income level. */
export function marginalRate(income: number, province: Province, year: number = TAX_YEAR): number {
  const info = provincialInfo(province, year);
  const fedMarginal = marginalBracketRate(income, taxTables(year).federalBrackets);
  const provMarginal = marginalBracketRate(income, info.brackets);
  const adjFedMarginal =
    province === "quebec" ? fedMarginal * (1.0 - 0.165) : fedMarginal;
  return adjFedMarginal + provMarginal;
}

function marginalBracketRate(
  income: number,
  brackets: [number, number][],
): number {
  for (const [limit, rate] of brackets) {
    if (income <= limit) return rate;
  }
  return brackets[brackets.length - 1]?.[1] ?? 0;
}

// ── Zero result helper ──────────────────────────────────────────────────────

function zeroResult(province: Province, dealCount: number, taxYear: number): CanadianTaxResult {
  return {
    grossIncome: 0, cpp1Contribution: 0, cpp2Contribution: 0, totalCPP: 0,
    federalTax: 0, provincialTax: 0, totalTax: 0, totalBurden: 0,
    effectiveRate: 0, quarterlyEstimate: 0, perDealSetAside: 0,
    projectedDealCount: dealCount, provinceName: province, taxYear,
  };
}

// ── GST/HST utilities ───────────────────────────────────────────────────────

/** GST/HST/QST/PST rate agents charge on commissions, by province.
 *  HST provinces (harmonised): ON 13%, NB/NL/PE 15%, NS 14% (reduced Apr 1, 2025)
 *  QST province: QC GST 5% + QST 9.975% = 14.975%
 *  PST: SK PST does not apply to real estate commission services (not in SK PST
 *    enumerated taxable services list). BC/MB PST also does NOT apply to
 *    residential real estate commissions.
 *  All others: GST 5% only
 *
 *  CRA: canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate.html
 */
export function gstHstRate(province: string): number {
  switch (province) {
    case "ontario":                 return 0.13;
    case "novaScotia":              return 0.14;    // reduced from 15% to 14% Apr 1, 2025 (CRA Notice 342)
    case "newBrunswick":            return 0.15;
    case "newfoundland":            return 0.15;
    case "princeEdwardIsland":      return 0.15;
    case "quebec":                  return 0.14975; // GST + QST
    case "saskatchewan":            return 0.05;    // GST only — SK PST does not apply to real estate commission services
    default:                        return 0.05;    // GST only (AB, BC, MB, territories)
  }
}

/** Human-readable label for the tax type by province */
export function gstHstLabel(province: string): string {
  switch (province) {
    case "ontario":
    case "novaScotia":
    case "newBrunswick":
    case "newfoundland":
    case "princeEdwardIsland":
      return "HST";
    case "quebec":
      return "GST + QST";
    case "saskatchewan":
      return "GST";
    default:
      return "GST";
  }
}
