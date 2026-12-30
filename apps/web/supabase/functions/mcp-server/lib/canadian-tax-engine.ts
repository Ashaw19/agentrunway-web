// CanadianTaxEngine — local copy for mcp-server Edge Function
// Keep in sync with _shared/core/engines/canadian-tax-engine.ts
// ESTIMATE ONLY — Not legal or tax advice.

export type Province =
  | "alberta" | "britishColumbia" | "manitoba" | "newBrunswick"
  | "newfoundland" | "northwestTerritories" | "novaScotia" | "nunavut"
  | "ontario" | "princeEdwardIsland" | "quebec" | "saskatchewan" | "yukon";

const cents = (n: number) => Math.round(n * 100) / 100;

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

// Per-year figures — keep in sync with TAX_TABLES in packages/core/engines/canadian-tax-engine.ts
// (2026 verified 2026-06-26; 2027 verified 2026-12-30, CRA T4127 124th Ed. and T4032-NB).
// apps/web/lib/mcp-server/__tests__/tax-engine-parity.test.ts holds the two together.
interface TaxTables {
  year: number; bpa: number; bpaRate: number; brackets: [number, number][];
  exemption: number; ympe: number; yampe: number;
  cpp1: number; cpp2: number; qpp1: number; qpp2: number;
}
const TAX_TABLES: TaxTables[] = [
  {
    year: 2026, bpa: 16_452, bpaRate: 0.14,
    brackets: [[58_523, 0.14], [117_045, 0.205], [181_440, 0.260], [258_482, 0.290], [Infinity, 0.330]],
    exemption: 3_500, ympe: 74_600, yampe: 85_000,
    cpp1: 0.0595 * 2, cpp2: 0.04 * 2, qpp1: 0.064 * 2, qpp2: 0.04 * 2,
  },
  {
    year: 2027, bpa: 16_879, bpaRate: 0.14,
    brackets: [[60_044, 0.14], [120_088, 0.205], [186_157, 0.260], [265_203, 0.290], [Infinity, 0.330]],
    exemption: 3_500, ympe: 76_700, yampe: 87_400,
    cpp1: 0.0575 * 2, cpp2: 0.04 * 2, qpp1: 0.064 * 2, qpp2: 0.04 * 2, // QPP not checked for 2027
  },
];
function taxTables(year: number): TaxTables {
  const first = TAX_TABLES[0], last = TAX_TABLES[TAX_TABLES.length - 1];
  return TAX_TABLES.find((t) => t.year === year) ?? (year < first.year ? first : last);
}

export function calculate(netIncome: number, province: Province, dealCount: number, year: number): CanadianTaxResult {
  const t = taxTables(year);
  if (netIncome <= 0) return zeroResult(province, dealCount, t.year);
  const { cpp1, cpp2 } = cppContributions(netIncome, province, t);
  const totalCPP = cpp1 + cpp2;
  const cppDeduction = cpp1 * 0.5 + cpp2;
  const fedTaxable = Math.max(0, netIncome - cppDeduction);
  let fedTax = bracketTax(fedTaxable, t.brackets);
  fedTax = Math.max(0, fedTax - t.bpa * t.bpaRate);
  const cppEmployeeHalf = cpp1 * 0.5;
  fedTax = Math.max(0, fedTax - cppEmployeeHalf * t.bpaRate);
  if (province === "quebec") fedTax *= 1.0 - 0.165;
  const provTax = calcProvincialTax(fedTaxable, province, cppEmployeeHalf, t.year);
  const totalTax = fedTax + provTax;
  const totalBurden = totalTax + totalCPP;
  return {
    grossIncome: cents(netIncome),
    cpp1Contribution: cents(cpp1), cpp2Contribution: cents(cpp2), totalCPP: cents(totalCPP),
    federalTax: cents(fedTax), provincialTax: cents(provTax),
    totalTax: cents(totalTax), totalBurden: cents(totalBurden),
    effectiveRate: Math.round((totalBurden / netIncome) * 10000) / 10000,
    quarterlyEstimate: cents(totalBurden / 4),
    perDealSetAside: cents(dealCount > 0 ? totalBurden / dealCount : 0),
    projectedDealCount: dealCount, provinceName: province, taxYear: t.year,
  };
}

function cppContributions(netIncome: number, province: Province, t: TaxTables): { cpp1: number; cpp2: number } {
  const isQuebec = province === "quebec";
  const rate1 = isQuebec ? t.qpp1 : t.cpp1;
  const rate2 = isQuebec ? t.qpp2 : t.cpp2;
  const cpp1Earnings = Math.max(0, Math.min(netIncome, t.ympe) - t.exemption);
  const cpp2Earnings = Math.max(0, Math.min(netIncome, t.yampe) - t.ympe);
  return { cpp1: cpp1Earnings * rate1, cpp2: cpp2Earnings * rate2 };
}

interface ProvincialInfo { basicPersonalAmount: number; lowestRate: number; brackets: [number, number][]; }

