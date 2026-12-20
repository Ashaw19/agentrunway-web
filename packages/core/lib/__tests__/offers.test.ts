/**
 * Offers, listing showings and price changes: checks (offers.ts), writers
 * (offer-writers.ts) and the look-back loader. Synthetic rows only.
 */
import { describe, expect, it } from "vitest";
import {
  checkOffer,
  checkPriceChange,
  hasCivicNumber,
  NO_CIVIC_NUMBER_WARNING,
  offerRow,
  stageAfterOffer,
  type OfferInput,
} from "../offers";
import { deleteOffer, updateOffer, writeListingShowing, writeOffer, writePriceChange } from "../offer-writers";
import { loadClientLookback, loadLookbackTotals } from "../client-lookback-loader";
import { fakeDb, type Row } from "./helpers/capture-fake-db";

const USER = "user-1";
const BUYER = { id: "c-b", user_id: USER, name: "Pat Buyer", created_at: "2026-03-01T15:00:00Z", first_contacted_at: null };
const SELLER = { id: "c-s", user_id: USER, name: "Lee Seller", created_at: "2026-02-01T15:00:00Z", first_contacted_at: null };
const DEAL = { id: "d-1", user_id: USER, client_id: "c-b", side: "buyer", stage: "showing", address: "" };
const LISTING = {
  id: "l-1", user_id: USER, client_id: "c-s", property_address: "55 Main St", appointment_date: "2026-04-01",
  listing_agreement_date: "2026-04-03", estimated_list_price: 300000, actual_list_price: 310000, actual_sale_price: null, status: "active",
};

const seed = (extra: Record<string, Row[]> = {}) => ({
  clients: [BUYER, SELLER], pipeline_deals: [DEAL], listing_appointments: [LISTING],
  offers: [], listing_showings: [], listing_price_changes: [], property_showings: [],
  client_records: [], contact_activities: [], transactions: [], ...extra,
});

const offer = (over: Partial<OfferInput> = {}): OfferInput => ({
  side: "buyer", clientId: "c-b", pipelineDealId: "d-1", propertyAddress: "12 King St",
  listPrice: 300000, offerPrice: 295000, offerDate: "2026-05-01", ...over,
});

describe("hasCivicNumber", () => {
  it.each([
    ["12 King St", true], ["Unit 4, 55 Main St", true], ["1203 Route 111", true], ["12A Elm St", true],
    ["King Street", false], ["", false], [null, false], ["Rothesay", false],
  ])("%s → %s", (address, expected) => {
    expect(hasCivicNumber(address as string | null)).toBe(expected);
  });
});

describe("checkOffer", () => {
  it("accepts a plain offer", () => {
    expect(checkOffer(offer())).toEqual([]);
  });
  it("asks for the client, address and price", () => {
    const p = checkOffer(offer({ clientId: "", propertyAddress: " ", offerPrice: null }));
    expect(p).toContain("Pick the client first.");
    expect(p).toContain("Add the property address.");
    expect(p).toContain("Add the offer price.");
  });
  it("refuses a lost reason on an offer that didn't lose, and a collapse on one not accepted", () => {
    expect(checkOffer(offer({ result: "pending", lostReason: "price" }))).toContain("A reason it lost only goes on a lost offer.");
    expect(checkOffer(offer({ result: "lost", collapsedOn: "2026-05-09", collapseCondition: "inspection" })))
      .toContain("Only an accepted offer can fall through.");
  });
  it("needs both the day and the condition for a collapse", () => {
    expect(checkOffer(offer({ result: "accepted", collapsedOn: "2026-05-09" }))).toContain("Pick the condition it fell through on.");
    expect(checkOffer(offer({ result: "accepted", collapseCondition: "financing" }))).toContain("Add the day it fell through.");
  });
  it("refuses an escalation cap below the offer, a bad date and an unknown condition", () => {
    const p = checkOffer(offer({ escalationCap: 290000, offerDate: "2026-02-30", conditions: ["pool" as never] }));
    expect(p).toContain("The escalation cap is below the offer price.");
    expect(p).toContain("The offer date isn't a real date.");
    expect(p.some((x) => x.includes("pool"))).toBe(true);
  });
  it("refuses a result date before the offer", () => {
    expect(checkOffer(offer({ result: "lost", resultDate: "2026-04-01" }))).toContain("The result date is before the offer date.");
  });
});

describe("offerRow", () => {
  it("drops fields that don't fit the result and removes repeated conditions", () => {
    const row = offerRow(offer({ result: "accepted", conditions: ["inspection", "inspection"], lostReason: null, winningPrice: null }), USER, "o-1");
    expect(row.conditions).toEqual(["inspection"]);
    expect(row.lost_reason).toBeNull();
    expect(row.winning_price).toBeNull();
    expect(row.result).toBe("accepted");
  });
});

