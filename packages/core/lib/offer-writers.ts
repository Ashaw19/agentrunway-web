/**
 * Saves offers, listing showings and listing price changes (migration 00220)
 * for every surface: the web client profile, the phone, the Flight Crew tools
 * and the connector bridge. Each writer checks with lib/offers.ts, uses the
 * signed-in user's own client (RLS applies), never throws, and returns a
 * WriteOutcome in plain words. Inserts carry their row id (pass the same id on
 * a retry or a phone replay so the row is saved once).
 *
 * Saving a buyer's offer moves the buyer's potential deal forward
 * (stageAfterOffer): an offer moves it to "offer", an accepted offer to
 * "conditional" or "firm". Nothing here marks a potential deal lost.
 *
 * Deno: may be copied into the MCP edge function. Relative imports only.
 */

import type { DbClient } from "./db-client";
import type { PipelineStage } from "../types/database";
import {
  checkListingShowing,
  checkOffer,
  checkPriceChange,
  listingShowingRow,
  NO_CIVIC_NUMBER_WARNING,
  hasCivicNumber,
  offerInputFromRow,
  offerRow,
  offerWarnings,
  priceChangeRow,
  stageAfterOffer,
  type ListingShowingInput,
  type OfferInput,
  type PriceChangeInput,
} from "./offers";
import { insertOnce, newRecordId, refused, thrown, type InsertOptions, type WriteOutcome } from "./record-writers";

export interface OfferWriteOutcome extends WriteOutcome {
  /** Things worth fixing that didn't stop the save (an address with no civic number). */
  warnings?: string[];
  /** The buyer's potential deal moved to this stage. */
  stageMovedTo?: PipelineStage;
}

const fail = (message: string): OfferWriteOutcome => ({ ok: false, message });

async function ownsRow(db: DbClient, table: string, id: string, userId: string): Promise<{ ok: boolean; error?: { code?: string; message?: string } }> {
  const { data, error } = await db.from(table).select("id").eq("id", id).eq("user_id", userId).maybeSingle();
  if (error) return { ok: false, error };
  return { ok: !!data };
}

/** The client, potential deal and listing an input points to all belong to this user. */
async function checkLinks(
  db: DbClient,
  userId: string,
  links: { clientId?: string | null; pipelineDealId?: string | null; listingAppointmentId?: string | null },
): Promise<OfferWriteOutcome | null> {
  const checks: Array<[string, string | null | undefined, string]> = [
    ["clients", links.clientId, "That client wasn't found in your clients."],
    ["pipeline_deals", links.pipelineDealId, "That potential deal wasn't found in your pipeline."],
    ["listing_appointments", links.listingAppointmentId, "That listing wasn't found."],
  ];
  for (const [table, id, missing] of checks) {
    if (!id) continue;
    const owned = await ownsRow(db, table, id, userId);
    if (owned.error) return refused("check the record it belongs to", owned.error);
    if (!owned.ok) return fail(missing);
  }
  return null;
}

/** Move a buyer's potential deal forward after an offer. Never fails the offer save. */
async function moveBuyerStage(db: DbClient, userId: string, input: OfferInput): Promise<PipelineStage | undefined> {
  if (input.side !== "buyer" || !input.pipelineDealId) return undefined;
  try {
    const { data } = await db.from("pipeline_deals").select("id, stage").eq("id", input.pipelineDealId).eq("user_id", userId).maybeSingle();
    if (!data) return undefined;
    const next = stageAfterOffer(data.stage as PipelineStage, {
      result: input.result ?? "pending",
      conditions: input.conditions ?? [],
      collapsedOn: input.collapsedOn,
    });
    if (!next) return undefined;
    const { error } = await db
      .from("pipeline_deals")
      .update({ stage: next, updated_at: new Date().toISOString() })
      .eq("id", input.pipelineDealId)
      .eq("user_id", userId);
    return error ? undefined : next;
  } catch {
    return undefined;
  }
}

function savedMessage(what: string, stage: PipelineStage | undefined): string {
  return stage ? `${what} The potential deal moved to ${stage}.` : what;
}

