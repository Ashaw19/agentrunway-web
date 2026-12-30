/**
 * Every estimate in the app names the year its income falls in (2026-12-30).
 * The engine falls back to TAX_YEAR when no year is passed, which is right for
 * the public pages only: a screen that left it out would keep last year's
 * brackets after January 1 without any error.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../../../..");
/** Function name → number of arguments, the year included. */
const ARITY: Record<string, number> = {
  calculate: 4, calculateTax: 4, calculateCanadianTax: 4, calcPersonalTax: 4, calculatePersonalTax: 4,
  marginalRate: 3, deductionTaxRate: 3,
};
/** The public estimator and the articles' figures are on TAX_YEAR. */
const PUBLIC = ["apps/web/app/tools/", "packages/core/tax-copy/engine-"];

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return /node_modules|__tests__|\.next/.test(e.name) ? [] : files(path);
    return /\.tsx?$/.test(e.name) && !/\.(test|eval)\./.test(e.name) ? [path] : [];
  });
}

/** Top-level arguments of the call whose "(" is at `open`. */
function args(src: string, open: number): string[] {
  let depth = 0, start = open + 1;
  const out: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { if (--depth === 0) { out.push(src.slice(start, i)); break; } }
    else if (c === "," && depth === 1) { out.push(src.slice(start, i)); start = i + 1; }
  }
  return out.map((a) => a.trim()).filter(Boolean);
}

const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

function missing(src: string): string[] {
  const code = strip(src);
  if (!/canadian-tax-engine|tax-optimization-engine|corporate-tax-engine/.test(src)) return [];
  const bad: string[] = [];
  for (const m of code.matchAll(/(?<![\w.`]|function )(\w+)\(/g)) {
    const open = m.index! + m[0].length - 1;
    if (m[1] === "calculateCorporateTax") {
      const [a] = args(code, open);
      if (a?.startsWith("{") && !/\btaxYear\b/.test(a)) bad.push(m[1]);
    } else if (ARITY[m[1]] && args(code, open).length < ARITY[m[1]]) bad.push(`${m[1]}(${args(code, open).join(", ")})`);
  }
  return bad;
}

describe("tax estimates pass their year", () => {
  it("the check sees a missing year", () => {
    expect(missing(`import "canadian-tax-engine"; const t = calculateTax(net, p, Math.max(n, 1));`)).toHaveLength(1);
    expect(missing(`import "corporate-tax-engine"; calculateCorporateTax({ corporateIncome: 1 })`)).toHaveLength(1);
    expect(missing(`import "canadian-tax-engine"; marginalRate(net, p, year)`)).toEqual([]);
  });

  it("no caller leaves it out", () => {
    const all = ["apps/web/app", "apps/web/lib", "apps/web/components", "apps/web/supabase/functions", "apps/mobile", "packages/core"].flatMap(files);
    const found = all
      .map((f) => relative(ROOT, join(ROOT, f)))
      .filter((f) => !PUBLIC.some((p) => f.startsWith(p)))
      .flatMap((f) => missing(readFileSync(join(ROOT, f), "utf8")).map((c) => `${f}: ${c}`));
    expect(found).toEqual([]);
  });
});
