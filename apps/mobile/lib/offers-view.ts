/**
 * Offers on the phone's client profile: the form's fields as typed, the
 * offer they make for core's writers (lib/offers.ts, lib/offer-writers.ts),
 * which offers the profile lists, which potential deal or listing a new offer
 * goes with, and which look-back lines have a figure to show.
 *
 * Pure: no React Native, no network. The figures come from core's
 * client-lookback engine; nothing here works one out.
 */

import type { BuyerLookback, SellerLookback } from "@agent-runway/core/engines/client-lookback-engine";
import { hasCivicNumber, type OfferInput } from "@agent-runway/core/lib/offers";
import type {
  DealConditionKind,
  Offer,
  OfferLostReason,
  OfferResult,
  OfferSide,
} from "@agent-runway/core/types/database";

/** How many offers the profile lists before "See All". */
export const OFFERS_SHOWN = 5;

/**
 * A price as typed ("$450,000", "450000.50") as a number. Blank is null.
 * Anything else is NaN, so the writer's check says it isn't a real price.
 */
export function parseMoney(text: string): number | null {
  const t = text.replace(/[\s$,]/g, "");
  if (!t) return null;
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
}

/** A count as typed. Blank is null; anything else goes to the writer's check as typed. */
export function parseCount(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
}

/** True when the address field has text but no civic number (warn only, never refuse). */
export function showCivicWarning(address: string): boolean {
  return address.trim() !== "" && !hasCivicNumber(address);
}

export interface OfferFormState {
  side: OfferSide;
  propertyAddress: string;
  listPrice: string;
  offerPrice: string;
  escalationCap: string;
  offerDate: string;
  competingOffers: string;
  conditions: DealConditionKind[];
  result: OfferResult;
  lostReason: OfferLostReason | null;
  winningPrice: string;
  notes: string;
}

export function blankOfferForm(side: OfferSide, today: string, propertyAddress = ""): OfferFormState {
  return {
    side,
    propertyAddress,
    listPrice: "",
    offerPrice: "",
    escalationCap: "",
    offerDate: today,
    competingOffers: "",
    conditions: [],
    result: "pending",
    lostReason: null,
    winningPrice: "",
    notes: "",
  };
}

/** What a new offer goes with: the buyer's potential deal, or the seller's listing. */
export interface OfferLinks {
  clientId: string;
  buyerDealId: string | null;
  listingId: string | null;
}

/** The offer a filled form makes, for writeOffer. */
export function offerInputFromForm(form: OfferFormState, links: OfferLinks): OfferInput {
  const lost = form.result === "lost";
  return {
    side: form.side,
    clientId: links.clientId,
    pipelineDealId: form.side === "buyer" ? links.buyerDealId : null,
    listingAppointmentId: form.side === "listing" ? links.listingId : null,
    propertyAddress: form.propertyAddress,
    listPrice: parseMoney(form.listPrice),
    offerPrice: parseMoney(form.offerPrice),
    escalationCap: parseMoney(form.escalationCap),
    offerDate: form.offerDate,
    competingOffers: parseCount(form.competingOffers),
    conditions: form.conditions,
    result: form.result,
    lostReason: lost ? form.lostReason : null,
    winningPrice: lost ? parseMoney(form.winningPrice) : null,
    notes: form.notes,
  };
}

/** Adds the condition, or takes it off when it is already picked. */
export function toggleCondition(picked: readonly DealConditionKind[], kind: DealConditionKind): DealConditionKind[] {
  return picked.includes(kind) ? picked.filter((k) => k !== kind) : [...picked, kind];
}

/** The day a result is set: today, never before the offer was written. */
export function resultDateFor(offerDate: string, today: string): string {
  return today < offerDate ? offerDate : today;
}

/** A change to a saved offer's result or collapse, as picked on the phone. */
export interface OfferResultPick {
  result: OfferResult;
  lostReason: OfferLostReason | null;
  winningPrice: string;
  fellThrough: boolean;
  collapsedOn: string;
  collapseCondition: DealConditionKind | null;
}

export function resultPickFromOffer(offer: Offer, today: string): OfferResultPick {
  return {
    result: offer.result,
    lostReason: offer.lost_reason,
    winningPrice: offer.winning_price == null ? "" : String(offer.winning_price),
    fellThrough: !!offer.collapsed_on,
    collapsedOn: offer.collapsed_on ?? today,
    collapseCondition: offer.collapse_condition,
  };
}

