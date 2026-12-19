/**
 * Listing appointments and referrals as the Deals tab shows them, beside the
 * pipeline. Named by the person, as on the website's Pipeline page (#403):
 * the client, or whoever was referred. Pure.
 */
import { OPPORTUNITY_DEFAULT_ODDS } from "@agent-runway/core/engines/opportunity-conversion-engine";
import type { ListingAppointment, OpportunityType, ReferralOpportunity } from "@agent-runway/core/types/database";

export interface OpenOpportunity {
  id: string;
  kind: Exclude<OpportunityType, "buyer_prospect">;
  title: string;
  /** A listing's address, when the title is the client. */
  address: string;
  /** Who sent a referral, or "". */
  referrer: string;
  /** The appointment's day, or the day the referral came in. */
  date: string;
  /** 0 when none was entered. */
  price: number;
  /** 0 to 1. */
  odds: number;
  expectedClose: string | null;
  notes: string;
}

type Named = { id: string; name: string };

/** A waiting one carries only what the form saved, so the rest can be missing. */
const oddsOf = (saved: number | null | undefined, kind: OpenOpportunity["kind"]) => Number(saved ?? OPPORTUNITY_DEFAULT_ODDS[kind]);

export function openOpportunities(listings: ListingAppointment[], referrals: ReferralOpportunity[], clients: Named[]): OpenOpportunity[] {
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const nameOf = (id: string | null | undefined) => (id ? names.get(id) ?? "" : "");
  return [
    ...listings.map((l): OpenOpportunity => {
      const client = nameOf(l.client_id);
      const address = l.property_address ?? "";
      return {
        id: l.id, kind: "listing_appointment", title: client || address, address: client ? address : "", referrer: "",
        date: l.appointment_date, price: Number(l.estimated_list_price ?? 0), odds: oddsOf(l.close_odds_pct, "listing_appointment"),
        expectedClose: l.expected_close_date ?? null, notes: l.notes ?? "",
      };
    }),
    ...referrals.map((r): OpenOpportunity => ({
      id: r.id, kind: "referral", title: r.referred_person_name, address: "", referrer: nameOf(r.referrer_client_id) || (r.referrer_name ?? ""),
      date: r.referral_date, price: Number(r.estimated_price ?? 0), odds: oddsOf(r.close_odds_pct, "referral"),
      expectedClose: r.expected_close_date ?? null, notes: r.notes ?? "",
    })),
  ];
}

/** Does it match what was typed in the Deals tab's search? */
export function opportunityMatches(o: OpenOpportunity, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || [o.title, o.address, o.referrer].some((s) => s.toLowerCase().includes(q));
}
