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
import { atlanticISODate } from "./local-date";
import {
  buyerLookback,
  lookbackTotalsByYear,
  sellerLookback,
  type BuyerLookback,
  type SellerListing,
  type SellerLookback,
  type YearTotals,
} from "../engines/client-lookback-engine";

/** The most rows read from one table (a safety stop, far above one agent's records). */
const ROW_CAP = 20000;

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
  /** Each client's activity days, oldest first. */
  activityDays: Map<string, string[]>;
  propertyShowings: Array<{ client_id: string; showing_date: string }>;
  offers: Offer[];
  listingShowings: ListingShowing[];
  priceChanges: ListingPriceChange[];
  listings: ListingRow[];
  records: Array<{ client_id: string | null; side: string | null; close_date: string | null }>;
  buyerDeals: Array<{ id: string; client_id: string | null; created_at: string }>;
  dealCloses: Array<{ pipeline_deal_id: string | null; date: string; status: string | null }>;
}

type Query = PromiseLike<{ data: unknown; error: { message?: string } | null }> & {
  range: (from: number, to: number) => Query;
};

/** PostgREST returns at most 1,000 rows a request: read page by page. */
const PAGE = 1000;
async function allRows<T>(make: () => Query, what: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; out.length < ROW_CAP; from += PAGE) {
    const { data, error } = await make().range(from, from + PAGE - 1);
    if (error) throw new Error(`Couldn't read ${what}: ${error.message ?? "something went wrong"}`);
    const page = (data as T[] | null) ?? [];
    out.push(...page);
    if (page.length < PAGE) break;
  }
  return out;
}

/** An .in() filter in chunks, so a long id list never makes a URL too long. */
async function inChunks<T>(ids: string[], make: (chunk: string[]) => Query, what: string): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 100) out.push(...(await allRows<T>(() => make(ids.slice(i, i + 100)), what)));
  return out;
}

async function loadRaw(db: DbClient, userId: string, clientIds: string[] | null): Promise<RawData> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scoped = (q: any): Query => (clientIds ? q.in("client_id", clientIds) : q);
  const [offers, listingShowings, priceChanges, listings, propertyShowings, records, buyerDeals] = await Promise.all([
    allRows<Offer>(() => scoped(db.from("offers").select("*").eq("user_id", userId).order("id")), "offers"),
    allRows<ListingShowing>(() => scoped(db.from("listing_showings").select("*").eq("user_id", userId).order("id")), "listing showings"),
    allRows<ListingPriceChange>(() => scoped(db.from("listing_price_changes").select("*").eq("user_id", userId).order("id")), "price changes"),
    allRows<ListingRow>(
      () => scoped(db.from("listing_appointments")
        .select("id, client_id, property_address, appointment_date, listing_agreement_date, go_live_date, estimated_list_price, actual_list_price, actual_sale_price, status")
        .eq("user_id", userId).order("id")),
      "listings",
    ),
    allRows<{ client_id: string; showing_date: string }>(
      () => scoped(db.from("property_showings").select("client_id, showing_date").eq("user_id", userId).order("id")),
      "showings",
    ),
    allRows<{ client_id: string | null; side: string | null; close_date: string | null }>(
      () => scoped(db.from("client_records").select("client_id, side, close_date").eq("user_id", userId).order("id")),
      "deal history",
    ),
    allRows<{ id: string; client_id: string | null; created_at: string }>(
      () => scoped(db.from("pipeline_deals").select("id, client_id, created_at").eq("user_id", userId).eq("side", "buyer").order("id")),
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
    inChunks<{ id: string; created_at: string; first_contacted_at: string | null }>(
      ids, (chunk) => db.from("clients").select("id, created_at, first_contacted_at").eq("user_id", userId).in("id", chunk).order("id"), "clients",
    ),
    inChunks<{ client_id: string; activity_date: string }>(
      ids, (chunk) => db.from("contact_activities").select("client_id, activity_date").eq("user_id", userId).in("client_id", chunk).order("id"), "activities",
    ),
    inChunks<{ pipeline_deal_id: string | null; date: string; status: string | null }>(
      dealIds, (chunk) => db.from("transactions").select("pipeline_deal_id, date, status").eq("user_id", userId).in("pipeline_deal_id", chunk).order("id"), "closed deals",
    ),
  ]);

  const activityDays = new Map<string, string[]>();
  for (const a of activities) {
    const day = dayOf(a.activity_date);
    if (!day) continue;
    const list = activityDays.get(a.client_id) ?? [];
    list.push(day);
    activityDays.set(a.client_id, list);
  }
  for (const list of activityDays.values()) list.sort();

  return { clients, activityDays, propertyShowings, offers, listingShowings, priceChanges, listings, records, buyerDeals, dealCloses };
}

