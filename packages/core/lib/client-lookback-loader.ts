/**
 * Reads what the client look-back engine needs, for one client or for all
 * clients, with the signed-in user's own client (RLS applies). Every surface
 * (web client profile, CRM Insights, phone, Flight Crew, connector) loads
 * through here and works the figures out with
 * engines/client-lookback-engine.ts.
 *
 * Closing dates: client_records.close_date for the client on that side
 * (buyer, seller or both), else, for a buyer, the closed deal recorded from
 * the client's potential deal (transactions.pipeline_deal_id).
 *
 * Sellers get one look-back per listing. An offer, showing or price change
 * not tied to a listing goes with the client's latest listing.
 *
 * Deno: may be copied into the MCP edge function. Relative imports only.
 */

import type { DbClient } from "./db-client";
import type { ListingPriceChange, ListingShowing, Offer } from "../types/database";
import {
  buyerLookback,
  lookbackTotalsByYear,
  sellerLookback,
  type BuyerLookback,
  type SellerListing,
  type SellerLookback,
  type YearTotals,
} from "../engines/client-lookback-engine";

const ROW_CAP = 5000;

interface ListingRow extends SellerListing {
  id: string;
  client_id: string | null;
  property_address: string | null;
}

export interface SellerLookbackForListing {
  listingId: string | null;
  propertyAddress: string | null;
  lookback: SellerLookback;
}

export interface ClientLookback {
  clientId: string;
  /** Null when the client has no buyer-side records. */
  buyer: BuyerLookback | null;
  sellers: SellerLookbackForListing[];
  offers: Offer[];
  listingShowings: ListingShowing[];
  priceChanges: ListingPriceChange[];
}

interface RawData {
  clients: Array<{ id: string; created_at: string; first_contacted_at: string | null }>;
  firstActivity: Map<string, string>;
  propertyShowings: Array<{ client_id: string; showing_date: string }>;
  offers: Offer[];
  listingShowings: ListingShowing[];
  priceChanges: ListingPriceChange[];
  listings: ListingRow[];
  records: Array<{ client_id: string | null; side: string | null; close_date: string | null }>;
  buyerDeals: Array<{ id: string; client_id: string | null }>;
  dealCloses: Array<{ pipeline_deal_id: string | null; date: string; status: string | null }>;
}

async function rows<T>(query: PromiseLike<{ data: unknown; error: { message?: string } | null }>, what: string): Promise<T[]> {
  const { data, error } = await query;
  if (error) throw new Error(`Couldn't read ${what}: ${error.message ?? "something went wrong"}`);
  return (data as T[] | null) ?? [];
}

async function loadRaw(db: DbClient, userId: string, clientIds: string[] | null): Promise<RawData> {
  const scoped = (q: any) => (clientIds ? q.in("client_id", clientIds) : q); // eslint-disable-line @typescript-eslint/no-explicit-any
  const [offers, listingShowings, priceChanges, listings, propertyShowings, records, buyerDeals] = await Promise.all([
    rows<Offer>(scoped(db.from("offers").select("*").eq("user_id", userId)).limit(ROW_CAP), "offers"),
    rows<ListingShowing>(scoped(db.from("listing_showings").select("*").eq("user_id", userId)).limit(ROW_CAP), "listing showings"),
    rows<ListingPriceChange>(scoped(db.from("listing_price_changes").select("*").eq("user_id", userId)).limit(ROW_CAP), "price changes"),
    rows<ListingRow>(
      scoped(db.from("listing_appointments")
        .select("id, client_id, property_address, appointment_date, listing_agreement_date, estimated_list_price, actual_list_price, actual_sale_price, status")
        .eq("user_id", userId)).limit(ROW_CAP),
      "listings",
    ),
    rows<{ client_id: string; showing_date: string }>(scoped(db.from("property_showings").select("client_id, showing_date").eq("user_id", userId)).limit(ROW_CAP), "showings"),
    rows<{ client_id: string | null; side: string | null; close_date: string | null }>(
      scoped(db.from("client_records").select("client_id, side, close_date").eq("user_id", userId)).limit(ROW_CAP),
      "deal history",
    ),
    rows<{ id: string; client_id: string | null }>(
      scoped(db.from("pipeline_deals").select("id, client_id").eq("user_id", userId).eq("side", "buyer")).limit(ROW_CAP),
      "potential deals",
    ),
  ]);

  const ids = clientIds ?? [...new Set([
    ...offers.map((o) => o.client_id),
    ...listingShowings.map((s) => s.client_id),
    ...priceChanges.map((p) => p.client_id),
    ...listings.map((l) => l.client_id),
    ...propertyShowings.map((s) => s.client_id),
  ].filter((v): v is string => !!v))];

  const dealIds = buyerDeals.map((d) => d.id);
  const [clients, activities, dealCloses] = await Promise.all([
    ids.length
      ? rows<{ id: string; created_at: string; first_contacted_at: string | null }>(
          db.from("clients").select("id, created_at, first_contacted_at").eq("user_id", userId).in("id", ids),
          "clients",
        )
      : Promise.resolve([]),
    ids.length
      ? rows<{ client_id: string; activity_date: string }>(
          db.from("contact_activities").select("client_id, activity_date").eq("user_id", userId).in("client_id", ids)
            .order("activity_date", { ascending: true }).limit(ROW_CAP),
          "activities",
        )
      : Promise.resolve([]),
    dealIds.length
      ? rows<{ pipeline_deal_id: string | null; date: string; status: string | null }>(
          db.from("transactions").select("pipeline_deal_id, date, status").eq("user_id", userId).in("pipeline_deal_id", dealIds),
          "closed deals",
        )
      : Promise.resolve([]),
  ]);

  const firstActivity = new Map<string, string>();
  for (const a of activities) {
    const seen = firstActivity.get(a.client_id);
    if (!seen || a.activity_date < seen) firstActivity.set(a.client_id, a.activity_date);
  }

  return { clients, firstActivity, propertyShowings, offers, listingShowings, priceChanges, listings, records, buyerDeals, dealCloses };
}

