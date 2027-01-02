/** Flight Control's "Already in touch?" sheet: its wording, and the clock on both themes. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUARDED_LOCALES } from "./guarded-locales";

const app = join(__dirname, "../..");
const read = (p: string) => readFileSync(join(app, p), "utf8");

describe("the reach out sheet", () => {
  const sheet = read("components/outreach/ReachOutSheet.tsx") + read("app/(app)/profile/outreach.tsx");
  const keys = [...new Set([...sheet.matchAll(/"((?:reachOut|contact)\.[A-Za-z.]+)"/g)].map((m) => m[1]))];

  it.each(GUARDED_LOCALES)("has its words in %s", (locale) => {
    const words = JSON.parse(readFileSync(join(app, `../../packages/i18n/mobile/${locale}/clients.json`), "utf8"));
    expect(keys.length).toBeGreaterThan(12);
    for (const key of keys) {
      const word = key.split(".").reduce((o: any, k) => o?.[k], words);
      expect(typeof word, key).toBe("string");
      expect(word, key).not.toContain("\u2014");
    }
  });
});

describe("the clock and battery", () => {
  it("every Stack says which colour they are (left out, iOS shows white on the light theme)", () => {
    for (const layout of ["app/(app)/_layout.tsx", "app/(auth)/_layout.tsx"]) {
      expect(read(layout), layout).toMatch(/screenOptions=\{\{[\s\S]*?statusBarStyle:/);
    }
  });
});
