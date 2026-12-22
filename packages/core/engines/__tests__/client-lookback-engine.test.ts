/**
 * The client look-back engine. Synthetic offers only.
 */
import { describe, expect, it } from "vitest";
import {
  buyerLookback,
  lookbackTotalsByYear,
  median,
  offerStats,
  sellerLookback,
} from "../client-lookback-engine";
import type { Offer } from "../../types/database";

let n = 0;
const offer = (over: Partial<Offer> = {}): Offer => ({
  id: `o-${++n}`, user_id: "u", side: "buyer", client_id: "c", pipeline_deal_id: null, listing_appointment_id: null,
  transaction_id: null, property_address: "1 A St", list_price: 400000, offer_price: 390000, escalation_cap: null,
  offer_date: "2026-05-01", competing_offers: null, conditions: [], other_party: null, result: "pending",
  result_date: null, lost_reason: null, winning_price: null, collapsed_on: null, collapse_condition: null,
  notes: "", created_at: "", updated_at: "", ...over,
});

describe("offerStats", () => {
  it("counts only decided offers in the win rate", () => {
    const s = offerStats([
      offer({ result: "accepted" }),
      offer({ result: "lost", lost_reason: "price" }),
      offer({ result: "lost", lost_reason: "price" }),
      offer({ result: "lost" }),
      offer({ result: "withdrawn" }),
      offer({ result: "pending" }),
      offer({ result: "countered" }),
    ]);
    expect(s.written).toBe(7);
    expect(s.winRatePct).toBe(25);
    expect(s.open).toBe(2);
    expect(s.withdrawn).toBe(1);
    expect(s.lostReasons).toEqual([{ reason: "price", count: 2 }, { reason: "not_recorded", count: 1 }]);
  });
  it("is null, not 0, when nothing is decided", () => {
    const s = offerStats([offer()]);
    expect(s.winRatePct).toBeNull();
    expect(s.collapseRatePct).toBeNull();
    expect(offerStats([]).avgOfferToListPct).toBeNull();
  });
  it("works out offer to list, the gap to the winning price, multiple offers and collapses", () => {
    const s = offerStats([
      offer({ list_price: 400000, offer_price: 400000, result: "accepted", competing_offers: 2, conditions: ["financing"], collapsed_on: "2026-05-10", collapse_condition: "financing" }),
      offer({ list_price: 400000, offer_price: 380000, result: "lost", winning_price: 399000, competing_offers: 3 }),
      offer({ list_price: null, offer_price: 300000, result: "accepted" }),
    ]);
    expect(s.avgOfferToListPct).toBe(97.5);
    expect(s.avgGapToWinningPct).toBe(5); // (399000-380000)/380000 = 5.0%
    expect(s.multipleOfferCount).toBe(2);
    expect(s.multipleOfferWon).toBe(1);
    expect(s.multipleOfferWinRatePct).toBe(50);
    expect(s.collapsed).toBe(1);
    expect(s.collapsedByCondition).toEqual([{ condition: "financing", count: 1 }]);
    expect(s.collapseRatePct).toBe(50);
  });
});

