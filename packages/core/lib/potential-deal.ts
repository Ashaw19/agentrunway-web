/**
 * Adding a potential deal: the three kinds, what each needs, and the row each
 * saves. The website's Add Opportunity form and the phone's "+" both write
 * through here, so the two can't ask for different things.
 *
 *   listing_appointment → listing_appointments (status 'scheduled')
 *   buyer_prospect      → pipeline_deals (side 'buyer', stage 'lead')
 *   referral            → referral_opportunities (status 'open')
 *
 * Pure: it returns the problem's name, and each app has its own words for it.
 */
import { OPPORTUNITY_DEFAULT_ODDS } from "../engines/opportunity-conversion-engine";
import type { OpportunityType, ReferralType } from "../types/database";
import { FIELD_LIMITS } from "../validation/input-guards";

/** In the order both forms show them. */
export const POTENTIAL_DEAL_KINDS = ["listing_appointment", "buyer_prospect", "referral"] as const satisfies readonly OpportunityType[];

export const POTENTIAL_DEAL_TABLE = {
  listing_appointment: "listing_appointments",
  buyer_prospect: "pipeline_deals",
  referral: "referral_opportunities",
} as const satisfies Record<OpportunityType, string>;

/** What a new row carries besides the form's fields. An edit never touches these. */
export const NEW_POTENTIAL_DEAL = {
  listing_appointment: { status: "scheduled" },
  buyer_prospect: { side: "buyer", stage: "lead" },
  referral: { status: "open" },
} as const satisfies Record<OpportunityType, Record<string, string>>;

export const DEFAULT_COMMISSION = 0.025;
/** The database's own limits on pipeline_deals (chk_pd_commission_pct_range, chk_pd_estimated_price_*). */
export const MAX_COMMISSION = 0.25;
export const MAX_PRICE = 100_000_000;

/** The form, as typed. `id` is null until someone is picked from the client list. */
export interface PotentialDealForm {
  /** The seller (optional) or the buyer (required). Not used for a referral. */
  client: { id: string | null; name: string };
  address: string;
  /** A referral: who was sent to you, who sent them, and what they want to do. */
  referredName: string;
  referrer: { id: string | null; name: string };
  referralType: ReferralType;
  /** The appointment's day, or the day the referral came in. Not used for a buyer. */
  date: string;
  price: string;
  commission: string;
  odds: string;
  /** The quarter's last day (lib/close-quarter), or "". */
  expectedClose: string;
  /**
   * A listing only: the day it's expected on the market, or "" for none. Left
   * out by a form that doesn't ask (the phone's), and then never saved over.
   */
  goLive?: string;
  notes: string;
}

export type PotentialDealProblem =
  | "address_missing"
  | "buyer_missing"
  | "client_not_picked"
  | "referred_name_missing"
  | "price"
  | "commission"
  | "odds";

/** The odds a new one starts at, as the form's text ("40"). */
export function defaultOddsText(kind: OpportunityType): string {
  return String(Math.round(OPPORTUNITY_DEFAULT_ODDS[kind] * 100));
}

export function blankPotentialDeal(kind: OpportunityType, today: string): PotentialDealForm {
  return {
    client: { id: null, name: "" },
    address: "",
    referredName: "",
    referrer: { id: null, name: "" },
    referralType: "unknown",
    date: today,
    price: "",
    commission: "2.5",
    odds: defaultOddsText(kind),
    expectedClose: "",
    notes: "",
  };
}

/**
 * A typed number: null when blank, NaN when it isn't one. "$450,000" and
 * "450 000" are 450000; a lone comma with one or two digits after it is a
 * French decimal ("2,5").
 */
function typedNumber(raw: string): number | null {
  const s = raw.replace(/[\s$%\u00a0\u202f]/g, "");
  if (s === "") return null;
  return Number(/^\d+,\d{1,2}$/.test(s) ? s.replace(",", ".") : s.replace(/,/g, ""));
}

const inRange = (n: number | null, max: number) => n === null || (Number.isFinite(n) && n >= 0 && n <= max);
/** 2.5 → 0.025, without 0.07 becoming 0.07000000000000001. */
const fraction = (pct: number) => Math.round(pct * 10_000) / 1_000_000;

/** The columns the form fills, or what's wrong with it. */
export function potentialDealFields(
  kind: OpportunityType,
  form: PotentialDealForm,
  today: string,
): { ok: true; fields: Record<string, unknown> } | { ok: false; problem: PotentialDealProblem } {
  const fail = (problem: PotentialDealProblem) => ({ ok: false as const, problem });
  const address = form.address.trim().slice(0, FIELD_LIMITS.address);
  const clientName = form.client.name.trim().slice(0, FIELD_LIMITS.clientName);
  const referredName = form.referredName.trim().slice(0, FIELD_LIMITS.clientName);

  if (kind === "listing_appointment" && !address) return fail("address_missing");
  if (kind === "buyer_prospect" && !clientName) return fail("buyer_missing");
  if (kind !== "referral" && clientName && !form.client.id) return fail("client_not_picked");
  if (kind === "referral" && !referredName) return fail("referred_name_missing");

  const price = typedNumber(form.price);
  if (!inRange(price, MAX_PRICE)) return fail("price");
  const commission = typedNumber(form.commission);
  if (!inRange(commission, MAX_COMMISSION * 100)) return fail("commission");
  const odds = typedNumber(form.odds);
  if (!inRange(odds, 100)) return fail("odds");

  const commissionPct = commission === null ? DEFAULT_COMMISSION : fraction(commission);
  const oddsPct = odds === null ? null : fraction(odds);
  const close = form.expectedClose || null;
  const notes = form.notes.trim().slice(0, FIELD_LIMITS.notes);

  if (kind === "listing_appointment") {
    return { ok: true, fields: {
      client_id: form.client.id,
      property_address: address,
      appointment_date: form.date || today,
      estimated_list_price: price,
      estimated_commission_pct: commissionPct,
      close_odds_pct: oddsPct,
      expected_close_date: close,
      ...(form.goLive === undefined ? {} : { go_live_date: form.goLive || null }),
      notes: notes || null,
    } };
  }
  if (kind === "buyer_prospect") {
    // address, client_name and notes are NOT NULL here: a blank goes as ''.
    return { ok: true, fields: {
      client_id: form.client.id,
      client_name: clientName,
      address,
      estimated_price: price ?? 0,
      estimated_commission_pct: commissionPct,
      probability_override: oddsPct,
      expected_close_date: close,
      notes,
    } };
  }
  return { ok: true, fields: {
    referred_person_name: referredName,
    referrer_name: form.referrer.name.trim().slice(0, FIELD_LIMITS.clientName) || null,
    referrer_client_id: form.referrer.id,
    referral_type: form.referralType,
    referral_date: form.date || today,
    estimated_price: price,
    estimated_commission_pct: commissionPct,
    close_odds_pct: oddsPct ?? OPPORTUNITY_DEFAULT_ODDS.referral,
    expected_close_date: close,
    notes: notes || null,
  } };
}

/** listing_appointments.status values that are no longer open (opportunities_v, 00193). */
export const DONE_LISTING_STATUSES: readonly string[] = ["sold", "active", "expired", "withdrawn", "lost"];
