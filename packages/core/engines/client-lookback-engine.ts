/**
 * The client look-back: how Andrew did as one client's agent, and the same
 * figures across all his clients by year. Pure; every surface (web client
 * profile, CRM Insights, phone, Flight Crew, connector) calls this and never
 * works a figure out itself.
 *
 * Buyer:  days from first contact to first showing, first offer, accepted
 *         offer and closing; homes shown; offers written, won, lost, and why;
 *         offer against list price; the gap to the winning price on a loss;
 *         multiple-offer situations; deals that fell through, by condition.
 * Seller: days on market; showings; offers received; first and final list
 *         price, sale price, sale-to-list; price changes.
 *
 * A figure that can't be known is null: never guessed, never 0 in its place.
 * Win rate = accepted ÷ (accepted + lost). Pending, countered and withdrawn
 * offers aren't decided, so they don't count either way.
 *
 * Deno: may be copied into the MCP edge function. Relative imports only.
 */

import type {
  DealConditionKind,
  ListingPriceChange,
  ListingShowing,
  Offer,
  OfferLostReason,
} from "../types/database";
import { atlanticISODate, daysBetweenISO } from "../lib/local-date";

// ── Shared helpers ──────────────────────────────────────────────────────────

/** A stored date or timestamp as its Atlantic calendar day. */
function dayOf(v: string | null | undefined): string | null {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : atlanticISODate(d);
}

function earliest(days: Array<string | null | undefined>): string | null {
  const real = days.filter((d): d is string => !!d).sort();
  return real[0] ?? null;
}

function latest(days: Array<string | null | undefined>): string | null {
  const real = days.filter((d): d is string => !!d).sort();
  return real.length ? real[real.length - 1] : null;
}

function daysFrom(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const n = daysBetweenISO(from, to);
  return n < 0 ? null : n;
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function average(values: Array<number | null | undefined>): number | null {
  const real = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (!real.length) return null;
  return real.reduce((a, b) => a + b, 0) / real.length;
}

export function median(values: Array<number | null | undefined>): number | null {
  const real = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!real.length) return null;
  const mid = Math.floor(real.length / 2);
  return real.length % 2 ? real[mid] : (real[mid - 1] + real[mid]) / 2;
}

/** An accepted offer that didn't fall through. */
export function heldAccepted(o: Pick<Offer, "result" | "collapsed_on">): boolean {
  return o.result === "accepted" && !o.collapsed_on;
}

// ── Offer statistics ────────────────────────────────────────────────────────

export interface OfferStats {
  written: number;
  accepted: number;
  lost: number;
  withdrawn: number;
  /** Pending or countered: not decided yet. */
  open: number;
  /** accepted ÷ (accepted + lost), as a percent; null when none are decided. */
  winRatePct: number | null;
  lostReasons: Array<{ reason: OfferLostReason | "not_recorded"; count: number }>;
  /** Average offer price as a percent of list price, over offers that have both. */
  avgOfferToListPct: number | null;
  /** On lost offers with a winning price: how far above (or below) the offer it sold, as a percent. */
  avgGapToWinningPct: number | null;
  /** Offers made with at least one other offer on the property. */
  multipleOfferCount: number;
  multipleOfferWon: number;
  /** Decided offers in a multiple-offer situation that were accepted, as a percent. */
  multipleOfferWinRatePct: number | null;
  /** Accepted offers that later fell through. */
  collapsed: number;
  collapsedByCondition: Array<{ condition: DealConditionKind; count: number }>;
  /** Accepted offers that fell through, as a percent of accepted. */
  collapseRatePct: number | null;
}

