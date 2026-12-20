/**
 * Pure helpers for the offer screens on the client profile and CRM Insights:
 * the offer form's text fields to and from an OfferInput, which potential
 * deal or listing an offer links to by default, and how the look-back
 * figures read. Every figure comes from engines/client-lookback-engine.ts;
 * nothing here works out a rate, an average or a day count.
 *
 * A figure the engine leaves null reads "Not known yet", never 0.
 */

import { fmtCurrency } from "@/lib/formatters";
import { parseMoneyLoose } from "@/lib/import/normalizers/normalize-money";
import {
  CONDITION_KIND_LABELS,
  OFFER_LOST_REASON_LABELS,
  type OfferInput,
} from "@agent-runway/core/lib/offers";
import type { OfferStats } from "@agent-runway/core/engines/client-lookback-engine";
import type {
  DealConditionKind,
  OfferLostReason,
  OfferResult,
  OfferSide,
} from "@/lib/types/database";

export const UNKNOWN = "Not known yet";

// ── Formatting ──────────────────────────────────────────────────────────────

/** "Dec 20, 2026", or "Not known yet". */
export function fmtDay(iso: string | null | undefined): string {
  if (!iso) return UNKNOWN;
  const d = new Date(`${iso.slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) return UNKNOWN;
  return d.toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" });
}

/** "1 day", "12 days", "12 days so far", or "Not known yet". */
export function fmtDays(n: number | null | undefined, soFar = false): string {
  if (n === null || n === undefined) return UNKNOWN;
  return `${n} ${n === 1 ? "day" : "days"}${soFar ? " so far" : ""}`;
}

/** "98.5%", or "Not known yet". */
export function fmtPct(n: number | null | undefined): string {
  if (n === null || n === undefined) return UNKNOWN;
  return `${n}%`;
}

/** "CA$450,000", or "Not known yet". */
export function fmtMoney(n: number | null | undefined): string {
  if (n === null || n === undefined) return UNKNOWN;
  return fmtCurrency(n);
}

/** A price change with its sign: "+CA$5,000", "-CA$10,000", "No change". */
export function fmtMoneyChange(n: number | null | undefined): string {
  if (n === null || n === undefined) return UNKNOWN;
  if (n === 0) return "No change";
  return `${n > 0 ? "+" : "-"}${fmtCurrency(Math.abs(n))}`;
}

/** A plain number with no trailing zeros ("2.5", "3"), or "Not known yet". */
export function fmtNumber(n: number | null | undefined): string {
  if (n === null || n === undefined) return UNKNOWN;
  return String(n);
}

// ── Offer statistics in words ───────────────────────────────────────────────

/** "Won 2 of 4 decided offers (50%)", or a line saying none are decided. */
export function winRateLine(stats: Pick<OfferStats, "accepted" | "lost" | "winRatePct">): string {
  const decided = stats.accepted + stats.lost;
  if (stats.winRatePct === null || decided === 0) return "No offers decided yet";
  return `Won ${stats.accepted} of ${decided} decided ${decided === 1 ? "offer" : "offers"} (${stats.winRatePct}%)`;
}

export function lostReasonLabel(reason: OfferLostReason | "not_recorded"): string {
  return reason === "not_recorded" ? "Not recorded" : OFFER_LOST_REASON_LABELS[reason] ?? reason;
}

export function conditionLabel(kind: DealConditionKind | null | undefined): string {
  if (!kind) return "Not recorded";
  return CONDITION_KIND_LABELS[kind] ?? kind;
}

/** The average gap to the winning price on lost offers, in words. */
export function gapToWinningLine(pct: number | null | undefined): string {
  if (pct === null || pct === undefined) return UNKNOWN;
  if (pct === 0) return "The winning price matched the offer, on average";
  return `The winning price was ${Math.abs(pct)}% ${pct > 0 ? "above" : "below"} the offer, on average`;
}

/** "3 (won 1)" for multiple-offer situations. */
export function multipleOfferLine(stats: Pick<OfferStats, "multipleOfferCount" | "multipleOfferWon">): string {
  if (stats.multipleOfferCount === 0) return "None";
  return `${stats.multipleOfferCount} (won ${stats.multipleOfferWon})`;
}

// ── The offer form ──────────────────────────────────────────────────────────

/** The offer dialog's fields, as typed. Prices and counts stay text until save. */
export interface OfferForm {
  side: OfferSide;
  pipelineDealId: string;
  listingAppointmentId: string;
  transactionId: string;
  propertyAddress: string;
  listPrice: string;
  offerPrice: string;
  escalationCap: string;
  offerDate: string;
  competingOffers: string;
  conditions: DealConditionKind[];
  otherParty: string;
  result: OfferResult;
  resultDate: string;
  lostReason: OfferLostReason | "";
  winningPrice: string;
  collapsedOn: string;
  collapseCondition: DealConditionKind | "";
  notes: string;
}

export function blankOfferForm(side: OfferSide, today: string): OfferForm {
  return {
    side,
    pipelineDealId: "",
    listingAppointmentId: "",
    transactionId: "",
    propertyAddress: "",
    listPrice: "",
    offerPrice: "",
    escalationCap: "",
    offerDate: today,
    competingOffers: "",
    conditions: [],
    otherParty: "",
    result: "pending",
    resultDate: "",
    lostReason: "",
    winningPrice: "",
    collapsedOn: "",
    collapseCondition: "",
    notes: "",
  };
}

const text = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n));

/** The form for a saved offer (from offerInputFromRow). */
export function offerFormFromInput(input: OfferInput): OfferForm {
  return {
    side: input.side,
    pipelineDealId: input.pipelineDealId ?? "",
    listingAppointmentId: input.listingAppointmentId ?? "",
    transactionId: input.transactionId ?? "",
    propertyAddress: input.propertyAddress ?? "",
    listPrice: text(input.listPrice),
    offerPrice: text(input.offerPrice),
    escalationCap: text(input.escalationCap),
    offerDate: input.offerDate ?? "",
    competingOffers: text(input.competingOffers),
    conditions: [...(input.conditions ?? [])],
    otherParty: input.otherParty ?? "",
    result: input.result ?? "pending",
    resultDate: input.resultDate ?? "",
    lostReason: input.lostReason ?? "",
    winningPrice: text(input.winningPrice),
    collapsedOn: input.collapsedOn ?? "",
    collapseCondition: input.collapseCondition ?? "",
    notes: input.notes ?? "",
  };
}

/** Blank is null; anything else is parsed (NaN when it isn't a number, so checkOffer says so). */
function money(v: string): number | null {
  if (!v.trim()) return null;
  return parseMoneyLoose(v);
}

function count(v: string): number | null {
  if (!v.trim()) return null;
  return Number(v.trim());
}

/**
 * The OfferInput for the form. The potential deal goes only on a buyer
 * offer and the listing only on a listing offer. The lost reason and
 * winning price go only on a lost offer; a collapse only on an accepted one.
 */
export function offerInputFromForm(form: OfferForm, clientId: string): OfferInput {
  const lost = form.result === "lost";
  const accepted = form.result === "accepted";
  return {
    side: form.side,
    clientId,
    pipelineDealId: form.side === "buyer" && form.pipelineDealId ? form.pipelineDealId : null,
    listingAppointmentId: form.side === "listing" && form.listingAppointmentId ? form.listingAppointmentId : null,
    transactionId: form.transactionId || null,
    propertyAddress: form.propertyAddress,
    listPrice: money(form.listPrice),
    offerPrice: money(form.offerPrice),
    escalationCap: money(form.escalationCap),
    offerDate: form.offerDate,
    competingOffers: count(form.competingOffers),
    conditions: [...form.conditions],
    otherParty: form.otherParty.trim() || null,
    result: form.result,
    resultDate: form.resultDate || null,
    lostReason: lost && form.lostReason ? form.lostReason : null,
    winningPrice: lost ? money(form.winningPrice) : null,
    collapsedOn: accepted && form.collapsedOn ? form.collapsedOn : null,
    collapseCondition: accepted && form.collapseCondition ? form.collapseCondition : null,
    notes: form.notes,
  };
}

// ── What an offer links to ──────────────────────────────────────────────────

export interface BuyerDealOption {
  id: string;
  address: string | null;
  stage: string;
  created_at: string;
}

const OPEN = (stage: string) => stage !== "closed" && stage !== "lost";

/** The buyer's most recent open potential deal, or null. */
export function defaultBuyerDealId(deals: readonly BuyerDealOption[]): string | null {
  const open = deals.filter((d) => OPEN(d.stage)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  return open[0]?.id ?? null;
}

/** The potential deals to offer in the picker: open ones, plus the one already linked. */
export function buyerDealChoices(deals: readonly BuyerDealOption[], linkedId: string | null): BuyerDealOption[] {
  return deals
    .filter((d) => OPEN(d.stage) || d.id === linkedId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export interface ListingOption {
  id: string;
  property_address: string | null;
  appointment_date: string;
  actual_list_price: number | null;
  estimated_list_price: number | null;
}

/** The seller's latest listing, or null. */
export function defaultListingId(listings: readonly ListingOption[]): string | null {
  const sorted = [...listings].sort((a, b) => b.appointment_date.localeCompare(a.appointment_date));
  return sorted[0]?.id ?? null;
}

/** The listing's current asking price: what it listed for, else the estimate. */
export function listingAskingPrice(listing: ListingOption | null | undefined): number | null {
  if (!listing) return null;
  return listing.actual_list_price ?? listing.estimated_list_price ?? null;
}