describe("stageAfterOffer", () => {
  it("moves forward only", () => {
    expect(stageAfterOffer("showing", { result: "pending", conditions: [] })).toBe("offer");
    expect(stageAfterOffer("offer", { result: "accepted", conditions: ["financing"] })).toBe("conditional");
    expect(stageAfterOffer("offer", { result: "accepted", conditions: [] })).toBe("firm");
    expect(stageAfterOffer("conditional", { result: "lost", conditions: [] })).toBeNull();
    expect(stageAfterOffer("firm", { result: "accepted", conditions: ["inspection"] })).toBeNull();
  });
  it("never touches a lost or closed potential deal, and a collapse never moves it", () => {
    expect(stageAfterOffer("lost", { result: "accepted", conditions: [] })).toBeNull();
    expect(stageAfterOffer("closed", { result: "pending", conditions: [] })).toBeNull();
    expect(stageAfterOffer("offer", { result: "accepted", conditions: ["inspection"], collapsedOn: "2026-05-09" })).toBeNull();
  });
});

describe("writeOffer", () => {
  it("saves the offer and moves the buyer's potential deal to offer", async () => {
    const { db, tables } = fakeDb(seed());
    const out = await writeOffer(db, USER, offer(), { id: "o-1" });
    expect(out.ok).toBe(true);
    expect(out.stageMovedTo).toBe("offer");
    expect(out.warnings).toEqual([]);
    expect(tables.offers).toHaveLength(1);
    expect(tables.pipeline_deals[0].stage).toBe("offer");
  });
  it("saves once when the same write is replayed", async () => {
    const { db, tables } = fakeDb(seed());
    await writeOffer(db, USER, offer(), { id: "o-1" });
    const again = await writeOffer(db, USER, offer(), { id: "o-1" });
    expect(again.ok).toBe(true);
    expect(again.alreadySaved).toBe(true);
    expect(tables.offers).toHaveLength(1);
  });
  it("warns, but saves, when the address has no civic number", async () => {
    const { db } = fakeDb(seed());
    const out = await writeOffer(db, USER, offer({ propertyAddress: "King Street" }));
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([NO_CIVIC_NUMBER_WARNING]);
  });
  it("refuses a client that isn't the user's", async () => {
    const { db, tables } = fakeDb(seed());
    const out = await writeOffer(db, USER, offer({ clientId: "someone-else" }));
    expect(out.ok).toBe(false);
    expect(tables.offers).toHaveLength(0);
  });
  it("never moves a listing offer's potential deal", async () => {
    const { db, tables } = fakeDb(seed());
    const out = await writeOffer(db, USER, offer({ side: "listing", clientId: "c-s", pipelineDealId: null, listingAppointmentId: "l-1" }));
    expect(out.ok).toBe(true);
    expect(out.stageMovedTo).toBeUndefined();
    expect(tables.pipeline_deals[0].stage).toBe("showing");
  });
});

describe("updateOffer", () => {
  it("records an accepted result and moves the potential deal to conditional", async () => {
    const { db, tables } = fakeDb(seed());
    await writeOffer(db, USER, offer({ conditions: ["inspection"] }), { id: "o-1" });
    const out = await updateOffer(db, USER, "o-1", { result: "accepted", resultDate: "2026-05-02" });
    expect(out.ok).toBe(true);
    expect(tables.offers[0].result).toBe("accepted");
    expect(tables.pipeline_deals[0].stage).toBe("conditional");
  });
  it("clears a lost reason when the result changes away from lost", async () => {
    const { db, tables } = fakeDb(seed());
    await writeOffer(db, USER, offer({ result: "lost", lostReason: "price", winningPrice: 305000 }), { id: "o-1" });
    const out = await updateOffer(db, USER, "o-1", { result: "accepted" });
    expect(out.ok).toBe(true);
    expect(tables.offers[0].lost_reason).toBeNull();
    expect(tables.offers[0].winning_price).toBeNull();
  });
  it("refuses a lost reason sent with a result that isn't lost", async () => {
    const { db, tables } = fakeDb(seed());
    await writeOffer(db, USER, offer(), { id: "o-1" });
    const out = await updateOffer(db, USER, "o-1", { result: "accepted", lostReason: "price" });
    expect(out.ok).toBe(false);
    expect(out.message).toContain("A reason it lost only goes on a lost offer.");
    expect(tables.offers[0].result).toBe("pending");
  });
  it("records a collapse on an accepted offer", async () => {
    const { db, tables } = fakeDb(seed());
    await writeOffer(db, USER, offer({ result: "accepted", conditions: ["financing"] }), { id: "o-1" });
    const out = await updateOffer(db, USER, "o-1", { collapsedOn: "2026-05-10", collapseCondition: "financing" });
    expect(out.ok).toBe(true);
    expect(tables.offers[0].collapse_condition).toBe("financing");
  });
  it("says so when the offer isn't there", async () => {
    const { db } = fakeDb(seed());
    expect((await updateOffer(db, USER, "nope", { result: "lost" })).ok).toBe(false);
  });
});