function calcProvincialTax(income: number, province: Province, cppEmployeeHalf: number, year: number): number {
  const info = provincialInfo(province, year);
  let tax = bracketTax(income, info.brackets);
  tax = Math.max(0, tax - info.basicPersonalAmount * info.lowestRate);
  if (cppEmployeeHalf > 0) tax = Math.max(0, tax - cppEmployeeHalf * info.lowestRate);
  if (province === "ontario") tax = Math.max(0, tax + ontarioSurtax(tax));
  return Math.max(0, tax);
}

function ontarioSurtax(provTax: number): number {
  let s = 0;
  if (provTax > 5_710) s += (provTax - 5_710) * 0.20;
  if (provTax > 7_307) s += (provTax - 7_307) * 0.36;
  return s;
}

export function bracketTax(income: number, brackets: [number, number][]): number {
  let tax = 0, prev = 0;
  for (const [limit, rate] of brackets) {
    if (income <= prev) break;
    tax += (Math.min(income, limit) - prev) * rate;
    prev = limit;
  }
  return tax;
}

function provincialInfo(province: Province, year: number): ProvincialInfo {
  switch (province) {
    case "alberta": return { basicPersonalAmount: 22_323, lowestRate: 0.08, brackets: [[60_000, 0.08], [151_234, 0.10], [181_481, 0.12], [241_974, 0.13], [362_961, 0.14], [Infinity, 0.15]] };
    case "britishColumbia": return { basicPersonalAmount: 12_932, lowestRate: 0.0506, brackets: [[49_279, 0.0506], [98_560, 0.077], [113_158, 0.105], [137_407, 0.1229], [186_306, 0.147], [259_829, 0.168], [Infinity, 0.205]] };
    case "manitoba": return { basicPersonalAmount: 15_780, lowestRate: 0.108, brackets: [[47_000, 0.108], [100_000, 0.1275], [Infinity, 0.174]] };
    case "newBrunswick":
      if (year >= 2027) return { basicPersonalAmount: 14_019, lowestRate: 0.094, brackets: [[53_693, 0.094], [107_388, 0.14], [198_902, 0.16], [Infinity, 0.195]] }; // NB 2027
      return { basicPersonalAmount: 13_664, lowestRate: 0.094, brackets: [[52_333, 0.094], [104_666, 0.14], [193_861, 0.16], [Infinity, 0.195]] }; // NB 2026
    case "newfoundland": return { basicPersonalAmount: 11_067, lowestRate: 0.087, brackets: [[44_192, 0.087], [88_382, 0.145], [157_792, 0.158], [220_910, 0.178], [282_214, 0.198], [564_429, 0.208], [1_128_858, 0.213], [Infinity, 0.218]] };
    case "northwestTerritories": return { basicPersonalAmount: 17_842, lowestRate: 0.059, brackets: [[51_964, 0.059], [103_930, 0.086], [168_967, 0.122], [Infinity, 0.1405]] };
    case "novaScotia": return { basicPersonalAmount: 11_744, lowestRate: 0.0879, brackets: [[30_507, 0.0879], [61_015, 0.1495], [95_883, 0.1667], [154_650, 0.175], [Infinity, 0.21]] };
    case "nunavut": return { basicPersonalAmount: 19_274, lowestRate: 0.04, brackets: [[54_707, 0.04], [109_413, 0.07], [177_881, 0.09], [Infinity, 0.115]] };
    case "ontario": return { basicPersonalAmount: 12_747, lowestRate: 0.0505, brackets: [[52_886, 0.0505], [105_775, 0.0915], [150_000, 0.1116], [220_000, 0.1216], [Infinity, 0.1316]] };
    case "princeEdwardIsland": return { basicPersonalAmount: 14_650, lowestRate: 0.095, brackets: [[33_328, 0.095], [64_656, 0.1347], [105_000, 0.166], [140_000, 0.1762], [Infinity, 0.19]] };
    case "quebec": return { basicPersonalAmount: 18_571, lowestRate: 0.14, brackets: [[53_255, 0.14], [106_495, 0.19], [129_590, 0.24], [Infinity, 0.2575]] };
    case "saskatchewan": return { basicPersonalAmount: 19_491, lowestRate: 0.105, brackets: [[53_463, 0.105], [152_750, 0.125], [Infinity, 0.145]] };
    case "yukon": return { basicPersonalAmount: 16_452, lowestRate: 0.064, brackets: [[58_523, 0.064], [117_045, 0.09], [181_440, 0.109], [500_000, 0.128], [Infinity, 0.15]] }; // YT 2026 (federal-aligned)
  }
}

function zeroResult(province: Province, dealCount: number, taxYear: number): CanadianTaxResult {
  return { grossIncome: 0, cpp1Contribution: 0, cpp2Contribution: 0, totalCPP: 0, federalTax: 0, provincialTax: 0, totalTax: 0, totalBurden: 0, effectiveRate: 0, quarterlyEstimate: 0, perDealSetAside: 0, projectedDealCount: dealCount, provinceName: province, taxYear };
}
