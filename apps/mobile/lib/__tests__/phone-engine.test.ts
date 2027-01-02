/**
 * The iPhone app runs on Hermes, which has Intl.DateTimeFormat, NumberFormat
 * and Collator only. The others exist in Node, so a test passes and the phone
 * crashes ("undefined cannot be used as a constructor"). None may be used in
 * code the phone runs.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const MOBILE = join(__dirname, "../..");
const ROOTS = [MOBILE, join(MOBILE, "../../packages/core"), join(MOBILE, "../../packages/i18n")];
const SKIP = new Set(["node_modules", "__tests__", "ios", "android", "dist", ".expo", "tests"]);
const MISSING = /\bIntl\s*\.\s*(RelativeTimeFormat|PluralRules|ListFormat|DisplayNames|Segmenter|DurationFormat|Locale)\b|\.formatRange(ToParts)?\s*\(/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx|js)$/.test(name) && !/\.(test|d)\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("what the phone's JavaScript engine has", () => {
  it("uses no Intl feature the iPhone is missing", () => {
    const all = ROOTS.flatMap(files);
    expect(all.length).toBeGreaterThan(200);
    const code = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(all.filter((path) => MISSING.test(code(path))).map((path) => relative(MOBILE, path))).toEqual([]);
  });
});
