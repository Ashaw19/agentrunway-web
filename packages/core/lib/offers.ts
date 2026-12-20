/**
 * Offers, listing showings and listing price changes (migration 00220):
 * the lists, the plain-words labels, the checks every surface runs before a
 * save, and the row shapers. Pure. The web client profile, the phone, the
 * Flight Crew tools and the connector all use these, so an offer is checked
 * and saved the same way everywhere.
 *
 * Writers: ./offer-writers.ts. Figures: ../engines/client-lookback-engine.ts.
 *
 * Deno: may be copied into the MCP edge function. Relative imports only.
 */

import type {
  DealConditionKind,
  ListingInterest,
  OfferLostReason,
  OfferResult,
  OfferSide,
  PipelineStage,
} from "../types/database";
import { CONDITION_KIND_LABELS, DEAL_CONDITION_KINDS } from "./deal-documents/conditions";

export { CONDITION_KIND_LABELS, DEAL_CONDITION_KINDS };

export const OFFER_SIDES: readonly OfferSide[] = ["buyer", "listing"];
export const OFFER_SIDE_LABELS: Record<OfferSide, string> = {
  buyer: "Offer for my buyer",
  listing: "Offer on my listing",
};

export const OFFER_RESULTS: readonly OfferResult[] = ["pending", "countered", "accepted", "lost", "withdrawn"];
export const OFFER_RESULT_LABELS: Record<OfferResult, string> = {
  pending: "Waiting for an answer",
  countered: "Countered",
  accepted: "Accepted",
  lost: "Lost",
  withdrawn: "Withdrawn",
};

/** Why an offer lost. On a listing offer, "lost" means the seller didn't take it. */
export const OFFER_LOST_REASONS: readonly OfferLostReason[] = [
  "price", "terms", "conditions", "competing_offer", "seller_declined", "other",
];
export const OFFER_LOST_REASON_LABELS: Record<OfferLostReason, string> = {
  price: "Price",
  terms: "Terms (dates, deposit, inclusions)",
  conditions: "Conditions",
  competing_offer: "Another offer with fewer conditions",
  seller_declined: "Seller turned it down",
  other: "Other",
};

export const LISTING_INTERESTS: readonly ListingInterest[] = ["none", "some", "strong"];
export const LISTING_INTEREST_LABELS: Record<ListingInterest, string> = {
  none: "Not interested",
  some: "Some interest",
  strong: "Strong interest",
};

export const PRICE_LIMIT = 100_000_000;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_DAY.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * True when an address has a civic number: some number followed by a word
 * ("12 King St", "Unit 4, 55 Main St", "1203 Route 111"). A street name on
 * its own ("King Street") is false. Used to warn, never to refuse: a lot
 * with no number yet is still saved.
 */
