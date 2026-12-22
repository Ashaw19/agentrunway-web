import { describe, expect, it } from "vitest";
import { goLiveDateFor, isComingSoon, missedGoLive } from "../listing-go-live";

const TODAY = "2026-12-22";

describe("listing go-live date", () => {
  it("coming soon is scheduled with a date today or later", () => {
    expect(isComingSoon({ status: "scheduled", go_live_date: "2027-01-31" }, TODAY)).toBe(true);
    expect(isComingSoon({ status: "scheduled", go_live_date: TODAY }, TODAY)).toBe(true);
    expect(isComingSoon({ status: "scheduled", go_live_date: null }, TODAY)).toBe(false);
    expect(isComingSoon({ status: "active", go_live_date: "2027-01-31" }, TODAY)).toBe(false);
  });

  it("missed is scheduled with a date that has passed", () => {
    expect(missedGoLive({ status: "scheduled", go_live_date: "2026-12-21" }, TODAY)).toBe("2026-12-21");
    expect(missedGoLive({ status: "scheduled", go_live_date: TODAY }, TODAY)).toBeNull();
    expect(missedGoLive({ status: "active", go_live_date: "2026-12-21" }, TODAY)).toBeNull();
    expect(missedGoLive({ status: "scheduled" }, TODAY)).toBeNull();
  });

  it("marking it active saves today, unless the day it went live is on record", () => {
    expect(goLiveDateFor("active", null, TODAY)).toBe(TODAY);
    expect(goLiveDateFor("active", "2027-01-31", TODAY)).toBe(TODAY);
    expect(goLiveDateFor("active", "2026-12-10", TODAY)).toBe("2026-12-10");
    expect(goLiveDateFor("scheduled", "2027-01-31", TODAY)).toBe("2027-01-31");
    expect(goLiveDateFor("sold", null, TODAY)).toBeNull();
  });
});