/** Save a new offer. */
export async function writeOffer(
  db: DbClient,
  userId: string,
  input: OfferInput,
  options: InsertOptions = {},
): Promise<OfferWriteOutcome> {
  const problems = checkOffer(input);
  if (problems.length) return fail(problems.join(" "));
  const id = options.id ?? newRecordId();
  try {
    const linkProblem = await checkLinks(db, userId, input);
    if (linkProblem) return linkProblem;
    const { error, alreadySaved } = await insertOnce(db, "offers", offerRow(input, userId, id), userId);
    if (error) return refused("save the offer", error);
    const stageMovedTo = await moveBuyerStage(db, userId, input);
    return {
      ok: true,
      message: savedMessage(`Offer on ${input.propertyAddress.trim()} saved.`, stageMovedTo),
      id,
      alreadySaved,
      warnings: offerWarnings(input),
      stageMovedTo,
    };
  } catch (err) {
    return thrown("save the offer", err);
  }
}

/**
 * Change a saved offer: its result, a collapse, or any field. `changes` is
 * merged over what's saved, then checked as a whole. Setting the result to
 * something other than lost clears the lost reason and winning price;
 * other than accepted clears a collapse.
 */
export async function updateOffer(
  db: DbClient,
  userId: string,
  offerId: string,
  changes: Partial<OfferInput>,
): Promise<OfferWriteOutcome> {
  if (!offerId) return fail("Pick the offer first.");
  try {
    const { data: saved, error: readError } = await db.from("offers").select("*").eq("id", offerId).eq("user_id", userId).maybeSingle();
    if (readError) return refused("find the offer", readError);
    if (!saved) return fail("That offer wasn't found.");
    const merged: OfferInput = { ...offerInputFromRow(saved), ...changes };
    // Saved values that no longer fit the new result are cleared. Values sent
    // in this change are kept, so checkOffer refuses a mismatch out loud.
    if (merged.result !== "lost") {
      if (changes.lostReason === undefined) merged.lostReason = null;
      if (changes.winningPrice === undefined) merged.winningPrice = null;
    }
    if (merged.result !== "accepted") {
      if (changes.collapsedOn === undefined) merged.collapsedOn = null;
      if (changes.collapseCondition === undefined) merged.collapseCondition = null;
    }
    const problems = checkOffer(merged);
    if (problems.length) return fail(problems.join(" "));
    const linkProblem = await checkLinks(db, userId, {
      clientId: changes.clientId,
      pipelineDealId: changes.pipelineDealId,
      listingAppointmentId: changes.listingAppointmentId,
    });
    if (linkProblem) return linkProblem;
    const { id: _id, user_id: _u, ...row } = offerRow(merged, userId, offerId);
    const { data, error } = await db.from("offers").update(row).eq("id", offerId).eq("user_id", userId).select("id");
    if (error) return refused("update the offer", error);
    if (Array.isArray(data) && data.length === 0) return fail("That offer wasn't found.");
    const stageMovedTo = await moveBuyerStage(db, userId, merged);
    return {
      ok: true,
      message: savedMessage(`Offer on ${merged.propertyAddress} updated.`, stageMovedTo),
      id: offerId,
      warnings: offerWarnings(merged),
      stageMovedTo,
    };
  } catch (err) {
    return thrown("update the offer", err);
  }
}

async function deleteOwned(db: DbClient, userId: string, table: string, id: string, what: string): Promise<WriteOutcome> {
  if (!id) return { ok: false, message: `Pick the ${what} first.` };
  try {
    const { data, error } = await db.from(table).delete().eq("id", id).eq("user_id", userId).select("id");
    if (error) return refused(`delete the ${what}`, error);
    if (Array.isArray(data) && data.length === 0) return { ok: false, message: `That ${what} wasn't found.` };
    return { ok: true, message: `The ${what} was deleted.`, id };
  } catch (err) {
    return thrown(`delete the ${what}`, err);
  }
}

export const deleteOffer = (db: DbClient, userId: string, id: string) => deleteOwned(db, userId, "offers", id, "offer");
export const deleteListingShowing = (db: DbClient, userId: string, id: string) => deleteOwned(db, userId, "listing_showings", id, "showing");
export const deletePriceChange = (db: DbClient, userId: string, id: string) => deleteOwned(db, userId, "listing_price_changes", id, "price change");

