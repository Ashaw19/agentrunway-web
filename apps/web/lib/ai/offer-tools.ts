/**
 * Offers, listing showings and listing price changes, for Flight Crew and
 * (through the bridge) Claude and Duet:
 *
 *   logOffer              write: an offer for Andrew's buyer, or on his listing
 *   updateOffer           write: its result, why it lost, a collapse, any field
 *   deleteOffer           write: remove one (the bridge asks for his OK first)
 *   logListingShowing     write: another agent showed his listing
 *   logListingPriceChange write: the listing's asking price changed
 *   searchOffers          read: offers by client, result, side or year
 *   getClientLookback     read: how he did as one client's agent
 *   getOfferStats         read: offer totals and averages by year
 *
 * Every write goes through core offer-writers on the request's own client, so
 * the checks are the ones the web page and the phone run, and the write
 * ledger records every row it touches (the offer, and the potential deal's
 * stage or the listing's price when they move) so one Undo puts them all back.
 * Every figure on a read comes from the look-back engine, never worked out
 * here.
 */

import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import {
  CONDITION_KIND_LABELS,
  OFFER_LOST_REASON_LABELS,
  OFFER_RESULT_LABELS,
  type OfferInput,
} from "@agent-runway/core/lib/offers";
import {
  deleteOffer,
  updateOffer,
  writeListingShowing,
  writeOffer,
  writePriceChange,
  type OfferWriteOutcome,
} from "@agent-runway/core/lib/offer-writers";
import { loadClientLookback, loadLookbackTotals } from "@agent-runway/core/lib/client-lookback-loader";
import { ACTIVE_PIPELINE_STAGES, type DealConditionKind, type Offer } from "@agent-runway/core/types/database";
import { unsureWrite } from "@/lib/ai/tool-failure";

export const OFFER_TOOL_NAMES = [
  "logOffer",
  "updateOffer",
  "deleteOffer",
  "logListingShowing",
  "logListingPriceChange",
  "searchOffers",
  "getClientLookback",
  "getOfferStats",
] as const;

/** The writes among them: each waits behind an approval card. */
export const OFFER_WRITE_TOOL_NAMES = [
  "logOffer",
  "updateOffer",
  "deleteOffer",
  "logListingShowing",
  "logListingPriceChange",
] as const;

// z.enum needs a tuple; a test pins each to the core list.
export const SIDES = ["buyer", "listing"] as const;
export const RESULTS = ["pending", "countered", "accepted", "lost", "withdrawn"] as const;
export const LOST_REASONS = ["price", "terms", "conditions", "competing_offer", "seller_declined", "other"] as const;
export const INTERESTS = ["none", "some", "strong"] as const;
export const CONDITIONS = [
  "inspection", "financing", "insurance", "appraisal", "water", "septic", "wett",
  "radon", "condo_documents", "survey", "lawyer_review", "sale_of_buyer_property", "other",
] as const satisfies readonly DealConditionKind[];

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const PRICE = z.number().min(0).max(100_000_000);
const MAX_RESULTS = 25;

const money = (n: number | null | undefined): string =>
  n === null || n === undefined ? "price not recorded" : `$${Number(n).toLocaleString("en-CA", { maximumFractionDigits: 0 })}`;

/**
 * A writer's answer as text for the model. A database refusal and a plain
 * check ("Add the offer price.") come back in the writer's own words. An
 * answer with no database code that says "Couldn't" is a thrown error or a
 * dropped connection: the save may or may not have landed, so it says so.
 */
function writeReply(out: OfferWriteOutcome, action: string, saved: (out: OfferWriteOutcome) => string): string {
  if (!out.ok) {
    return out.code !== undefined || !out.message.startsWith("Couldn't") ? out.message : unsureWrite(action);
  }
  const lines = [saved(out)];
  for (const w of out.warnings ?? []) lines.push(`Note: ${w}`);
  if (out.alreadySaved) lines.push("This was already saved, so nothing new was added.");
  return lines.join("\n");
}

