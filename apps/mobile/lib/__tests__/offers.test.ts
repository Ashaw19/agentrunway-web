/**
 * Offers on the phone's client profile: the form's offer for core's writers,
 * the list, which potential deal or listing a new offer goes with, the
 * look-back lines (null figures left out), one save through runOfferSave, and
 * the `offers` strings in clients.json (English and French Canadian,
 * GUARDED_LOCALES). Made-up rows only.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("../signed-in-user", () => ({ whoIsWriting: vi.fn(async () => ({ userId: null, offline: false })) }));

import { buyerLookback, sellerLookback } from "@agent-runway/core/engines/client-lookback-engine";
import {
  CONDITION_KIND_LABELS,
  DEAL_CONDITION_KINDS,
  LISTING_INTERESTS,
  NO_CIVIC_NUMBER_WARNING,
  OFFER_LOST_REASON_LABELS,
  OFFER_LOST_REASONS,
  OFFER_RESULTS,
  OFFER_SIDES,
  checkOffer,
} from "@agent-runway/core/lib/offers";
import type { Offer } from "@agent-runway/core/types/database";
import {
  LOOKBACK_LINE_KEYS,
  OFFERS_SHOWN,
  blankOfferForm,
  buyerDealFor,
  buyerLookbackLines,
  defaultOfferSide,
  latestListing,
  newestFirst,
  offerChangesFromPick,
  offerInputFromForm,
  offersToShow,
  parseCount,
  parseMoney,
  resultDateFor,
  resultPickFromOffer,
  sellerLookbackLines,
  showCivicWarning,
  toggleCondition,
} from "../offers-view";
import { runOfferSave } from "../offer-save";
import { GUARDED_LOCALES } from "./guarded-locales";

const TODAY = "2026-12-20";

const offer = (over: Partial<Offer> = {}): Offer => ({
  id: "o1",
  user_id: "u",
  side: "buyer",
  client_id: "c1",
  pipeline_deal_id: null,
  listing_appointment_id: null,
  transaction_id: null,
  property_address: "12 Sample St",
  list_price: 400000,
  offer_price: 395000,
  escalation_cap: null,
  offer_date: "2026-12-01",
  competing_offers: null,
  conditions: [],
  other_party: null,
  result: "pending",
  result_date: null,
  lost_reason: null,
  winning_price: null,
  collapsed_on: null,
  collapse_condition: null,
  notes: "",
  created_at: "2026-12-01T12:00:00Z",
  updated_at: "2026-12-01T12:00:00Z",
  ...over,
});

describe("the offer form", () => {
  it("reads prices and counts as typed, leaving junk for the writer's check", () => {
    expect(parseMoney("$450,000")).toBe(450000);
    expect(parseMoney(" 399999.50 ")).toBe(399999.5);
    expect(parseMoney("")).toBeNull();
    expect(parseMoney("about 400k")).toBeNaN();
    expect(parseCount("3")).toBe(3);
    expect(parseCount("")).toBeNull();
    expect(parseCount("two")).toBeNaN();
  });

  it("a buyer offer goes with the buyer's potential deal, a listing offer with the listing", () => {
    const links = { clientId: "c1", buyerDealId: "d1", listingId: "l1" };
    const form = { ...blankOfferForm("buyer", TODAY), propertyAddress: "12 Sample St", offerPrice: "395,000", listPrice: "400000" };
    const buyer = offerInputFromForm(form, links);
    expect(buyer).toMatchObject({ side: "buyer", pipelineDealId: "d1", listingAppointmentId: null, offerPrice: 395000, listPrice: 400000, offerDate: TODAY, result: "pending" });
    expect(checkOffer(buyer)).toEqual([]);
    const listing = offerInputFromForm({ ...form, side: "listing" }, links);
    expect(listing).toMatchObject({ pipelineDealId: null, listingAppointmentId: "l1" });
  });

  it("keeps the reason and winning price only on a lost offer", () => {
    const form = { ...blankOfferForm("buyer", TODAY), propertyAddress: "12 Sample St", offerPrice: "395000", lostReason: "price" as const, winningPrice: "410000" };
    const links = { clientId: "c1", buyerDealId: null, listingId: null };
    expect(offerInputFromForm({ ...form, result: "accepted" }, links)).toMatchObject({ lostReason: null, winningPrice: null });
    const lost = offerInputFromForm({ ...form, result: "lost" }, links);
    expect(lost).toMatchObject({ lostReason: "price", winningPrice: 410000 });
    expect(checkOffer(lost)).toEqual([]);
  });

  it("picks and unpicks conditions, and warns on an address with no civic number only once typed", () => {
    expect(toggleCondition(["inspection"], "financing")).toEqual(["inspection", "financing"]);
    expect(toggleCondition(["inspection", "financing"], "inspection")).toEqual(["financing"]);
    expect(showCivicWarning("")).toBe(false);
    expect(showCivicWarning("King Street")).toBe(true);
    expect(showCivicWarning("12 King St")).toBe(false);
  });
});

describe("setting a result", () => {
  it("a new result is dated today (never before the offer); the same result keeps its date", () => {
    expect(resultDateFor("2026-12-01", TODAY)).toBe(TODAY);
    expect(resultDateFor("2026-12-28", TODAY)).toBe("2026-12-28");
    const saved = offer({ result: "accepted", result_date: "2026-12-05" });
    const same = offerChangesFromPick(saved, resultPickFromOffer(saved, TODAY), TODAY);
    expect(same.resultDate).toBe("2026-12-05");
    const lost = offerChangesFromPick(offer(), { ...resultPickFromOffer(offer(), TODAY), result: "lost", lostReason: "competing_offer", winningPrice: "420000" }, TODAY);
    expect(lost).toMatchObject({ result: "lost", resultDate: TODAY, lostReason: "competing_offer", winningPrice: 420000, collapsedOn: null });
    const back = offerChangesFromPick(saved, { ...resultPickFromOffer(saved, TODAY), result: "pending" }, TODAY);
    expect(back.resultDate).toBeNull();
  });

  it("records a fall-through only on an accepted offer", () => {
    const accepted = offer({ result: "accepted", conditions: ["inspection"] });
    const pick = { ...resultPickFromOffer(accepted, TODAY), fellThrough: true, collapseCondition: "inspection" as const };
    expect(pick.collapsedOn).toBe(TODAY);
    expect(offerChangesFromPick(accepted, pick, TODAY)).toMatchObject({ collapsedOn: TODAY, collapseCondition: "inspection" });
    expect(offerChangesFromPick(accepted, { ...pick, result: "withdrawn" }, TODAY)).toMatchObject({ collapsedOn: null, collapseCondition: null });
    expect(offerChangesFromPick(accepted, { ...pick, fellThrough: false }, TODAY)).toMatchObject({ collapsedOn: null });
  });
});

describe("the list and what a new offer goes with", () => {
  it("lists the newest first, five at a time", () => {
    const many = Array.from({ length: 7 }, (_, i) => offer({ id: `o${i}`, offer_date: `2026-12-0${i + 1}` }));
    expect(newestFirst(many)[0].id).toBe("o6");
    const short = offersToShow(many, false);
    expect(short.shown).toHaveLength(OFFERS_SHOWN);
    expect(short.more).toBe(2);
    expect(offersToShow(many, true)).toMatchObject({ more: 0 });
    expect(offersToShow(many, true).shown).toHaveLength(7);
    const sameDay = [offer({ id: "a", created_at: "2026-12-01T09:00:00Z" }), offer({ id: "b", created_at: "2026-12-01T15:00:00Z" })];
    expect(newestFirst(sameDay).map((o) => o.id)).toEqual(["b", "a"]);
  });

  it("picks the client's newest open buyer potential deal that has been sent", () => {
    const deal = (id: string, over: object) => ({ id, client_id: "c1", side: "buyer", stage: "showing", created_at: "2026-11-01T00:00:00Z", ...over });
    const pipeline = [
      deal("old", {}),
      deal("new", { created_at: "2026-12-01T00:00:00Z" }),
      deal("lost", { stage: "lost", created_at: "2026-12-10T00:00:00Z" }),
      deal("closed", { stage: "closed", created_at: "2026-12-11T00:00:00Z" }),
      deal("seller", { side: "seller", created_at: "2026-12-12T00:00:00Z" }),
      deal("other", { client_id: "c2", created_at: "2026-12-13T00:00:00Z" }),
      deal("waiting", { created_at: "2026-12-14T00:00:00Z" }),
    ];
    expect(buyerDealFor(pipeline, "c1", (id) => id === "waiting")).toBe("new");
    expect(buyerDealFor(pipeline, "c3")).toBeNull();
  });

  it("uses the latest listing, and starts on the listing side when there is no buyer potential deal", () => {
    expect(latestListing([{ listingId: "l1", propertyAddress: "1 A St" }, { listingId: "l2", propertyAddress: "2 B St" }])).toEqual({ id: "l2", address: "2 B St" });
    expect(latestListing([{ listingId: null, propertyAddress: "1 A St" }])).toBeNull();
    expect(defaultOfferSide(null, "l1")).toBe("listing");
    expect(defaultOfferSide("d1", "l1")).toBe("buyer");
    expect(defaultOfferSide(null, null)).toBe("buyer");
  });
});

describe("the look-back card", () => {
  it("buyer: leaves out the win rate and days until there is a figure", () => {
    const fresh = buyerLookback({ client: { created_at: "2026-11-01T12:00:00Z" }, showings: [], offers: [offer()], today: TODAY });
    expect(buyerLookbackLines(fresh).map((l) => l.key)).toEqual(["homesShown", "offersWritten"]);
    const won = buyerLookback({
      client: { created_at: "2026-11-01T12:00:00Z" },
      showings: [{ showing_date: "2026-11-10" }, { showing_date: "2026-11-12" }],
      offers: [offer({ id: "a", result: "lost" }), offer({ id: "b", result: "accepted", result_date: "2026-12-03" })],
      today: TODAY,
    });
    const lines = buyerLookbackLines(won);
    expect(lines.map((l) => l.key)).toEqual(["homesShown", "offersWritten", "wonLost", "winRate", "daysToAccepted"]);
    // The figures are the engine's, not worked out here.
    expect(lines.find((l) => l.key === "winRate")?.values.pct).toBe(won.offers.winRatePct);
    expect(lines.find((l) => l.key === "daysToAccepted")?.values.n).toBe(won.daysToAcceptedOffer);
  });

  it("seller: days on market while for sale, and sale-to-list only once sold", () => {
    const listing = { appointment_date: "2026-11-01", actual_list_price: 400000, status: "active" };
    const forSale = sellerLookback({ listing, showings: [], offers: [], priceChanges: [], today: TODAY });
    expect(sellerLookbackLines(forSale).map((l) => l.key)).toEqual(["daysOnMarketSoFar", "listingShowings", "offersReceived"]);
    const sold = sellerLookback({
      listing: { ...listing, status: "sold", actual_sale_price: 396000 },
      showings: [{ showing_date: "2026-11-05", interest: "strong" }],
      offers: [offer({ side: "listing", result: "accepted", result_date: "2026-11-20" })],
      priceChanges: [],
      today: TODAY,
    });
    const lines = sellerLookbackLines(sold);
    expect(lines.map((l) => l.key)).toEqual(["daysOnMarket", "listingShowings", "offersReceived", "saleToList"]);
    expect(lines.find((l) => l.key === "saleToList")?.values.pct).toBe(sold.saleToListPct);
    const noListing = sellerLookback({ listing: null, showings: [], offers: [], priceChanges: [], today: TODAY });
    expect(sellerLookbackLines(noListing).map((l) => l.key)).toEqual(["listingShowings", "offersReceived"]);
  });
});

describe("one save", () => {
  const signedIn = async () => ({ userId: "u1", offline: false });

  it("never sends without someone signed in or with no connection", async () => {
    const write = vi.fn();
    expect(await runOfferSave(write, { who: async () => ({ userId: null, offline: false }) })).toEqual({ status: "signed_out" });
    expect(await runOfferSave(write, { who: async () => ({ userId: "u1", offline: true }) })).toEqual({ status: "offline" });
    expect(write).not.toHaveBeenCalled();
  });

  it("passes the signed-in user to the writer and says what came back", async () => {
    const write = vi.fn(async (userId: string) => ({ ok: true, message: `saved for ${userId}`, id: "row1" }));
    expect(await runOfferSave(write, { who: signedIn })).toEqual({ status: "saved", outcome: { ok: true, message: "saved for u1", id: "row1" } });
    expect(await runOfferSave(async () => ({ ok: false, message: "Add the offer price." }), { who: signedIn })).toEqual({ status: "refused", message: "Add the offer price." });
    expect(await runOfferSave(async () => ({ ok: false, message: "x", offline: true }), { who: signedIn })).toEqual({ status: "offline" });
  });

  it("a request left hanging counts as no connection", async () => {
    const hang = () => new Promise<never>(() => {});
    expect(await runOfferSave(hang, { who: signedIn, timeoutMs: 10 })).toEqual({ status: "offline" });
  });
});

// ── Strings ─────────────────────────────────────────────────────────────────

type Tree = { [key: string]: string | Tree };
const here = path.dirname(fileURLToPath(import.meta.url));
const load = (locale: string): Tree =>
  JSON.parse(readFileSync(path.join(here, `../../../../packages/i18n/mobile/${locale}/clients.json`), "utf8")).offers;

function leaves(tree: Tree, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tree)) {
    if (typeof v === "string") out[prefix + k] = v;
    else Object.assign(out, leaves(v, `${prefix}${k}.`));
  }
  return out;
}

describe("the offers strings", () => {
  const en = leaves(load("en"));

  it("has a label for every side, result, reason, interest, condition, stage and look-back line", () => {
    for (const s of OFFER_SIDES) expect(en[`sides.${s}`] && en[`sideLong.${s}`]).toBeTruthy();
    for (const r of OFFER_RESULTS) expect(en[`results.${r}`]).toBeTruthy();
    for (const r of OFFER_LOST_REASONS) expect(en[`lostReasons.${r}`]).toBe(OFFER_LOST_REASON_LABELS[r]);
    for (const i of LISTING_INTERESTS) expect(en[`interests.${i}`]).toBeTruthy();
    for (const k of DEAL_CONDITION_KINDS) expect(en[`conditions.${k}`]).toBe(CONDITION_KIND_LABELS[k]);
    for (const s of ["offer", "conditional", "firm"]) expect(en[`stages.${s}`]).toBeTruthy();
    for (const k of LOOKBACK_LINE_KEYS) expect(en[`lookback.${k}`]).toBeTruthy();
    expect(en.noCivicNumber).toBe(NO_CIVIC_NUMBER_WARNING);
  });

  it("every offers key the screens ask for is there", () => {
    const files = [
      ...readdirSync(path.join(here, "../../components/offers")).map((f) => path.join(here, "../../components/offers", f)),
      path.join(here, "../../app/(app)/(tabs)/clients.tsx"),
    ];
    const used = new Set<string>();
    for (const f of files) {
      for (const m of readFileSync(f, "utf8").matchAll(/["'`]offers\.([\w.]+)["'`]/g)) used.add(m[1]);
    }
    expect(used.size).toBeGreaterThan(40);
    for (const key of used) expect(en[key], key).toBeTruthy();
  });

  for (const locale of GUARDED_LOCALES) {
    it(`${locale}: same keys and placeholders as English, no dashes`, () => {
      const strings = leaves(load(locale));
      expect(Object.keys(strings).sort()).toEqual(Object.keys(en).sort());
      for (const [k, v] of Object.entries(strings)) {
        expect(v.trim(), k).not.toBe("");
        expect(v, k).not.toMatch(/[–—]/);
        const holes = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort();
        expect(holes(v), k).toEqual(holes(en[k]));
      }
    });
  }

  it("fr-CA is translated, not a copy of the English", () => {
    const fr = leaves(load("fr-CA"));
    const same = Object.keys(en).filter((k) => fr[k] === en[k]);
    expect(same.sort()).toEqual(["form.conditions", "form.pricePlaceholder", "lostReasons.conditions"]);
  });
});