export function hasCivicNumber(address: string | null | undefined): boolean {
  const a = (address ?? "").trim();
  if (!a) return false;
  return /(^|[\s,#-])\d+[A-Za-z]?\s+[A-Za-z]/.test(a);
}

/** The warning shown when an address has no civic number. */
export const NO_CIVIC_NUMBER_WARNING =
  "This address has no civic number. Add it (for example 12 King St) so this property can be matched later.";

export interface OfferInput {
  side: OfferSide;
  clientId: string;
  pipelineDealId?: string | null;
  listingAppointmentId?: string | null;
  transactionId?: string | null;
  propertyAddress: string;
  listPrice?: number | null;
  offerPrice: number | null;
  escalationCap?: number | null;
  offerDate: string;
  competingOffers?: number | null;
  conditions?: DealConditionKind[];
  otherParty?: string | null;
  result?: OfferResult;
  resultDate?: string | null;
  lostReason?: OfferLostReason | null;
  winningPrice?: number | null;
  collapsedOn?: string | null;
  collapseCondition?: DealConditionKind | null;
  notes?: string | null;
}

function priceProblem(label: string, v: number | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > PRICE_LIMIT) return `${label} isn't a real price.`;
  return null;
}

/** What's wrong with an offer, in plain words. Empty when it can be saved. */
export function checkOffer(input: OfferInput): string[] {
  const problems: string[] = [];
  if (!OFFER_SIDES.includes(input.side)) problems.push("Pick whose offer this is: your buyer's, or one on your listing.");
  if (!input.clientId) problems.push("Pick the client first.");
  if (!(input.propertyAddress ?? "").trim()) problems.push("Add the property address.");
  if (input.offerPrice === null || input.offerPrice === undefined || !(input.offerPrice > 0)) problems.push("Add the offer price.");
  for (const [label, v] of [
    ["The offer price", input.offerPrice],
    ["The list price", input.listPrice],
    ["The escalation cap", input.escalationCap],
    ["The winning price", input.winningPrice],
  ] as const) {
    const p = priceProblem(label, v);
    if (p) problems.push(p);
  }
  if (input.escalationCap != null && input.offerPrice != null && input.escalationCap < input.offerPrice) {
    problems.push("The escalation cap is below the offer price.");
  }
  if (!isDay(input.offerDate)) problems.push("The offer date isn't a real date.");
  const result = input.result ?? "pending";
  if (!OFFER_RESULTS.includes(result)) problems.push("The result isn't one Agent Runway knows.");
  if (input.resultDate != null && input.resultDate !== "") {
    if (!isDay(input.resultDate)) problems.push("The result date isn't a real date.");
    else if (isDay(input.offerDate) && input.resultDate < input.offerDate) problems.push("The result date is before the offer date.");
  }
  if (input.competingOffers != null) {
    if (!Number.isInteger(input.competingOffers) || input.competingOffers < 0 || input.competingOffers > 100) {
      problems.push("The number of other offers isn't a whole number from 0 to 100.");
    }
  }
  for (const c of input.conditions ?? []) {
    if (!DEAL_CONDITION_KINDS.includes(c)) problems.push(`"${c}" isn't a condition Agent Runway knows.`);
  }
  if (input.lostReason != null) {
    if (result !== "lost") problems.push("A reason it lost only goes on a lost offer.");
    else if (!OFFER_LOST_REASONS.includes(input.lostReason)) problems.push("The reason it lost isn't one Agent Runway knows.");
  }
  if (input.winningPrice != null && result !== "lost") problems.push("The winning price only goes on a lost offer.");
  const collapsed = (input.collapsedOn != null && input.collapsedOn !== "") || input.collapseCondition != null;
  if (collapsed) {
    if (result !== "accepted") problems.push("Only an accepted offer can fall through.");
    if (!isDay(input.collapsedOn)) problems.push("Add the day it fell through.");
    else if (isDay(input.offerDate) && (input.collapsedOn as string) < input.offerDate) problems.push("The day it fell through is before the offer date.");
    if (input.collapseCondition == null) problems.push("Pick the condition it fell through on.");
    else if (!DEAL_CONDITION_KINDS.includes(input.collapseCondition)) problems.push("That condition isn't one Agent Runway knows.");
  }
  return problems;
}

/** Warnings that don't stop a save. */
export function offerWarnings(input: Pick<OfferInput, "propertyAddress">): string[] {
  return hasCivicNumber(input.propertyAddress) ? [] : [NO_CIVIC_NUMBER_WARNING];
}

const blankToNull = <T>(v: T | "" | undefined): T | null => (v === undefined || v === "" ? null : v);

/** The offers row for an input. Call checkOffer first. */
export function offerRow(input: OfferInput, userId: string, id: string): Record<string, unknown> {
  const result = input.result ?? "pending";
  return {
    id,
    user_id: userId,
    side: input.side,
    client_id: input.clientId,
    pipeline_deal_id: blankToNull(input.pipelineDealId),
    listing_appointment_id: blankToNull(input.listingAppointmentId),
    transaction_id: blankToNull(input.transactionId),
    property_address: input.propertyAddress.trim(),
    list_price: blankToNull(input.listPrice),
    offer_price: input.offerPrice,
    escalation_cap: blankToNull(input.escalationCap),
    offer_date: input.offerDate,
    competing_offers: blankToNull(input.competingOffers),
    conditions: [...new Set(input.conditions ?? [])],
    other_party: blankToNull(input.otherParty?.trim()),
    result,
    result_date: blankToNull(input.resultDate),
    lost_reason: result === "lost" ? blankToNull(input.lostReason) : null,
    winning_price: result === "lost" ? blankToNull(input.winningPrice) : null,
    collapsed_on: result === "accepted" ? blankToNull(input.collapsedOn) : null,
    collapse_condition: result === "accepted" ? blankToNull(input.collapseCondition) : null,
    notes: (input.notes ?? "").trim(),
  };
}

/** The input for a saved offers row (to edit it and save it again). */
export function offerInputFromRow(row: Record<string, unknown>): OfferInput {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    side: row.side as OfferSide,
    clientId: (row.client_id as string) ?? "",
    pipelineDealId: (row.pipeline_deal_id as string | null) ?? null,
    listingAppointmentId: (row.listing_appointment_id as string | null) ?? null,
    transactionId: (row.transaction_id as string | null) ?? null,
    propertyAddress: (row.property_address as string) ?? "",
    listPrice: num(row.list_price),
    offerPrice: num(row.offer_price),
    escalationCap: num(row.escalation_cap),
    offerDate: row.offer_date as string,
    competingOffers: num(row.competing_offers),
    conditions: (row.conditions as DealConditionKind[]) ?? [],
    otherParty: (row.other_party as string | null) ?? null,
    result: row.result as OfferResult,
    resultDate: (row.result_date as string | null) ?? null,
    lostReason: (row.lost_reason as OfferLostReason | null) ?? null,
    winningPrice: num(row.winning_price),
    collapsedOn: (row.collapsed_on as string | null) ?? null,
    collapseCondition: (row.collapse_condition as DealConditionKind | null) ?? null,
    notes: (row.notes as string) ?? "",
  };
}