describe("buyerLookback", () => {
  it("dates the buyer's path and uses the accepted offer that held", () => {
    const lb = buyerLookback({
      client: { created_at: "2026-03-01T14:00:00Z", first_contacted_at: "2026-02-20T14:00:00Z" },
      firstActivityAt: "2026-02-25T14:00:00Z",
      showings: [{ showing_date: "2026-03-05" }, { showing_date: "2026-03-01" }, { showing_date: "2026-03-12" }, { showing_date: "2026-03-20" }],
      offers: [
        offer({ offer_date: "2026-03-13", result: "accepted", collapsed_on: "2026-03-25", collapse_condition: "inspection" }),
        offer({ offer_date: "2026-04-02", result: "accepted", result_date: "2026-04-03", list_price: 400000, offer_price: 410000 }),
      ],
      closeDate: "2026-05-15",
      today: "2026-12-20",
    });
    expect(lb.firstContact).toBe("2026-02-20");
    expect(lb.firstShowing).toBe("2026-03-01");
    expect(lb.firstOffer).toBe("2026-03-13");
    expect(lb.acceptedOffer).toBe("2026-04-03");
    expect(lb.daysToAcceptedOffer).toBe(42);
    expect(lb.daysFirstShowingToAccepted).toBe(33);
    expect(lb.daysToClose).toBe(84);
    expect(lb.showingsPerOffer).toBe(2);
    expect(lb.acceptedOfferToListPct).toBe(102.5);
    expect(lb.offers.collapsedByCondition).toEqual([{ condition: "inspection", count: 1 }]);
    expect(lb.finished).toBe(true);
  });
  it("leaves unknowns null and isn't finished before closing", () => {
    const lb = buyerLookback({ client: { created_at: "2026-03-01T14:00:00Z" }, showings: [], offers: [], today: "2026-12-20" });
    expect(lb.firstShowing).toBeNull();
    expect(lb.daysToFirstShowing).toBeNull();
    expect(lb.showingsPerOffer).toBeNull();
    expect(lb.finished).toBe(false);
  });
  it("reads a late-evening UTC timestamp as the Atlantic day", () => {
    const lb = buyerLookback({ client: { created_at: "2026-03-02T02:00:00Z" }, showings: [], offers: [], today: "2026-12-20" });
    expect(lb.firstContact).toBe("2026-03-01");
  });
});

describe("sellerLookback", () => {
  const listing = { appointment_date: "2026-04-01", listing_agreement_date: "2026-04-05", actual_list_price: 300000, actual_sale_price: null, status: "active" };
  it("counts days on market to the accepted offer, and the price path", () => {
    const lb = sellerLookback({
      listing: { ...listing, actual_list_price: 289000 },
      showings: [{ showing_date: "2026-04-10", interest: "strong" }, { showing_date: "2026-04-12", interest: null }],
      offers: [offer({ side: "listing", offer_date: "2026-05-01", offer_price: 285000, result: "accepted", competing_offers: 0 })],
      priceChanges: [
        { changed_on: "2026-04-20", old_price: 300000, new_price: 295000 },
        { changed_on: "2026-04-27", old_price: 295000, new_price: 289000 },
      ],
      today: "2026-12-20",
    });
    expect(lb.daysOnMarket).toBe(26);
    expect(lb.stillForSale).toBe(false);
    expect(lb.firstListPrice).toBe(300000);
    expect(lb.finalListPrice).toBe(289000);
    expect(lb.totalPriceChange).toBe(-11000);
    expect(lb.salePrice).toBe(285000);
    expect(lb.saleToListPct).toBe(98.6);
    expect(lb.saleToFirstListPct).toBe(95);
    expect(lb.showingsWithStrongInterest).toBe(1);
  });
  it("counts to today while still for sale, with no sale figures", () => {
    const lb = sellerLookback({ listing, showings: [], offers: [], priceChanges: [], today: "2026-04-15" });
    expect(lb.stillForSale).toBe(true);
    expect(lb.daysOnMarket).toBe(10);
    expect(lb.salePrice).toBeNull();
    expect(lb.saleToListPct).toBeNull();
    expect(lb.finished).toBe(false);
  });
  it("is finished when the listing expired, with no days on market", () => {
    const lb = sellerLookback({ listing: { ...listing, status: "expired" }, showings: [], offers: [], priceChanges: [], today: "2026-12-20" });
    expect(lb.finished).toBe(true);
    expect(lb.daysOnMarket).toBeNull();
  });
});