describe("deleteOffer", () => {
  it("deletes only the user's own offer", async () => {
    const { db, tables } = fakeDb(seed({ offers: [{ id: "o-x", user_id: "other" }] }));
    expect((await deleteOffer(db, USER, "o-x")).ok).toBe(false);
    expect(tables.offers).toHaveLength(1);
  });
});

describe("listing showings and price changes", () => {
  it("saves a showing", async () => {
    const { db, tables } = fakeDb(seed());
    const out = await writeListingShowing(db, USER, { clientId: "c-s", listingAppointmentId: "l-1", showingDate: "2026-04-10", interest: "strong" });
    expect(out.ok).toBe(true);
    expect(tables.listing_showings[0].interest).toBe("strong");
  });
  it("keeps the listing's old price and sets the new one", async () => {
    const { db, tables } = fakeDb(seed());
    const out = await writePriceChange(db, USER, { clientId: "c-s", listingAppointmentId: "l-1", changedOn: "2026-05-01", newPrice: 299000 });
    expect(out.ok).toBe(true);
    expect(tables.listing_price_changes[0].old_price).toBe(310000);
    expect(tables.listing_appointments[0].actual_list_price).toBe(299000);
  });
  it("asks for a new price", () => {
    expect(checkPriceChange({ clientId: "c-s", changedOn: "2026-05-01", newPrice: 0 })).toContain("Add the new price.");
  });
});

describe("loadClientLookback", () => {
  it("builds a buyer look-back from offers, showings and the closing", async () => {
    const { db } = fakeDb(seed({
      property_showings: [
        { id: "s1", user_id: USER, client_id: "c-b", showing_date: "2026-03-10" },
        { id: "s2", user_id: USER, client_id: "c-b", showing_date: "2026-03-20" },
        { id: "s3", user_id: USER, client_id: "c-b", showing_date: "2026-04-02" },
      ],
      client_records: [{ id: "r1", user_id: USER, client_id: "c-b", side: "buyer", close_date: "2026-06-15" }],
    }));
    await writeOffer(db, USER, offer({ offerDate: "2026-04-01", result: "lost", lostReason: "price" }), { id: "o-1" });
    await writeOffer(db, USER, offer({ offerDate: "2026-04-05", result: "accepted", resultDate: "2026-04-06" }), { id: "o-2" });
    const lb = await loadClientLookback(db, USER, "c-b", "2026-12-20");
    expect(lb.buyer).not.toBeNull();
    expect(lb.buyer!.showings).toBe(3);
    expect(lb.buyer!.offers.written).toBe(2);
    expect(lb.buyer!.offers.winRatePct).toBe(50);
    expect(lb.buyer!.daysToAcceptedOffer).toBe(36); // 03-01 → 04-06
    expect(lb.buyer!.closed).toBe("2026-06-15");
    expect(lb.buyer!.finished).toBe(true);
    expect(lb.sellers).toEqual([]);
  });
  it("builds a seller look-back for the listing", async () => {
    const { db } = fakeDb(seed({
      listing_showings: [
        { id: "ls1", user_id: USER, client_id: "c-s", listing_appointment_id: "l-1", showing_date: "2026-04-05", interest: "some" },
        { id: "ls2", user_id: USER, client_id: "c-s", listing_appointment_id: null, showing_date: "2026-04-08", interest: "strong" },
      ],
    }));
    await writeOffer(db, USER, offer({
      side: "listing", clientId: "c-s", pipelineDealId: null, listingAppointmentId: "l-1", propertyAddress: "55 Main St",
      listPrice: 310000, offerPrice: 305000, offerDate: "2026-04-20", result: "accepted", competingOffers: 1,
    }));
    const lb = await loadClientLookback(db, USER, "c-s", "2026-12-20");
    expect(lb.buyer).toBeNull();
    expect(lb.sellers).toHaveLength(1);
    const s = lb.sellers[0].lookback;
    expect(s.showings).toBe(2); // the one with no listing goes with the latest listing
    expect(s.daysOnMarket).toBe(17); // 04-03 → 04-20
    expect(s.salePrice).toBe(305000);
    expect(s.saleToListPct).toBe(98.4);
    expect(s.multipleOfferSituations).toBe(1);
  });
});

