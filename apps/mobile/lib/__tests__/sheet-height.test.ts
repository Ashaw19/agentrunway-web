/**
 * Sheets size from the window, not a percentage of a wrapper with no height
 * (lib/sheet-height.ts): that capped short sheets at ~326pt and cut off their
 * last rows (the "+" sheet, the Runway Score sheet).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SHEET_MAX_SHARE, scrollToShow, sheetMaxHeight } from "../sheet-height";

describe("sheetMaxHeight", () => {
  it("is 85% of the window by default, a given share of it, or the points given", () => {
    expect(SHEET_MAX_SHARE).toBe(0.85);
    expect(sheetMaxHeight(874)).toBe(743);
    expect(sheetMaxHeight(874, "92%")).toBe(804);
    expect(sheetMaxHeight(874, 400)).toBe(400);
  });

  it("falls back to the default for a share it can't read", () => {
    expect(sheetMaxHeight(874, "x%" as `${number}%`)).toBe(743);
    expect(sheetMaxHeight(874, "0%")).toBe(743);
  });

  it("the Sheet uses it, and no style caps a sheet with a percentage", () => {
    const sheet = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../components/ui/Sheet.tsx"), "utf8");
    expect(sheet).toMatch(/sheetMaxHeight\(/);
    expect(sheet).not.toMatch(/maxHeight:\s*["']\d+%["']/);
  });
});

describe("the field being typed in", () => {
  const view = { y: 100, height: 300 };
  it("stays put when it already shows", () => {
    expect(scrollToShow(40, { y: 150, height: 48 }, view)).toBeNull();
  });
  it("comes up from behind the keyboard, with a little room under it", () => {
    expect(scrollToShow(40, { y: 600, height: 48 }, view)).toBe(40 + 600 + 48 + 16 - 400);
  });
  it("comes down when it is above the sheet's top", () => {
    expect(scrollToShow(200, { y: 20, height: 48 }, view)).toBe(200 - 96);
    expect(scrollToShow(10, { y: 20, height: 48 }, view)).toBe(0);
  });
  it("shows a tall one from its top", () => {
    expect(scrollToShow(0, { y: 500, height: 400 }, view)).toBe(500 - 116);
  });
});

describe("the keyboard", () => {
  const sheet = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../components/ui/Sheet.tsx"), "utf8");
  it("shortens a tall sheet rather than pushing its title and close button off the top", () => {
    expect(sheet).toMatch(/kavWrapper: \{\s*flexShrink: 1/);
    expect(sheet).toContain("flexShrink: 1,\n              },");
  });
  it("brings the field up once the keyboard has stopped moving", () => {
    expect(sheet).toMatch(/keyboardDidShow", \(\) => showFieldNow\.current\(\)/);
  });
});