describe("sellerLookback, review fixes", () => {
  const booked = { appointment_date: "2026-10-01", listing_agreement_date: null, actual_list_price: null, estimated_list_price: 350000, actual_sale_price: null, status: "scheduled" };
  it("never counts days on market for a booked appointment that didn't list", () => {
    const lb = sellerLookback({ listing: booked, showings: [], offers: [], priceChanges: [], today: "2026-12-20" });
    expect(lb.listed).toBeNull();
    expect(lb.daysOnMarket).toBeNull();
    expect(lb.stillForSale).toBe(false);
  });
  it("counts from the listing agreement even while the status still says scheduled", () => {
    const lb = sellerLookback({ listing: { ...booked, listing_agreement_date: "2026-12-01" }, showings: [], offers: [], priceChanges: [], today: "2026-12-20" });
    expect(lb.daysOnMarket).toBe(19);
    expect(lb.stillForSale).toBe(true);
  });
  it("counts from the day it went live, and not at all before that", () => {
    const at = (over: object) => sellerLookback({ listing: { ...booked, ...over }, showings: [], offers: [], priceChanges: [], today: "2026-12-20" });
    expect(at({ status: "active", listing_agreement_date: "2026-11-01", go_live_date: "2026-12-10" })).toMatchObject({ listed: "2026-12-10", daysOnMarket: 10 });
    expect(at({ listing_agreement_date: "2026-12-01", go_live_date: "2027-01-31" })).toMatchObject({ listed: null, daysOnMarket: null, stillForSale: false });
    expect(at({ go_live_date: "2027-01-31" }).daysOnMarket).toBeNull();
  });
  it("takes the estimate as the first price when the first change has no old price", () => {
    const lb = sellerLookback({
      listing: { ...booked, status: "active", actual_list_price: 380000, estimated_list_price: 400000 },
      showings: [], offers: [],
      priceChanges: [{ changed_on: "2026-11-01", old_price: null, new_price: 380000 }],
      today: "2026-12-20",
    });
    expect(lb.firstListPrice).toBe(400000);
    expect(lb.totalPriceChange).toBe(-20000);
  });
});

describe("lookbackTotalsByYear, review fixes", () => {
  it("puts an ended listing with no closing in the year it listed, never the year it's viewed", () => {
    const expired = sellerLookback({
      listing: { appointment_date: "2023-03-01", listing_agreement_date: "2023-03-05", actual_list_price: 300000, status: "expired" },
      showings: [], offers: [], priceChanges: [], today: "2026-12-20",
    });
    const neverListed = sellerLookback({
      listing: { appointment_date: "2023-03-01", status: "lost" }, showings: [], offers: [], priceChanges: [], today: "2026-12-20",
    });
    const years = lookbackTotalsByYear({ buyers: [], sellers: [expired, neverListed], buyerOffers: [], listingOffers: [], today: "2026-12-20" });
    expect(years.map((y) => y.year)).toEqual([2023]);
    expect(years[0].sellersFinished).toBe(1);
  });
});

describe("median", () => {
  it("handles odd, even and empty lists", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([null, undefined])).toBeNull();
  });
});

describe("lookbackTotalsByYear", () => {
  it("puts finished clients in the year they finished and offers in the year written", () => {
    const b2025 = buyerLookback({
      client: { created_at: "2025-01-01T15:00:00Z" }, showings: [{ showing_date: "2025-01-10" }],
      offers: [offer({ offer_date: "2025-01-20", result: "accepted" })], closeDate: "2025-03-01", today: "2026-12-20",
    });
    const b2026 = buyerLookback({
      client: { created_at: "2026-01-01T15:00:00Z" }, showings: [{ showing_date: "2026-01-05" }, { showing_date: "2026-01-06" }, { showing_date: "2026-01-07" }],
      offers: [offer({ offer_date: "2026-01-11", result: "accepted" })], closeDate: "2026-03-01", today: "2026-12-20",
    });
    const unfinished = buyerLookback({ client: { created_at: "2026-06-01T15:00:00Z" }, showings: [], offers: [], today: "2026-12-20" });
    const years = lookbackTotalsByYear({
      buyers: [b2025, b2026, unfinished], sellers: [],
      buyerOffers: [offer({ offer_date: "2025-01-20", result: "accepted" }), offer({ offer_date: "2026-01-11", result: "accepted" }), offer({ offer_date: "2026-07-01", result: "lost" })],
      listingOffers: [], today: "2026-12-20",
    });
    expect(years.map((y) => y.year)).toEqual([2026, 2025]);
    expect(years[0].buyersFinished).toBe(1);
    expect(years[0].avgDaysToConvertBuyer).toBe(10);
    expect(years[0].avgShowingsPerBuyer).toBe(3);
    expect(years[0].buyerOffers.winRatePct).toBe(50);
    expect(years[1].avgDaysToConvertBuyer).toBe(19);
  });
});