describe("review fixes", () => {
  it("doesn't take a repeat buyer's old purchase as this search's closing", async () => {
    const { db } = fakeDb(seed({
      clients: [{ ...BUYER, created_at: "2019-05-01T15:00:00Z", first_contacted_at: "2019-05-01T15:00:00Z" }, SELLER],
      pipeline_deals: [{ ...DEAL, created_at: "2026-03-01T15:00:00Z" }],
      property_showings: [{ id: "s1", user_id: USER, client_id: "c-b", showing_date: "2026-03-10" }],
      client_records: [{ id: "r1", user_id: USER, client_id: "c-b", side: "buyer", close_date: "2021-06-30" }],
      contact_activities: [
        { id: "a1", user_id: USER, client_id: "c-b", activity_date: "2020-01-10T15:00:00Z" },
        { id: "a2", user_id: USER, client_id: "c-b", activity_date: "2026-02-20T15:00:00Z" },
      ],
    }));
    const lb = await loadClientLookback(db, USER, "c-b", "2026-12-20");
    expect(lb.buyer!.closed).toBeNull();
    expect(lb.buyer!.finished).toBe(false);
    expect(lb.buyer!.firstContact).toBe("2026-02-20");
  });
  it("gives each listing only the sale that closed during it", async () => {
    const older = { ...LISTING, id: "l-0", appointment_date: "2022-01-10", listing_agreement_date: "2022-01-12", status: "sold", actual_sale_price: 250000 };
    const { db } = fakeDb(seed({
      listing_appointments: [older, LISTING],
      client_records: [{ id: "r1", user_id: USER, client_id: "c-s", side: "seller", close_date: "2022-04-01" }],
    }));
    const lb = await loadClientLookback(db, USER, "c-s", "2026-12-20");
    const byId = Object.fromEntries(lb.sellers.map((s) => [s.listingId, s.lookback]));
    expect(byId["l-0"].closed).toBe("2022-04-01");
    expect(byId["l-1"].closed).toBeNull();
    expect(byId["l-1"].stillForSale).toBe(true);
  });
  it("keeps the estimate as the old price when the listing has no asking price yet", async () => {
    const { db, tables } = fakeDb(seed({ listing_appointments: [{ ...LISTING, actual_list_price: null, estimated_list_price: 400000 }] }));
    await writePriceChange(db, USER, { clientId: "c-s", listingAppointmentId: "l-1", changedOn: "2026-05-01", newPrice: 380000 });
    expect(tables.listing_price_changes[0].old_price).toBe(400000);
  });
  it("never rolls the listing back with a backdated change", async () => {
    const { db, tables } = fakeDb(seed());
    await writePriceChange(db, USER, { clientId: "c-s", listingAppointmentId: "l-1", changedOn: "2026-12-01", newPrice: 290000 });
    const out = await writePriceChange(db, USER, { clientId: "c-s", listingAppointmentId: "l-1", changedOn: "2026-11-01", newPrice: 300000 });
    expect(out.ok).toBe(true);
    expect(tables.listing_appointments[0].actual_list_price).toBe(290000);
    const backdated = tables.listing_price_changes.find((c) => c.changed_on === "2026-11-01")!;
    expect(backdated.old_price).toBe(310000);
  });
});

describe("loadLookbackTotals", () => {
  it("totals every client with records, by year", async () => {
    const { db } = fakeDb(seed({
      client_records: [{ id: "r1", user_id: USER, client_id: "c-b", side: "buyer", close_date: "2026-06-15" }],
    }));
    await writeOffer(db, USER, offer({ result: "accepted" }), { id: "o-1" });
    await writeOffer(db, USER, offer({ side: "listing", clientId: "c-s", pipelineDealId: null, listingAppointmentId: "l-1", result: "pending" }), { id: "o-2" });
    const totals = await loadLookbackTotals(db, USER, "2026-12-20");
    expect(totals.clients.map((c) => c.clientId).sort()).toEqual(["c-b", "c-s"]);
    expect(totals.years).toHaveLength(1);
    expect(totals.years[0].year).toBe(2026);
    expect(totals.years[0].buyersFinished).toBe(1);
    expect(totals.years[0].buyerOffers.written).toBe(1);
    expect(totals.years[0].listingOffers.written).toBe(1);
  });
});