export function offerStats(offers: readonly Offer[]): OfferStats {
  const accepted = offers.filter((o) => o.result === "accepted");
  const lost = offers.filter((o) => o.result === "lost");
  const decided = accepted.length + lost.length;

  const reasonCounts = new Map<OfferLostReason | "not_recorded", number>();
  for (const o of lost) {
    const r = o.lost_reason ?? "not_recorded";
    reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
  }

  const toList = offers
    .map((o) => {
      const list = num(o.list_price);
      const offer = num(o.offer_price);
      return list && offer ? (offer / list) * 100 : null;
    });

  const gaps = lost.map((o) => {
    const offer = num(o.offer_price);
    const win = num(o.winning_price);
    return offer && win ? ((win - offer) / offer) * 100 : null;
  });

  const multi = offers.filter((o) => (o.competing_offers ?? 0) > 0);
  const multiDecided = multi.filter((o) => o.result === "accepted" || o.result === "lost");
  const multiWon = multi.filter((o) => o.result === "accepted");

  const collapsed = accepted.filter((o) => !!o.collapsed_on);
  const byCondition = new Map<DealConditionKind, number>();
  for (const o of collapsed) {
    const c = o.collapse_condition ?? "other";
    byCondition.set(c, (byCondition.get(c) ?? 0) + 1);
  }

  const avgToList = average(toList);
  const avgGap = average(gaps);
  return {
    written: offers.length,
    accepted: accepted.length,
    lost: lost.length,
    withdrawn: offers.filter((o) => o.result === "withdrawn").length,
    open: offers.filter((o) => o.result === "pending" || o.result === "countered").length,
    winRatePct: decided ? round1((accepted.length / decided) * 100) : null,
    lostReasons: [...reasonCounts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    avgOfferToListPct: avgToList === null ? null : round1(avgToList),
    avgGapToWinningPct: avgGap === null ? null : round1(avgGap),
    multipleOfferCount: multi.length,
    multipleOfferWon: multiWon.length,
    multipleOfferWinRatePct: multiDecided.length ? round1((multiWon.length / multiDecided.length) * 100) : null,
    collapsed: collapsed.length,
    collapsedByCondition: [...byCondition.entries()].map(([condition, count]) => ({ condition, count })).sort((a, b) => b.count - a.count),
    collapseRatePct: accepted.length ? round1((collapsed.length / accepted.length) * 100) : null,
  };
}

// ── Buyer look-back ─────────────────────────────────────────────────────────

export interface BuyerLookbackInput {
  client: { created_at: string; first_contacted_at?: string | null };
  /** The earliest activity logged on the client, if any. */
  firstActivityAt?: string | null;
  /** The homes shown to this buyer (property_showings). */
  showings: ReadonlyArray<{ showing_date: string }>;
  /** This client's buyer-side offers. */
  offers: readonly Offer[];
  /** The closing date of the purchase, if it closed. */
  closeDate?: string | null;
  today: string;
}

export interface BuyerLookback {
  firstContact: string | null;
  firstShowing: string | null;
  firstOffer: string | null;
  acceptedOffer: string | null;
  closed: string | null;
  daysToFirstShowing: number | null;
  daysToFirstOffer: number | null;
  /** First contact to the accepted offer that held: how quickly the buyer was converted. */
  daysToAcceptedOffer: number | null;
  daysFirstShowingToAccepted: number | null;
  daysToClose: number | null;
  showings: number;
  /** Homes shown per offer written; null with no offers. */
  showingsPerOffer: number | null;
  offers: OfferStats;
  /** The accepted offer's price against list, as a percent. */
  acceptedOfferToListPct: number | null;
  /** True once the purchase closed. */
  finished: boolean;
}

export function buyerLookback(input: BuyerLookbackInput): BuyerLookback {
  const firstContact = earliest([dayOf(input.client.first_contacted_at), dayOf(input.firstActivityAt), dayOf(input.client.created_at)]);
  const firstShowing = earliest(input.showings.map((s) => dayOf(s.showing_date)));
  const firstOffer = earliest(input.offers.map((o) => o.offer_date));
  const winner = [...input.offers]
    .filter(heldAccepted)
    .sort((a, b) => (a.result_date ?? a.offer_date).localeCompare(b.result_date ?? b.offer_date))
    .pop();
  const acceptedOffer = winner ? winner.result_date ?? winner.offer_date : null;
  const closed = dayOf(input.closeDate);
  const stats = offerStats(input.offers);
  const winList = winner ? num(winner.list_price) : null;
  const winPrice = winner ? num(winner.offer_price) : null;
  return {
    firstContact,
    firstShowing,
    firstOffer,
    acceptedOffer,
    closed,
    daysToFirstShowing: daysFrom(firstContact, firstShowing),
    daysToFirstOffer: daysFrom(firstContact, firstOffer),
    daysToAcceptedOffer: daysFrom(firstContact, acceptedOffer),
    daysFirstShowingToAccepted: daysFrom(firstShowing, acceptedOffer),
    daysToClose: daysFrom(firstContact, closed),
    showings: input.showings.length,
    showingsPerOffer: stats.written ? round1(input.showings.length / stats.written) : null,
    offers: stats,
    acceptedOfferToListPct: winList && winPrice ? round1((winPrice / winList) * 100) : null,
    finished: !!closed && closed <= input.today,
  };
}

// ── Seller look-back ────────────────────────────────────────────────────────

export interface SellerListing {
  appointment_date: string;
  listing_agreement_date?: string | null;
  /** The day it went, or while scheduled is expected to go, on the market. */
  go_live_date?: string | null;
  estimated_list_price?: number | null;
  actual_list_price?: number | null;
  actual_sale_price?: number | null;
  status: string;
}

export interface SellerLookbackInput {
  listing: SellerListing | null;
  showings: readonly Pick<ListingShowing, "showing_date" | "interest">[];
  offers: readonly Offer[];
  priceChanges: readonly Pick<ListingPriceChange, "changed_on" | "old_price" | "new_price">[];
  closeDate?: string | null;
  today: string;
}

export interface SellerLookback {
  listed: string | null;
  acceptedOffer: string | null;
  closed: string | null;
  /** Listing day to the accepted offer that held; while still for sale, listing day to today. */
  daysOnMarket: number | null;
  stillForSale: boolean;
  showings: number;
  showingsWithStrongInterest: number;
  offersReceived: number;
  /** Offers that arrived with at least one other offer on the table. */
  multipleOfferSituations: number;
  firstListPrice: number | null;
  finalListPrice: number | null;
  salePrice: number | null;
  saleToListPct: number | null;
  saleToFirstListPct: number | null;
  priceChanges: number;
  /** Final list price minus first list price (negative = reduced). */
  totalPriceChange: number | null;
  offers: OfferStats;
  finished: boolean;
}

const SOLD_STATUSES = new Set(["sold"]);
const ENDED_STATUSES = new Set(["sold", "expired", "withdrawn", "lost"]);
/** Statuses that mean the home went on the market. A booked appointment ("scheduled") or a lost one didn't. */
const LISTED_STATUSES = new Set(["active", "sold", "expired", "withdrawn"]);

export function sellerLookback(input: SellerLookbackInput): SellerLookback {
  const listing = input.listing;
  // On the market once there's a listing agreement or a listed status. A
  // booked appointment never counts days on market, nor does a signed listing
  // whose go-live date is still ahead. Counted from the day it went live, or
  // from the agreement or appointment when that day isn't on record.
  const goLive = dayOf(listing?.go_live_date);
  const notLiveYet = !!goLive && goLive > input.today;
  const onMarket = !!listing
    && (LISTED_STATUSES.has(listing.status) || (!!listing.listing_agreement_date && !notLiveYet));
  const listed = onMarket
    ? (notLiveYet ? null : goLive) ?? dayOf(listing!.listing_agreement_date) ?? dayOf(listing!.appointment_date)
    : null;
  const winner = [...input.offers]
    .filter(heldAccepted)
    .sort((a, b) => (a.result_date ?? a.offer_date).localeCompare(b.result_date ?? b.offer_date))
    .pop();
  const acceptedOffer = winner ? winner.result_date ?? winner.offer_date : null;
  const closed = dayOf(input.closeDate);
  const status = listing?.status ?? "";
  const stillForSale = onMarket && !acceptedOffer && !closed && !ENDED_STATUSES.has(status);

  const changes = [...input.priceChanges].sort((a, b) => a.changed_on.localeCompare(b.changed_on));
  const firstChange = changes[0];
  const lastChange = changes[changes.length - 1];
  // The asking price before any change. Once a change is saved the listing's
  // own price is the new one, so with no old price on the first change the
  // estimate comes before it.
  const firstListPrice = firstChange
    ? num(firstChange.old_price) ?? num(listing?.estimated_list_price) ?? num(listing?.actual_list_price)
    : num(listing?.actual_list_price) ?? num(listing?.estimated_list_price);
  const finalListPrice = lastChange ? num(lastChange.new_price) : num(listing?.actual_list_price);
  const salePrice = num(listing?.actual_sale_price) ?? (winner ? num(winner.offer_price) : null);
  const sold = !!salePrice && (SOLD_STATUSES.has(status) || !!winner || !!closed);

  return {
    listed,
    acceptedOffer,
    closed,
    daysOnMarket: daysFrom(listed, acceptedOffer ?? (stillForSale ? input.today : null)),
    stillForSale,
    showings: input.showings.length,
    showingsWithStrongInterest: input.showings.filter((s) => s.interest === "strong").length,
    offersReceived: input.offers.length,
    multipleOfferSituations: input.offers.filter((o) => (o.competing_offers ?? 0) > 0).length,
    firstListPrice,
    finalListPrice,
    salePrice: sold ? salePrice : null,
    saleToListPct: sold && salePrice && finalListPrice ? round1((salePrice / finalListPrice) * 100) : null,
    saleToFirstListPct: sold && salePrice && firstListPrice ? round1((salePrice / firstListPrice) * 100) : null,
    priceChanges: changes.length,
    totalPriceChange: changes.length && firstListPrice !== null && finalListPrice !== null ? finalListPrice - firstListPrice : null,
    offers: offerStats(input.offers),
    finished: (!!closed && closed <= input.today) || ENDED_STATUSES.has(status),
  };
}

// ── Totals across clients, by year ──────────────────────────────────────────

export interface YearTotals {
  year: number;
  buyersFinished: number;
  sellersFinished: number;
  /** Buyer offers written that year (by offer date), with their statistics. */
  buyerOffers: OfferStats;
  /** Offers received on listings that year (by offer date). */
  listingOffers: OfferStats;
  avgDaysToConvertBuyer: number | null;
  medianDaysToConvertBuyer: number | null;
  avgShowingsPerBuyer: number | null;
  avgOffersPerBuyer: number | null;
  avgDaysOnMarket: number | null;
  medianDaysOnMarket: number | null;
  avgSaleToListPct: number | null;
  avgShowingsPerListing: number | null;
}

/**
 * Totals by year. A finished client counts in the year they finished (see
 * yearOf below). Offers count in the year they were written.
 */
export function lookbackTotalsByYear(args: {
  buyers: readonly BuyerLookback[];
  sellers: readonly SellerLookback[];
  buyerOffers: readonly Offer[];
  listingOffers: readonly Offer[];
  today: string;
}): YearTotals[] {
  // A client counts in the year they finished: the closing, else the accepted
  // offer; a listing that ended unsold counts in the year it was listed. With
  // none of those dates it is left out, never put in the year it's viewed.
  const yearOf = (d: string | null) => (d ? Number(d.slice(0, 4)) : null);
  const buyerYear = (b: BuyerLookback) => yearOf(b.closed ?? b.acceptedOffer);
  const sellerYear = (s: SellerLookback) => yearOf(s.closed ?? s.acceptedOffer ?? s.listed);
  const years = new Set<number>();
  const finishedBuyers = args.buyers.filter((b) => b.finished && buyerYear(b) !== null);
  const finishedSellers = args.sellers.filter((s) => s.finished && sellerYear(s) !== null);
  for (const b of finishedBuyers) years.add(buyerYear(b)!);
  for (const s of finishedSellers) years.add(sellerYear(s)!);
  for (const o of [...args.buyerOffers, ...args.listingOffers]) years.add(Number(o.offer_date.slice(0, 4)));

  const r1 = (n: number | null) => (n === null ? null : round1(n));
  return [...years].sort((a, b) => b - a).map((year) => {
    const buyers = finishedBuyers.filter((b) => buyerYear(b) === year);
    const sellers = finishedSellers.filter((s) => sellerYear(s) === year);
    return {
      year,
      buyersFinished: buyers.length,
      sellersFinished: sellers.length,
      buyerOffers: offerStats(args.buyerOffers.filter((o) => o.offer_date.startsWith(`${year}-`))),
      listingOffers: offerStats(args.listingOffers.filter((o) => o.offer_date.startsWith(`${year}-`))),
      avgDaysToConvertBuyer: r1(average(buyers.map((b) => b.daysToAcceptedOffer))),
      medianDaysToConvertBuyer: median(buyers.map((b) => b.daysToAcceptedOffer)),
      avgShowingsPerBuyer: r1(average(buyers.map((b) => b.showings))),
      avgOffersPerBuyer: r1(average(buyers.map((b) => b.offers.written))),
      avgDaysOnMarket: r1(average(sellers.map((s) => s.daysOnMarket))),
      medianDaysOnMarket: median(sellers.map((s) => s.daysOnMarket)),
      avgSaleToListPct: r1(average(sellers.map((s) => s.saleToListPct))),
      avgShowingsPerListing: r1(average(sellers.map((s) => s.showings))),
    };
  });
}
