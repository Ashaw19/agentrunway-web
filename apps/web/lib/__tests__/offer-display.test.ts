/**
 * The offer screens' pure helpers (app/(app)/crm/offers/offer-display.ts):
 * unknown figures read "Not known yet" (never 0), the win-rate line, the
 * offer form round trip, and which potential deal or listing an offer links
 * to by default. Made-up rows only.
 */

import { describe, expect, it } from "vitest";
import { checkOffer, offerInputFromRow } from "@agent-runway/core/lib/offers";
import {
  UNKNOWN,
  blankOfferForm,
  buyerDealChoices,
  defaultBuyerDealId,
  defaultListingId,
  fmtDay,
  fmtDays,
  fmtMoney,
  fmtMoneyChange,
  fmtPct,
  gapToWinningLine,
  listingAskingPrice,
  lostReasonLabel,
  multipleOfferLine,
  offerFormFromInput,
  offerInputFromForm,
  winRateLine,
} from "@/app/(app)/crm/offers/offer-display";

describe("unknown figures", () => {
  it("read 'Not known yet', never 0", () => {
    expect(fmtDay(null)).toBe(UNKNOWN);
    expect(fmtDays(null)).toBe(UNKNOWN);
    expect(fmtPct(null)).toBe(UNKNOWN);
    expect(fmtMoney(null)).toBe(UNKNOWN);
    expect(fmtMoneyChange(undefined)).toBe(UNKNOWN);
    expect(gapToWinningLine(null)).toBe(UNKNOWN);
  });

  it("a real 0 still shows as 0", () => {
    expect(fmtDays(0)).toBe("0 days");
    expect(fmtPct(0)).toBe("0%");
    expect(fmtMoneyChange(0)).toBe("No change");
  });
});

describe("formatting", () => {
  it("days, with 'so far' while still for sale", () => {
    expect(fmtDays(1)).toBe("1 day");
    expect(fmtDays(12)).toBe("12 days");
    expect(fmtDays(12, true)).toBe("12 days so far");
  });

  it("a date reads with its year", () => {
    expect(fmtDay("2026-03-05")).toMatch(/2026/);
  });

  it("a price change carries its sign", () => {
    expect(fmtMoneyChange(-10000)).toMatch(/^-.*10,000/);
    expect(fmtMoneyChange(5000)).toMatch(/^\+.*5,000/);
  });

  it("the gap to the winning price says above or below", () => {
    expect(gapToWinningLine(3.2)).toBe("The winning price was 3.2% above the offer, on average");
    expect(gapToWinningLine(-1.5)).toBe("The winning price was 1.5% below the offer, on average");
  });
});

describe("winRateLine", () => {
  it("counts decided offers only (accepted + lost)", () => {
    expect(winRateLine({ accepted: 2, lost: 2, winRatePct: 50 })).toBe("Won 2 of 4 decided offers (50%)");
    expect(winRateLine({ accepted: 1, lost: 0, winRatePct: 100 })).toBe("Won 1 of 1 decided offer (100%)");
  });

  it("says so when nothing is decided", () => {
    expect(winRateLine({ accepted: 0, lost: 0, winRatePct: null })).toBe("No offers decided yet");
  });
});

describe("labels", () => {
  it("a lost offer with no reason reads 'Not recorded'", () => {
    expect(lostReasonLabel("not_recorded")).toBe("Not recorded");
    expect(lostReasonLabel("price")).toBe("Price");
  });

  it("multiple-offer situations", () => {
    expect(multipleOfferLine({ multipleOfferCount: 0, multipleOfferWon: 0 })).toBe("None");
    expect(multipleOfferLine({ multipleOfferCount: 3, multipleOfferWon: 1 })).toBe("3 (won 1)");
  });
});