/** The changes for updateOffer. A new result gets today's date; the same result keeps its date. */
export function offerChangesFromPick(offer: Offer, pick: OfferResultPick, today: string): Partial<OfferInput> {
  const lost = pick.result === "lost";
  const collapsed = pick.result === "accepted" && pick.fellThrough;
  const resultDate =
    pick.result === offer.result
      ? offer.result_date
      : pick.result === "pending"
        ? null
        : resultDateFor(offer.offer_date, today);
  return {
    result: pick.result,
    resultDate,
    lostReason: lost ? pick.lostReason : null,
    winningPrice: lost ? parseMoney(pick.winningPrice) : null,
    collapsedOn: collapsed ? pick.collapsedOn : null,
    collapseCondition: collapsed ? pick.collapseCondition : null,
  };
}

/** Newest offer first: by offer date, then by when it was entered. */
export function newestFirst(offers: readonly Offer[]): Offer[] {
  return [...offers].sort(
    (a, b) => b.offer_date.localeCompare(a.offer_date) || (b.created_at ?? "").localeCompare(a.created_at ?? ""),
  );
}

/** The offers the profile lists, and how many more "See All" would show. */
export function offersToShow(offers: readonly Offer[], showAll: boolean): { shown: Offer[]; more: number } {
  const sorted = newestFirst(offers);
  if (showAll || sorted.length <= OFFERS_SHOWN) return { shown: sorted, more: 0 };
  return { shown: sorted.slice(0, OFFERS_SHOWN), more: sorted.length - OFFERS_SHOWN };
}

/** A potential deal as the phone's data store holds it (stores/data-store PipelineDeal). */
export interface StoredPotentialDeal {
  id: string;
  client_id: string | null;
  side: string;
  stage: string;
  created_at: string;
}

/**
 * The client's most recent open buyer potential deal, for a buyer offer.
 * One still waiting on this phone isn't in the database yet, so it is
 * skipped: the writer would refuse an offer tied to it.
 */
export function buyerDealFor(
  pipeline: readonly StoredPotentialDeal[],
  clientId: string,
  isWaiting: (id: string) => boolean = () => false,
): string | null {
  const open = pipeline
    .filter((d) => d.client_id === clientId && d.side === "buyer" && d.stage !== "lost" && d.stage !== "closed" && !isWaiting(d.id))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return open[0]?.id ?? null;
}

/** The client's latest listing (the loader lists them oldest first), for a listing offer or showing. */
export function latestListing(
  sellers: ReadonlyArray<{ listingId: string | null; propertyAddress: string | null }>,
): { id: string; address: string | null } | null {
  for (let i = sellers.length - 1; i >= 0; i -= 1) {
    const s = sellers[i];
    if (s.listingId) return { id: s.listingId, address: s.propertyAddress };
  }
  return null;
}

/** The side a new offer starts on: the listing when the client only has a listing. */
export function defaultOfferSide(buyerDealId: string | null, listingId: string | null): OfferSide {
  return listingId && !buyerDealId ? "listing" : "buyer";
}

/** One look-back line: a string key under offers.lookback and its figures. */
export interface LookbackLine {
  key: string;
  values: Record<string, number>;
}

/** The buyer lines with a figure. A null figure is left out, never shown as 0. */
export function buyerLookbackLines(b: BuyerLookback): LookbackLine[] {
  const lines: LookbackLine[] = [
    { key: "homesShown", values: { n: b.showings } },
    { key: "offersWritten", values: { n: b.offers.written } },
  ];
  if (b.offers.accepted + b.offers.lost > 0) lines.push({ key: "wonLost", values: { won: b.offers.accepted, lost: b.offers.lost } });
  if (b.offers.winRatePct !== null) lines.push({ key: "winRate", values: { pct: b.offers.winRatePct } });
  if (b.daysToAcceptedOffer !== null) lines.push({ key: "daysToAccepted", values: { n: b.daysToAcceptedOffer } });
  return lines;
}

/** The seller lines with a figure, for one listing. */
export function sellerLookbackLines(s: SellerLookback): LookbackLine[] {
  const lines: LookbackLine[] = [];
  if (s.daysOnMarket !== null) {
    lines.push({ key: s.stillForSale ? "daysOnMarketSoFar" : "daysOnMarket", values: { n: s.daysOnMarket } });
  }
  lines.push({ key: "listingShowings", values: { n: s.showings } });
  lines.push({ key: "offersReceived", values: { n: s.offersReceived } });
  if (s.saleToListPct !== null) lines.push({ key: "saleToList", values: { pct: s.saleToListPct } });
  return lines;
}

/** Every look-back line key, for the string guard. */
export const LOOKBACK_LINE_KEYS = [
  "homesShown", "offersWritten", "wonLost", "winRate", "daysToAccepted",
  "daysOnMarket", "daysOnMarketSoFar", "listingShowings", "offersReceived", "saleToList",
] as const;