/** Save a showing of the seller's listing. Warns when the listing's address has no civic number. */
export async function writeListingShowing(
  db: DbClient,
  userId: string,
  input: ListingShowingInput,
  options: InsertOptions = {},
): Promise<OfferWriteOutcome> {
  const problems = checkListingShowing(input);
  if (problems.length) return fail(problems.join(" "));
  const id = options.id ?? newRecordId();
  try {
    const linkProblem = await checkLinks(db, userId, { clientId: input.clientId, listingAppointmentId: input.listingAppointmentId });
    if (linkProblem) return linkProblem;
    const { error, alreadySaved } = await insertOnce(db, "listing_showings", listingShowingRow(input, userId, id), userId);
    if (error) return refused("save the showing", error);
    return { ok: true, message: `Showing on ${input.showingDate} saved.`, id, alreadySaved };
  } catch (err) {
    return thrown("save the showing", err);
  }
}

/**
 * Save a change to the listing's asking price. With a listing:
 * - when no old price is given, it is the price in force just before this
 *   change (the latest earlier change, else the listing's asking price,
 *   else its estimate);
 * - the listing's actual_list_price becomes the new price, unless a change
 *   dated later is already saved (a backdated change never rolls the
 *   current price back).
 */
export async function writePriceChange(
  db: DbClient,
  userId: string,
  input: PriceChangeInput,
  options: InsertOptions = {},
): Promise<OfferWriteOutcome> {
  const problems = checkPriceChange(input);
  if (problems.length) return fail(problems.join(" "));
  const id = options.id ?? newRecordId();
  try {
    const linkProblem = await checkLinks(db, userId, { clientId: input.clientId, listingAppointmentId: input.listingAppointmentId });
    if (linkProblem) return linkProblem;
    let oldPrice = input.oldPrice ?? null;
    let warnings: string[] = [];
    let laterChangeSaved = false;
    if (input.listingAppointmentId) {
      const [{ data: listing }, { data: changes }] = await Promise.all([
        db.from("listing_appointments")
          .select("id, actual_list_price, estimated_list_price, property_address")
          .eq("id", input.listingAppointmentId)
          .eq("user_id", userId)
          .maybeSingle(),
        db.from("listing_price_changes")
          .select("id, changed_on, old_price, new_price")
          .eq("listing_appointment_id", input.listingAppointmentId)
          .eq("user_id", userId),
      ]);
      const others = ((changes ?? []) as Array<{ id: string; changed_on: string; old_price: unknown; new_price: unknown }>)
        .filter((c) => c.id !== id)
        .sort((x, y) => x.changed_on.localeCompare(y.changed_on));
      const earlier = others.filter((c) => c.changed_on <= input.changedOn);
      const later = others.filter((c) => c.changed_on > input.changedOn);
      laterChangeSaved = later.length > 0;
      if (oldPrice === null) {
        const priceOf = (v: unknown) => (v === null || v === undefined ? null : Number(v));
        oldPrice = earlier.length
          ? priceOf(earlier[earlier.length - 1].new_price)
          : later.length
            ? priceOf(later[0].old_price)
            : priceOf(listing?.actual_list_price) ?? priceOf(listing?.estimated_list_price);
      }
      if (listing && !hasCivicNumber(listing.property_address as string | null)) warnings = [NO_CIVIC_NUMBER_WARNING];
    }
    const { error, alreadySaved } = await insertOnce(db, "listing_price_changes", priceChangeRow({ ...input, oldPrice }, userId, id), userId);
    if (error) return refused("save the price change", error);
    if (input.listingAppointmentId && !alreadySaved && !laterChangeSaved) {
      const { error: listError } = await db
        .from("listing_appointments")
        .update({ actual_list_price: input.newPrice, updated_at: new Date().toISOString() })
        .eq("id", input.listingAppointmentId)
        .eq("user_id", userId);
      if (listError) {
        return { ok: true, id, message: "Price change saved, but the listing's price couldn't be updated. Change it on the listing.", warnings };
      }
    }
    const message = laterChangeSaved
      ? "Price change saved. A later change is already on file, so the listing's current price stays as it is."
      : "Price change saved.";
    return { ok: true, message, id, alreadySaved, warnings };
  } catch (err) {
    return thrown("save the price change", err);
  }
}
