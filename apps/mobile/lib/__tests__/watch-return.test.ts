import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAYED_MS, watchReturn } from "../watch-return";

function phone() {
  let listener: ((s: string) => void) | null = null;
  return {
    go: (s: string) => listener?.(s),
    listening: () => listener !== null,
    addEventListener: (_t: "change", l: (s: string) => void) => {
      listener = l;
      return { remove: () => { listener = null; } };
    },
  };
}
const settled = async (p: Promise<void>) => {
  let done = false;
  void p.then(() => { done = true; });
  await Promise.resolve();
  await Promise.resolve();
  return done;
};

describe("watchReturn", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("waits for the trip away and back, however long it takes", async () => {
    const p = phone();
    const { back } = watchReturn(p);
    p.go("inactive");
    p.go("background");
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(await settled(back)).toBe(false);
    p.go("active");
    expect(await settled(back)).toBe(true);
    expect(p.listening()).toBe(false);
  });

  it("a trip that never happened stops waiting", async () => {
    const p = phone();
    const { back } = watchReturn(p);
    p.go("inactive"); // "Open in Outlook?" is up
    vi.advanceTimersByTime(STAYED_MS * 5);
    expect(await settled(back)).toBe(false);
    p.go("active"); // answered with Cancel
    vi.advanceTimersByTime(STAYED_MS);
    expect(await settled(back)).toBe(true);
    expect(p.listening()).toBe(false);
  });
});
