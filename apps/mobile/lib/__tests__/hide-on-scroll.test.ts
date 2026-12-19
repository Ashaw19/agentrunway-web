import { describe, expect, it } from "vitest";
import { afterScroll } from "../hide-on-scroll";

const list = { viewport: 600, content: 2000 };
const run = (ys: number[], size = list) =>
  ys.reduce((was, y) => afterScroll(was, { y, ...size }), { hidden: false, from: 0 }).hidden;

describe("afterScroll", () => {
  it("hides on the way down and comes back on the way up", () => {
    expect(run([20, 100])).toBe(true);
    expect(run([20, 100, 300, 280])).toBe(false);
  });
  it("shows at the top and at the end, where the list leaves room for it", () => {
    expect(run([300, 0])).toBe(false);
    expect(run([300, 1400])).toBe(false);
  });
  it("ignores a move too small to mean anything, but adds slow ones up", () => {
    expect(run([300, 296])).toBe(true);
    expect(run([100, 300, 295, 291])).toBe(false);
  });
  it("never hides over a list that doesn't scroll", () => {
    expect(run([0, 4, 20], { viewport: 600, content: 500 })).toBe(false);
  });
});