function latestDay(days: Array<string | null | undefined>): string | null {
  const real = days.filter((d): d is string => !!d).sort();
  return real.length ? real[real.length - 1] : null;
}

function buildForClient(raw: RawData, clientId: string, today: string): ClientLookback {
  const client = raw.clients.find((c) => c.id === clientId);
  const offers = raw.offers.filter((o) => o.client_id === clientId);
  const listingShowings = raw.listingShowings.filter((s) => s.client_id === clientId);
  const priceChanges = raw.priceChanges.filter((p) => p.client_id === clientId);
  const listings = raw.listings
    .filter((l) => l.client_id === clientId)
    .sort((a, b) => (a.appointment_date ?? "").localeCompare(b.appointment_date ?? ""));
  const showings = raw.propertyShowings.filter((s) => s.client_id === clientId);
  const records = raw.records.filter((r) => r.client_id === clientId);
  const buyerOffers = offers.filter((o) => o.side === "buyer");
  const listingOffers = offers.filter((o) => o.side === "listing");
  const buyerDealIds = new Set(raw.buyerDeals.filter((d) => d.client_id === clientId).map((d) => d.id));

  let buyer: BuyerLookback | null = null;
  if (client && (buyerOffers.length || showings.length || buyerDealIds.size)) {
    const recordClose = latestDay(records.filter((r) => r.side === "buyer" || r.side === "both").map((r) => r.close_date));
    const dealClose = latestDay(
      raw.dealCloses.filter((t) => t.pipeline_deal_id && buyerDealIds.has(t.pipeline_deal_id) && t.status !== "fallen").map((t) => t.date),
    );
    buyer = buyerLookback({
      client,
      firstActivityAt: raw.firstActivity.get(clientId) ?? null,
      showings,
      offers: buyerOffers,
      closeDate: recordClose ?? dealClose,
      today,
    });
  }

  const sellers: SellerLookbackForListing[] = [];
  if (listings.length || listingOffers.length || listingShowings.length || priceChanges.length) {
    const sellerClose = latestDay(records.filter((r) => r.side === "seller" || r.side === "both").map((r) => r.close_date));
    const latest = listings[listings.length - 1]?.id ?? null;
    const belongs = (listingId: string | null, target: string | null) => (listingId ?? latest) === target;
    const targets: Array<ListingRow | null> = listings.length ? listings : [null];
    for (const listing of targets) {
      const target = listing?.id ?? null;
      sellers.push({
        listingId: target,
        propertyAddress: listing?.property_address ?? listingOffers[0]?.property_address ?? null,
        lookback: sellerLookback({
          listing,
          showings: listingShowings.filter((s) => belongs(s.listing_appointment_id, target)),
          offers: listingOffers.filter((o) => belongs(o.listing_appointment_id, target)),
          priceChanges: priceChanges.filter((p) => belongs(p.listing_appointment_id, target)),
          // The closing date belongs to the latest listing only.
          closeDate: target === latest ? sellerClose : null,
          today,
        }),
      });
    }
  }

  return { clientId, buyer, sellers, offers, listingShowings, priceChanges };
}

/** One client's look-back. Throws only when a read fails (the caller shows it). */
export async function loadClientLookback(db: DbClient, userId: string, clientId: string, today: string): Promise<ClientLookback> {
  const raw = await loadRaw(db, userId, [clientId]);
  return buildForClient(raw, clientId, today);
}

export interface LookbackTotals {
  years: YearTotals[];
  clients: ClientLookback[];
}

/** Every client with offers, showings or listings, and the totals by year. */
export async function loadLookbackTotals(db: DbClient, userId: string, today: string): Promise<LookbackTotals> {
  const raw = await loadRaw(db, userId, null);
  const clients = raw.clients.map((c) => buildForClient(raw, c.id, today));
  const years = lookbackTotalsByYear({
    buyers: clients.map((c) => c.buyer).filter((b): b is BuyerLookback => !!b),
    sellers: clients.flatMap((c) => c.sellers.map((s) => s.lookback)),
    buyerOffers: raw.offers.filter((o) => o.side === "buyer"),
    listingOffers: raw.offers.filter((o) => o.side === "listing"),
    today,
  });
  return { years, clients };
}