function offerLine(o: Offer, clientName: string | null): string {
  const parts = [
    o.offer_date,
    o.side === "buyer" ? "buyer's offer" : "offer on my listing",
    clientName ?? "client not named",
    o.property_address || "no address",
    `offered ${money(o.offer_price)}`,
  ];
  if (o.list_price != null) parts.push(`list ${money(o.list_price)}`);
  let result = OFFER_RESULT_LABELS[o.result];
  if (o.result === "lost" && o.lost_reason) result += ` (${OFFER_LOST_REASON_LABELS[o.lost_reason]})`;
  parts.push(result);
  if (o.result === "lost" && o.winning_price != null) parts.push(`winning price ${money(o.winning_price)}`);
  if (o.collapsed_on) {
    parts.push(`fell through ${o.collapsed_on}${o.collapse_condition ? ` on ${CONDITION_KIND_LABELS[o.collapse_condition]}` : ""}`);
  }
  if (o.competing_offers != null) parts.push(`${o.competing_offers} other offer${o.competing_offers === 1 ? "" : "s"}`);
  if (o.conditions.length) parts.push(`conditions: ${o.conditions.map((c) => CONDITION_KIND_LABELS[c]).join(", ")}`);
  return `${parts.join(" · ")} [offer id ${o.id}]`;
}

