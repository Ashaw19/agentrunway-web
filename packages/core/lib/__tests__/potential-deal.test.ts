/** What each kind of potential deal needs and saves (lib/potential-deal). Made-up people only. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  blankPotentialDeal,
  DONE_LISTING_STATUSES,
  potentialDealFields,
  type PotentialDealForm,
} from "../potential-deal";

const TODAY = "2026-12-19";
const SAM = { id: "c1", name: "Sam Lee" };
const form = (kind: Parameters<typeof blankPotentialDeal>[0], extra: Partial<PotentialDealForm> = {}) =>
  ({ ...blankPotentialDeal(kind, TODAY), ...extra });
const problem = (kind: Parameters<typeof blankPotentialDeal>[0], extra: Partial<PotentialDealForm> = {}) => {
  const out = potentialDealFields(kind, form(kind, extra), TODAY);
  return out.ok ? null : out.problem;
};
const fields = (kind: Parameters<typeof blankPotentialDeal>[0], extra: Partial<PotentialDealForm> = {}) => {
  const out = potentialDealFields(kind, form(kind, extra), TODAY);
  if (!out.ok) throw new Error(out.problem);
  return out.fields;
};

describe("what each kind needs", () => {
  it("a listing appointment needs the address, a buyer a client, a referral a name", () => {
    expect(problem("listing_appointment")).toBe("address_missing");
    expect(problem("listing_appointment", { address: "  " })).toBe("address_missing");
    expect(problem("buyer_prospect")).toBe("buyer_missing");
    expect(problem("referral")).toBe("referred_name_missing");
  });

  it("a typed client has to be picked from the list; a referrer doesn't", () => {
    const typed = { id: null, name: "Sam" };
    expect(problem("buyer_prospect", { client: typed })).toBe("client_not_picked");
    expect(problem("listing_appointment", { address: "1 Elm St", client: typed })).toBe("client_not_picked");
    expect(fields("referral", { referredName: "Dana", referrer: typed })).toMatchObject({ referrer_name: "Sam", referrer_client_id: null });
  });

  it("numbers stay inside what the database accepts", () => {
    const ok = { client: SAM };
    expect(problem("buyer_prospect", { ...ok, commission: "25" })).toBeNull();
    expect(problem("buyer_prospect", { ...ok, commission: "26" })).toBe("commission");
    expect(problem("buyer_prospect", { ...ok, odds: "101" })).toBe("odds");
    expect(problem("buyer_prospect", { ...ok, odds: "-1" })).toBe("odds");
    expect(problem("buyer_prospect", { ...ok, price: "abc" })).toBe("price");
    expect(problem("buyer_prospect", { ...ok, price: "200000000" })).toBe("price");
  });
});

describe("what each kind saves", () => {
  it("a listing appointment: today, 2.5%, 40% and no client unless told otherwise", () => {
    expect(fields("listing_appointment", { address: " 1 Elm St " })).toEqual({
      client_id: null, property_address: "1 Elm St", appointment_date: TODAY, estimated_list_price: null,
      estimated_commission_pct: 0.025, close_odds_pct: 0.4, expected_close_date: null, notes: null,
    });
  });

  it("a listing's go-live date saves when the form asks for it, and is left alone when it doesn't", () => {
    const listing = { address: "1 Elm St" };
    expect(fields("listing_appointment", { ...listing, goLive: "2027-01-31" }).go_live_date).toBe("2027-01-31");
    expect(fields("listing_appointment", { ...listing, goLive: "" }).go_live_date).toBeNull();
    expect(fields("listing_appointment", listing)).not.toHaveProperty("go_live_date");
    expect(fields("buyer_prospect", { client: SAM, goLive: "2027-01-31" })).not.toHaveProperty("go_live_date");
  });

  it("a buyer: blanks go as '' and 0, which the table needs", () => {
    expect(fields("buyer_prospect", { client: SAM })).toEqual({
      client_id: "c1", client_name: "Sam Lee", address: "", estimated_price: 0,
      estimated_commission_pct: 0.025, probability_override: 0.25, expected_close_date: null, notes: "",
    });
  });

  it("a referral: 20% even when the odds are cleared", () => {
    expect(fields("referral", { referredName: "Dana", odds: "", referralType: "seller", date: "2026-12-01" })).toMatchObject({
      referred_person_name: "Dana", referral_type: "seller", referral_date: "2026-12-01", close_odds_pct: 0.2, estimated_price: null,
    });
  });

  it("cleared odds on the other two are left for the engine's default", () => {
    expect(fields("listing_appointment", { address: "1 Elm St", odds: "" }).close_odds_pct).toBeNull();
    expect(fields("buyer_prospect", { client: SAM, odds: "" }).probability_override).toBeNull();
  });

  it("reads prices and percents as people type them, in English and French", () => {
    const read = (price: string, commission: string) => {
      const f = fields("buyer_prospect", { client: SAM, price, commission });
      return [f.estimated_price, f.estimated_commission_pct];
    };
    expect(read("$450,000", "2.5%")).toEqual([450000, 0.025]);
    expect(read("450\u00a0000 $", "2,5")).toEqual([450000, 0.025]);
    expect(read("1,250,000.50", "")).toEqual([1250000.5, 0.025]);
    expect(read("", "7")).toEqual([0, 0.07]);
  });
});

describe("an open listing appointment", () => {
  it("is open by the same statuses as opportunities_v", () => {
    const root = path.resolve(__dirname, "../../../../apps/web/supabase/migrations");
    const last = readdirSync(root).filter((f) => /\.sql$/.test(f)).sort()
      .filter((f) => /VIEW\s+public\.opportunities_v/i.test(readFileSync(path.join(root, f), "utf8"))).at(-1)!;
    const cases = /CASE la\.status([\s\S]*?)END/.exec(readFileSync(path.join(root, last), "utf8"))![1];
    expect([...cases.matchAll(/WHEN '(\w+)'/g)].map((m) => m[1]).sort()).toEqual([...DONE_LISTING_STATUSES].sort());
  });
});