/** A stored date or timestamp as its Atlantic calendar day. */
function dayOf(v: string | null | undefined): string | null {
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : atlanticISODate(d);
}

function sortedDays(days: Array<string | null | undefined>): string[] {
  return days.filter((d): d is string => !!d).sort();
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
  const buyerDeals = raw.buyerDeals.filter((d) => d.client_id === clientId);
  const buyerDealIds = new Set(buyerDeals.map((d) => d.id));

  let buyer: BuyerLookback | null = null;
  if (client && (buyerOffers.length || showings.length || buyerDeals.length)) {
    // This search starts at its first showing, offer or potential deal. A
    // repeat client's earlier purchase closed before that: it isn't this
    // search's closing, and contact before it isn't this search's first contact.
    const cycleStart = sortedDays([
      ...showings.map((s) => s.showing_date),
      ...buyerOffers.map((o) => o.offer_date),
      ...buyerDeals.map((d) => dayOf(d.created_at)),
    ])[0] ?? null;
    const closes = sortedDays([
      ...records.filter((r) => r.side === "buyer" || r.side === "both").map((r) => r.close_date),
      ...raw.dealCloses
        .filter((t) => t.pipeline_deal_id && buyerDealIds.has(t.pipeline_deal_id) && t.status !== "fallen")
        .map((t) => t.date),
    ]);
    const before = cycleStart ? closes.filter((d) => d < cycleStart) : [];
    const previousClose = before.length ? before[before.length - 1] : null;
    const thisClose = cycleStart ? closes.find((d) => d >= cycleStart) ?? null : closes[closes.length - 1] ?? null;
    const activities = raw.activityDays.get(clientId) ?? [];
    buyer = buyerLookback({
      client: previousClose
        ? { created_at: cycleStart!, first_contacted_at: null }
        : client,
      firstActivityAt: previousClose ? activities.find((d) => d > previousClose) ?? null : activities[0] ?? null,
      showings,
      offers: buyerOffers,
      closeDate: thisClose,
      today,
    });
  }

  const sellers: SellerLookbackForListing[] = [];
  if (listings.length || listingOffers.length || listingShowings.length || priceChanges.length) {
    const sellerCloses = sortedDays(records.filter((r) => r.side === "seller" || r.side === "both").map((r) => r.close_date));
    const latest = listings[listings.length - 1]?.id ?? null;
    const belongs = (listingId: string | null, target: string | null) => (listingId ?? latest) === target;
    const targets: Array<ListingRow | null> = listings.length ? listings : [null];
    targets.forEach((listing, i) => {
      const target = listing?.id ?? null;
      const theseOffers = listingOffers.filter((o) => belongs(o.listing_appointment_id, target));
      // A sale closes after its own listing began and before the next one did.
      const from = listing?.appointment_date ?? sortedDays(theseOffers.map((o) => o.offer_date))[0] ?? null;
      const until = targets[i + 1]?.appointment_date ?? null;
      const closeDate = from
        ? sellerCloses.find((d) => d >= from && (!until || d < until)) ?? null
        : null;
      sellers.push({
        listingId: target,
        propertyAddress: listing?.property_address ?? theseOffers[0]?.property_address ?? null,
        lookback: sellerLookback({
          listing,
          showings: listingShowings.filter((s) => belongs(s.listing_appointment_id, target)),
          offers: theseOffers,
          priceChanges: priceChanges.filter((p) => belongs(p.listing_appointment_id, target)),
          closeDate,
          today,
        }),
      });
    });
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