export function createOfferTools(supabase: SupabaseClient, userId: string): ToolSet {
  /** The client's newest open potential deal on the buyer side, if any. */
  async function openBuyerDealId(clientId: string): Promise<string | null> {
    const { data } = await supabase
      .from("pipeline_deals")
      .select("id")
      .eq("user_id", userId)
      .eq("client_id", clientId)
      .eq("side", "buyer")
      .in("stage", [...ACTIVE_PIPELINE_STAGES])
      .order("created_at", { ascending: false })
      .limit(1);
    const row = ((data ?? []) as Array<{ id: string }>)[0];
    return row?.id ?? null;
  }

  /** The client's latest listing, if any. */
  async function latestListingId(clientId: string): Promise<string | null> {
    const { data } = await supabase
      .from("listing_appointments")
      .select("id")
      .eq("user_id", userId)
      .eq("client_id", clientId)
      .order("appointment_date", { ascending: false })
      .limit(1);
    const row = ((data ?? []) as Array<{ id: string }>)[0];
    return row?.id ?? null;
  }

  return {
    logOffer: tool({
      description:
        "Record an offer, with its result when it is known: an offer Andrew wrote for his buyer (side buyer) or an offer made on his listing (side listing). Search for the client first (searchClients) and pass clientId. A buyer's offer is linked to the client's open potential deal and a listing offer to the client's latest listing unless you pass pipelineDealId or listingAppointmentId. Saving a buyer's offer moves that potential deal forward (offer, or conditional or firm once accepted); it never marks one lost. Give result and resultDate only when the agent says how it came out: accepted, lost (with lostReason, and winningPrice when he knows it), countered, withdrawn or still pending. competingOffers is the number of OTHER offers on the property. Use the full street address with the civic number. Not for a closed deal: use recordTransaction.",
      inputSchema: z.object({
        clientId: z.string().uuid(),
        side: z.enum(SIDES),
        propertyAddress: z.string().min(1).max(300),
        offerPrice: PRICE,
        listPrice: PRICE.optional(),
        escalationCap: PRICE.optional().describe("The most the offer would climb to, if it had an escalation clause."),
        offerDate: DAY.optional().describe("YYYY-MM-DD. Defaults to today."),
        competingOffers: z.number().int().min(0).max(100).optional(),
        conditions: z.array(z.enum(CONDITIONS)).optional().describe("The conditions written into the offer."),
        otherParty: z.string().max(200).optional().describe("The other side's agent or brokerage."),
        result: z.enum(RESULTS).optional().describe("Defaults to pending."),
        resultDate: DAY.optional(),
        lostReason: z.enum(LOST_REASONS).optional().describe("Only on a lost offer."),
        winningPrice: PRICE.optional().describe("What the property sold for, on a lost offer."),
        pipelineDealId: z.string().uuid().optional().describe("The buyer's potential deal, from searchPipelineDeals. Left out: the client's open one."),
        listingAppointmentId: z.string().uuid().optional().describe("The listing, from searchListingAppointments. Left out: the client's latest."),
        notes: z.string().max(2000).optional(),
      }),
      needsApproval: true,
      execute: async (a) => {
        try {
          let pipelineDealId = a.pipelineDealId ?? null;
          let listingAppointmentId = a.listingAppointmentId ?? null;
          if (a.side === "buyer" && !pipelineDealId) pipelineDealId = await openBuyerDealId(a.clientId);
          if (a.side === "listing" && !listingAppointmentId) listingAppointmentId = await latestListingId(a.clientId);
          const input: OfferInput = {
            side: a.side,
            clientId: a.clientId,
            pipelineDealId,
            listingAppointmentId,
            propertyAddress: a.propertyAddress,
            offerPrice: a.offerPrice,
            listPrice: a.listPrice ?? null,
            escalationCap: a.escalationCap ?? null,
            offerDate: a.offerDate ?? atlanticISODate(),
            competingOffers: a.competingOffers ?? null,
            conditions: a.conditions ?? [],
            otherParty: a.otherParty ?? null,
            result: a.result ?? "pending",
            resultDate: a.resultDate ?? null,
            lostReason: a.lostReason ?? null,
            winningPrice: a.winningPrice ?? null,
            notes: a.notes ?? "",
          };
          const out = await writeOffer(supabase, userId, input);
          return writeReply(out, "save the offer", (o) => {
            const link = a.side === "buyer"
              ? (pipelineDealId ? "linked to the client's potential deal" : "not linked to a potential deal (the client has no open one)")
              : (listingAppointmentId ? "linked to the client's listing" : "not linked to a listing (the client has none saved)");
            return `${o.message} ${link.charAt(0).toUpperCase()}${link.slice(1)}. [offer id ${o.id}]`;
          });
        } catch {
          return unsureWrite("save the offer");
        }
      },
    }),

    updateOffer: tool({
      description:
        "Change a saved offer: how it came out (result accepted, lost, countered, withdrawn, with resultDate), why it lost (lostReason, winningPrice), that an accepted offer fell through (collapsedOn and collapseCondition together), or any detail. Find the offer's id with searchOffers. Only the fields you pass change. A result other than lost clears the lost reason and winning price; a result other than accepted clears a collapse. When a buyer's offer is accepted its potential deal moves to conditional or firm; a lost or withdrawn offer never marks the potential deal lost.",
      inputSchema: z.object({
        offerId: z.string().uuid(),
        result: z.enum(RESULTS).optional(),
        resultDate: DAY.optional(),
        lostReason: z.enum(LOST_REASONS).optional(),
        winningPrice: PRICE.optional(),
        collapsedOn: DAY.optional().describe("The day an accepted offer fell through."),
        collapseCondition: z.enum(CONDITIONS).optional().describe("The condition it fell through on."),
        offerPrice: PRICE.optional(),
        listPrice: PRICE.optional(),
        escalationCap: PRICE.optional(),
        offerDate: DAY.optional(),
        competingOffers: z.number().int().min(0).max(100).optional(),
        conditions: z.array(z.enum(CONDITIONS)).optional(),
        otherParty: z.string().max(200).optional(),
        propertyAddress: z.string().min(1).max(300).optional(),
        notes: z.string().max(2000).optional(),
      }),
      needsApproval: true,
      execute: async ({ offerId, ...fields }) => {
        try {
          const changes: Partial<OfferInput> = {};
          for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined) Object.assign(changes, { [key]: value });
          }
          if (Object.keys(changes).length === 0) return "Nothing to change. Say what changed on the offer.";
          // The writer quietly clears a lost reason, winning price or collapse
          // that doesn't fit the result. Say so here instead of reporting a save.
          const lostFields = changes.lostReason !== undefined || changes.winningPrice !== undefined;
          const collapseFields = changes.collapsedOn !== undefined || changes.collapseCondition !== undefined;
          if (lostFields || collapseFields) {
            let result = changes.result;
            if (result === undefined) {
              const { data: saved, error } = await supabase.from("offers").select("result").eq("id", offerId).eq("user_id", userId).maybeSingle();
              if (error) return unsureWrite("update the offer");
              result = (saved as { result?: Offer["result"] } | null)?.result;
            }
            if (result !== undefined) {
              if (lostFields && result !== "lost") return "A reason it lost and a winning price only go on a lost offer. Set the result to lost too.";
              if (collapseFields && result !== "accepted") return "Only an accepted offer can fall through. Set the result to accepted first.";
            }
          }
          const out = await updateOffer(supabase, userId, offerId, changes);
          return writeReply(out, "update the offer", (o) => o.message);
        } catch {
          return unsureWrite("update the offer");
        }
      },
    }),

    deleteOffer: tool({
      description:
        "Delete a saved offer that was recorded by mistake (find its id with searchOffers). Not for an offer that lost or was withdrawn: change its result with updateOffer so it still counts in the win rate. A buyer's potential deal that moved forward because of the offer stays where it is.",
      inputSchema: z.object({
        offerId: z.string().uuid(),
      }),
      needsApproval: true,
      execute: async ({ offerId }) => {
        try {
          const out = await deleteOffer(supabase, userId, offerId);
          return writeReply(out, "delete the offer", (o) => o.message);
        } catch {
          return unsureWrite("delete the offer");
        }
      },
    }),

    logListingShowing: tool({
      description:
        "Record that another agent showed Andrew's listing. Pass the seller's clientId (searchClients). The showing goes on the client's latest listing unless you pass listingAppointmentId. interest is how the buyer's agent said the buyer felt: none, some or strong. This is a showing of his own listing; a home he showed his buyer is a property showing (see the Showings page).",
      inputSchema: z.object({
        clientId: z.string().uuid(),
        showingDate: DAY.describe("YYYY-MM-DD."),
        listingAppointmentId: z.string().uuid().optional(),
        showingAgent: z.string().max(200).optional(),
        brokerage: z.string().max(200).optional(),
        interest: z.enum(INTERESTS).optional(),
        feedback: z.string().max(2000).optional(),
      }),
      needsApproval: true,
      execute: async (a) => {
        try {
          const listingAppointmentId = a.listingAppointmentId ?? (await latestListingId(a.clientId));
          const out = await writeListingShowing(supabase, userId, {
            clientId: a.clientId,
            listingAppointmentId,
            showingDate: a.showingDate,
            showingAgent: a.showingAgent ?? null,
            brokerage: a.brokerage ?? null,
            interest: a.interest ?? null,
            feedback: a.feedback ?? "",
          });
          return writeReply(out, "save the showing", (o) => `${o.message} [showing id ${o.id}]`);
        } catch {
          return unsureWrite("save the showing");
        }
      },
    }),

    logListingPriceChange: tool({
      description:
        "Record a change to the asking price of Andrew's listing. Pass the seller's clientId (searchClients). It goes on the client's latest listing unless you pass listingAppointmentId, and that listing's list price becomes newPrice. oldPrice is filled from the listing when you leave it out.",
      inputSchema: z.object({
        clientId: z.string().uuid(),
        changedOn: DAY.describe("YYYY-MM-DD."),
        newPrice: PRICE,
        oldPrice: PRICE.optional(),
        listingAppointmentId: z.string().uuid().optional(),
        notes: z.string().max(2000).optional(),
      }),
      needsApproval: true,
      execute: async (a) => {
        try {
          const listingAppointmentId = a.listingAppointmentId ?? (await latestListingId(a.clientId));
          const out = await writePriceChange(supabase, userId, {
            clientId: a.clientId,
            listingAppointmentId,
            changedOn: a.changedOn,
            newPrice: a.newPrice,
            oldPrice: a.oldPrice ?? null,
            notes: a.notes ?? "",
          });
          return writeReply(out, "save the price change", (o) =>
            `${o.message} The listing's list price is now ${money(a.newPrice)}.${listingAppointmentId ? "" : " It isn't linked to a listing, so no listing price changed."} [price change id ${o.id}]`,
          );
        } catch {
          return unsureWrite("save the price change");
        }
      },
    }),

    searchOffers: tool({
      description:
        "Find saved offers, newest first. Filter by clientId, result (pending, countered, accepted, lost, withdrawn), side (buyer or listing) and the year the offer was written. Returns each offer's address, price, result, why it lost and its id (for updateOffer and deleteOffer). Use getOfferStats for counts, win rate and reasons.",
      inputSchema: z.object({
        clientId: z.string().uuid().optional(),
        result: z.enum(RESULTS).optional(),
        side: z.enum(SIDES).optional(),
        year: z.number().int().min(2000).max(2100).optional().describe("The year the offer was written."),
      }),
      execute: async ({ clientId, result, side, year }) => {
        try {
          let q = supabase.from("offers").select("*").eq("user_id", userId).order("offer_date", { ascending: false });
          if (clientId) q = q.eq("client_id", clientId);
          if (result) q = q.eq("result", result);
          if (side) q = q.eq("side", side);
          if (year) q = q.gte("offer_date", `${year}-01-01`).lte("offer_date", `${year}-12-31`);
          const { data, error } = await q.limit(MAX_RESULTS + 1);
          if (error) return "Couldn't load your offers right now. Please try again.";
          const found = (data ?? []) as Offer[];
          if (found.length === 0) return "No offers match.";
          const shown = found.slice(0, MAX_RESULTS);
          const ids = [...new Set(shown.map((o) => o.client_id).filter((v): v is string => !!v))];
          const names = new Map<string, string>();
          if (ids.length) {
            const { data: people } = await supabase.from("clients").select("id, name").eq("user_id", userId).in("id", ids);
            for (const c of (people ?? []) as Array<{ id: string; name: string }>) names.set(c.id, c.name);
          }
          const lines = shown.map((o) => offerLine(o, o.client_id ? (names.get(o.client_id) ?? null) : null));
          if (found.length > MAX_RESULTS) lines.push(`Showing the newest ${MAX_RESULTS}. Narrow the search for the rest.`);
          return lines.join("\n");
        } catch {
          return "Couldn't load your offers right now. Please try again.";
        }
      },
    }),

    getClientLookback: tool({
      description:
        "How Andrew did as one client's agent, from Agent Runway's look-back figures. For a buyer: days from first contact to the first showing, the first offer, the accepted offer and the closing, homes shown, offers written, won and lost with the reasons, offer against list price, and deals that fell through by condition. For a seller (one entry per listing): days on market, showings, offers received, list price changes, sale against list price. Every figure is null when it can't be known. Win rate is accepted offers out of accepted plus lost. Report the figures as given; do not work out others.",
      inputSchema: z.object({
        clientId: z.string().uuid().describe("From searchClients."),
      }),
      execute: async ({ clientId }) => {
        try {
          const l = await loadClientLookback(supabase, userId, clientId, atlanticISODate());
          return JSON.stringify({
            buyer: l.buyer,
            sellers: l.sellers,
            offersSaved: l.offers.length,
            listingShowingsSaved: l.listingShowings.length,
            priceChangesSaved: l.priceChanges.length,
            note: "null means not known. winRatePct = accepted / (accepted + lost).",
          });
        } catch {
          return "Couldn't load the look-back right now. Please try again.";
        }
      },
    }),

    getOfferStats: tool({
      description:
        "Offer totals across all of Andrew's clients, by the year the offer was written: for his buyers' offers and for offers on his listings, how many were written, accepted, lost, withdrawn or still open, the win rate (accepted out of accepted plus lost), why offers lost, multiple-offer situations, accepted offers that fell through by condition, and the averages the look-back works out (days to convert a buyer, showings per buyer, days on market, sale against list price). Pass year for one year; leave it out for every year. Report the figures as given; do not work out others.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).optional(),
      }),
      execute: async ({ year }) => {
        try {
          const totals = await loadLookbackTotals(supabase, userId, atlanticISODate());
          const years = year === undefined ? totals.years : totals.years.filter((y) => y.year === year);
          if (years.length === 0) {
            return year === undefined ? "No offers or finished clients are recorded yet." : `Nothing is recorded for ${year}.`;
          }
          return JSON.stringify({ years, note: "null means not known. winRatePct = accepted / (accepted + lost)." });
        } catch {
          return "Couldn't load the offer totals right now. Please try again.";
        }
      },
    }),
  };
}