describe("the offer form", () => {
  const base = {
    ...blankOfferForm("buyer", "2026-12-01"),
    pipelineDealId: "deal-1",
    listingAppointmentId: "listing-1",
    propertyAddress: "12 Example St",
    offerPrice: "$350,000",
    listPrice: "359,900",
    competingOffers: "2",
    conditions: ["inspection" as const, "financing" as const],
  };

  it("parses prices and keeps only the link for its side", () => {
    const input = offerInputFromForm(base, "client-1");
    expect(input.offerPrice).toBe(350000);
    expect(input.listPrice).toBe(359900);
    expect(input.competingOffers).toBe(2);
    expect(input.pipelineDealId).toBe("deal-1");
    expect(input.listingAppointmentId).toBeNull();
    expect(checkOffer(input)).toEqual([]);

    const listing = offerInputFromForm({ ...base, side: "listing" }, "client-1");
    expect(listing.pipelineDealId).toBeNull();
    expect(listing.listingAppointmentId).toBe("listing-1");
  });

  it("blank fields are null, not 0", () => {
    const input = offerInputFromForm({ ...base, listPrice: "", escalationCap: "", competingOffers: "" }, "client-1");
    expect(input.listPrice).toBeNull();
    expect(input.escalationCap).toBeNull();
    expect(input.competingOffers).toBeNull();
  });

  it("a price that isn't a number is refused by checkOffer, not saved as 0", () => {
    const input = offerInputFromForm({ ...base, offerPrice: "lots" }, "client-1");
    expect(checkOffer(input).length).toBeGreaterThan(0);
  });

  it("the lost reason goes only on a lost offer, a collapse only on an accepted one", () => {
    const pending = offerInputFromForm({ ...base, lostReason: "price", winningPrice: "360000", collapsedOn: "2026-12-05", collapseCondition: "inspection" }, "c");
    expect(pending.lostReason).toBeNull();
    expect(pending.winningPrice).toBeNull();
    expect(pending.collapsedOn).toBeNull();
    expect(pending.collapseCondition).toBeNull();

    const lost = offerInputFromForm({ ...base, result: "lost", resultDate: "2026-12-02", lostReason: "price", winningPrice: "360000" }, "c");
    expect(lost.lostReason).toBe("price");
    expect(lost.winningPrice).toBe(360000);
    expect(checkOffer(lost)).toEqual([]);

    const fell = offerInputFromForm({ ...base, result: "accepted", collapsedOn: "2026-12-05", collapseCondition: "inspection" }, "c");
    expect(fell.collapsedOn).toBe("2026-12-05");
    expect(checkOffer(fell)).toEqual([]);
  });

  it("round-trips a saved row", () => {
    const row = {
      side: "buyer", client_id: "c", pipeline_deal_id: "deal-1", listing_appointment_id: null, transaction_id: null,
      property_address: "12 Example St", list_price: "359900", offer_price: "350000", escalation_cap: null,
      offer_date: "2026-12-01", competing_offers: 2, conditions: ["inspection"], other_party: "Some Brokerage",
      result: "lost", result_date: "2026-12-03", lost_reason: "competing_offer", winning_price: "365000",
      collapsed_on: null, collapse_condition: null, notes: "",
    };
    const saved = offerInputFromRow(row);
    const again = offerInputFromForm(offerFormFromInput(saved), "c");
    expect(again).toEqual({ ...saved, notes: "" });
  });
});

describe("default links", () => {
  const deals = [
    { id: "old-open", address: "1 A St", stage: "showing", created_at: "2026-01-01T00:00:00Z" },
    { id: "new-open", address: "2 B St", stage: "lead", created_at: "2026-06-01T00:00:00Z" },
    { id: "newest-lost", address: "3 C St", stage: "lost", created_at: "2026-09-01T00:00:00Z" },
  ];

  it("picks the buyer's most recent open potential deal", () => {
    expect(defaultBuyerDealId(deals)).toBe("new-open");
    expect(defaultBuyerDealId([deals[2]])).toBeNull();
  });

  it("offers open potential deals plus the one already linked", () => {
    expect(buyerDealChoices(deals, null).map((d) => d.id)).toEqual(["new-open", "old-open"]);
    expect(buyerDealChoices(deals, "newest-lost").map((d) => d.id)).toEqual(["newest-lost", "new-open", "old-open"]);
  });

  it("picks the latest listing and its asking price", () => {
    const listings = [
      { id: "l1", property_address: "5 D St", appointment_date: "2025-04-01", actual_list_price: 300000, estimated_list_price: 290000 },
      { id: "l2", property_address: "5 D St", appointment_date: "2026-04-01", actual_list_price: null, estimated_list_price: 310000 },
    ];
    expect(defaultListingId(listings)).toBe("l2");
    expect(listingAskingPrice(listings[0])).toBe(300000);
    expect(listingAskingPrice(listings[1])).toBe(310000);
    expect(listingAskingPrice(null)).toBeNull();
  });
});