// ── Buyer potential-deal stage ──────────────────────────────────────────────

const STAGE_ORDER: readonly PipelineStage[] = ["lead", "showing", "offer", "conditional", "firm", "closed"];

/**
 * The stage a buyer's potential deal moves to after this offer is saved, or
 * null to leave it. Forward only: an offer moves lead or showing to offer; an
 * accepted offer moves it to conditional (with conditions) or firm (without).
 * A lost or withdrawn offer never marks the potential deal lost (the buyer
 * may write another), a collapse never moves it back, and a potential deal
 * already lost or closed is left alone.
 */
export function stageAfterOffer(
  current: PipelineStage,
  offer: { result: OfferResult; conditions: readonly string[]; collapsedOn?: string | null },
): PipelineStage | null {
  if (current === "lost" || current === "closed") return null;
  const target: PipelineStage =
    offer.result === "accepted" && !offer.collapsedOn
      ? (offer.conditions.length > 0 ? "conditional" : "firm")
      : "offer";
  return STAGE_ORDER.indexOf(target) > STAGE_ORDER.indexOf(current) ? target : null;
}

// ── Listing showings and price changes ──────────────────────────────────────

export interface ListingShowingInput {
  clientId: string;
  listingAppointmentId?: string | null;
  showingDate: string;
  showingAgent?: string | null;
  brokerage?: string | null;
  feedback?: string | null;
  interest?: ListingInterest | null;
}

export function checkListingShowing(input: ListingShowingInput): string[] {
  const problems: string[] = [];
  if (!input.clientId) problems.push("Pick the seller first.");
  if (!isDay(input.showingDate)) problems.push("The showing date isn't a real date.");
  if (input.interest != null && !LISTING_INTERESTS.includes(input.interest)) problems.push("The interest level isn't one Agent Runway knows.");
  return problems;
}

export function listingShowingRow(input: ListingShowingInput, userId: string, id: string): Record<string, unknown> {
  return {
    id,
    user_id: userId,
    client_id: input.clientId,
    listing_appointment_id: blankToNull(input.listingAppointmentId),
    showing_date: input.showingDate,
    showing_agent: blankToNull(input.showingAgent?.trim()),
    brokerage: blankToNull(input.brokerage?.trim()),
    feedback: (input.feedback ?? "").trim(),
    interest: blankToNull(input.interest),
  };
}

export interface PriceChangeInput {
  clientId: string;
  listingAppointmentId?: string | null;
  changedOn: string;
  oldPrice?: number | null;
  newPrice: number;
  notes?: string | null;
}

export function checkPriceChange(input: PriceChangeInput): string[] {
  const problems: string[] = [];
  if (!input.clientId) problems.push("Pick the seller first.");
  if (!isDay(input.changedOn)) problems.push("The date isn't a real date.");
  if (!(input.newPrice > 0)) problems.push("Add the new price.");
  for (const [label, v] of [["The new price", input.newPrice], ["The old price", input.oldPrice]] as const) {
    const p = priceProblem(label, v);
    if (p) problems.push(p);
  }
  return problems;
}

export function priceChangeRow(input: PriceChangeInput, userId: string, id: string): Record<string, unknown> {
  return {
    id,
    user_id: userId,
    client_id: input.clientId,
    listing_appointment_id: blankToNull(input.listingAppointmentId),
    changed_on: input.changedOn,
    old_price: blankToNull(input.oldPrice),
    new_price: input.newPrice,
    notes: (input.notes ?? "").trim(),
  };
}
