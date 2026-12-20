"use client";

/**
 * The client profile's offer records (Deals tab): the Offers card, and for a
 * seller, Showings of the listing and Price changes. Reads with the browser
 * client (RLS scopes every row to the signed-in user) and saves through the
 * core writers in packages/core/lib/offer-writers.ts.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { FileSignature, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { createClient } from "@/lib/supabase/client";
import { CRM_SECTION_CARD, CRM_SECTION_HEADER, CRM_SECTION_ICON_CHIP } from "@/components/cockpit-ui";
import type {
  ListingAppointment,
  ListingPriceChange,
  ListingShowing,
  Offer,
  PipelineStage,
} from "@/lib/types/database";
import { OFFER_RESULT_LABELS, offerInputFromRow } from "@agent-runway/core/lib/offers";
import { deleteOffer, type OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { OfferDialog, type OfferDialogMode } from "./offer-dialog";
import { ConfirmDelete } from "./confirm-delete";
import { ListingRecordsCards } from "./listing-records";
import {
  blankOfferForm,
  conditionLabel,
  defaultBuyerDealId,
  defaultListingId,
  fmtDay,
  fmtMoney,
  listingAskingPrice,
  lostReasonLabel,
  offerFormFromInput,
  type BuyerDealOption,
  type OfferForm,
} from "./offer-display";

interface Props {
  clientId: string;
  userId: string;
  /** This client's listing appointments (listing_appointments.client_id). */
  listings: ListingAppointment[];
  /** A buyer offer moved the potential deal forward. */
  onPipelineStageChanged?: (pipelineDealId: string, stage: PipelineStage) => void;
  /** A price change set the listing's asking price. */
  onListingPriceChanged?: (listingId: string, price: number) => void;
}

const RESULT_STYLES: Record<Offer["result"], string> = {
  pending: "text-slate-700 bg-slate-100 border-slate-200 dark:text-slate-300 dark:bg-slate-800 dark:border-slate-700",
  countered: "text-amber-700 bg-amber-50 border-amber-200 dark:text-amber-300 dark:bg-amber-900/30 dark:border-amber-800",
  accepted: "text-emerald-700 bg-emerald-50 border-emerald-200 dark:text-emerald-300 dark:bg-emerald-900/30 dark:border-emerald-800",
  lost: "text-red-700 bg-red-50 border-red-200 dark:text-red-300 dark:bg-red-900/30 dark:border-red-800",
  withdrawn: "text-slate-600 bg-slate-50 border-slate-200 dark:text-slate-400 dark:bg-slate-900 dark:border-slate-700",
};

interface DialogState {
  mode: OfferDialogMode;
  offerId: string | null;
  initial: OfferForm;
}

export function ClientOffersSection({ clientId, userId, listings, onPipelineStageChanged, onListingPriceChanged }: Props) {
  const supabase = useMemo(() => createClient(), []);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [listingShowings, setListingShowings] = useState<ListingShowing[]>([]);
  const [priceChanges, setPriceChanges] = useState<ListingPriceChange[]>([]);
  const [buyerDeals, setBuyerDeals] = useState<BuyerDealOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [deleting, setDeleting] = useState<Offer | null>(null);

  const fetchAll = useCallback(async () => {
    const [o, s, p, d] = await Promise.all([
      supabase.from("offers").select("*").eq("user_id", userId).eq("client_id", clientId)
        .order("offer_date", { ascending: false }).order("created_at", { ascending: false }),
      supabase.from("listing_showings").select("*").eq("user_id", userId).eq("client_id", clientId)
        .order("showing_date", { ascending: false }),
      supabase.from("listing_price_changes").select("*").eq("user_id", userId).eq("client_id", clientId)
        .order("changed_on", { ascending: false }),
      supabase.from("pipeline_deals").select("id, address, stage, created_at").eq("user_id", userId)
        .eq("client_id", clientId).eq("side", "buyer").order("created_at", { ascending: false }).limit(50),
    ]);
    return { o, s, p, d };
  }, [supabase, userId, clientId]);

  const apply = useCallback(({ o, s, p, d }: Awaited<ReturnType<typeof fetchAll>>) => {
    const failed = [o, s, p, d].some((r) => r.error);
    setLoadError(failed ? "Couldn't load this client's offers. Try opening the client again." : null);
    setOffers(o.data ?? []);
    setListingShowings(s.data ?? []);
    setPriceChanges(p.data ?? []);
    setBuyerDeals(d.data ?? []);
  }, []);

  const load = useCallback(() => fetchAll().then(apply), [fetchAll, apply]);

  // The parent keys this section by client, so a new client starts empty.
  useEffect(() => {
    let live = true;
    void fetchAll().then((r) => { if (live) apply(r); });
    return () => { live = false; };
  }, [fetchAll, apply]);

  const listingOptions = listings;
  const hasListingSide =
    listings.length > 0 || offers.some((o) => o.side === "listing") || listingShowings.length > 0 || priceChanges.length > 0;

  function openNew() {
    const side = listings.length > 0 && !defaultBuyerDealId(buyerDeals) ? "listing" : "buyer";
    const form = blankOfferForm(side, localISODate());
    form.pipelineDealId = defaultBuyerDealId(buyerDeals) ?? "";
    form.listingAppointmentId = defaultListingId(listingOptions) ?? "";
    if (side === "listing") {
      const listing = listingOptions.find((l) => l.id === form.listingAppointmentId);
      form.propertyAddress = listing?.property_address ?? "";
      const asking = listingAskingPrice(listing);
      form.listPrice = asking === null ? "" : String(asking);
    } else {
      form.propertyAddress = buyerDeals.find((d) => d.id === form.pipelineDealId)?.address ?? "";
    }
    setDialog({ mode: "full", offerId: null, initial: form });
  }

  function openExisting(offer: Offer, mode: OfferDialogMode) {
    const initial = offerFormFromInput(offerInputFromRow({ ...offer }));
    if (mode === "collapse" && !initial.collapsedOn) initial.collapsedOn = localISODate();
    setDialog({ mode, offerId: offer.id, initial });
  }

  function saved(outcome: OfferWriteOutcome, pipelineDealId: string | null) {
    if (outcome.stageMovedTo && pipelineDealId) onPipelineStageChanged?.(pipelineDealId, outcome.stageMovedTo);
    void load();
  }

  async function confirmDelete() {
    const offer = deleting;
    setDeleting(null);
    if (!offer) return;
    const outcome = await deleteOffer(supabase, userId, offer.id);
    if (!outcome.ok) { toast.error(outcome.message); return; }
    toast.success("Offer deleted.");
    void load();
  }

  return (
    <>
      <div className={CRM_SECTION_CARD}>
        <div className="flex items-center justify-between">
          <h3 className={CRM_SECTION_HEADER}>
            <div className={CRM_SECTION_ICON_CHIP}>
              <FileSignature className="h-3 w-3" />
            </div>
            Offers
          </h3>
          <button
            type="button"
            onClick={openNew}
            className="flex items-center gap-0.5 text-[10px] text-orange-600 hover:text-orange-700 font-medium"
          >
            <Plus className="h-3 w-3" /> Log an offer
          </button>
        </div>

        {loadError && <p className="text-xs text-red-600 dark:text-red-400">{loadError}</p>}

        {offers.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No offers yet. Log each offer, won or lost, to see the win rate and why offers lose.
          </p>
        ) : (
          <div className="space-y-1.5">
            {offers.map((o) => (
              <div
                key={o.id}
                className="py-1.5 px-2 rounded-lg bg-white/50 dark:bg-slate-900/30 border border-slate-200/60 dark:border-slate-800/40 space-y-1"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-foreground truncate">{o.property_address}</p>
                    <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                      <span className="text-[9px] font-semibold border rounded-full px-2 py-0 text-blue-700 bg-blue-100 border-blue-200">
                        {o.side === "buyer" ? "Buyer" : "On my listing"}
                      </span>
                      <span className={cn("text-[9px] font-semibold border rounded-full px-2 py-0", RESULT_STYLES[o.result])}>
                        {OFFER_RESULT_LABELS[o.result]}
                      </span>
                      {o.collapsed_on && (
                        <span className="text-[9px] font-semibold border rounded-full px-2 py-0 text-red-700 bg-red-50 border-red-200">
                          Fell through
                        </span>
                      )}
                      <span className="text-[10px] text-muted-foreground">{fmtDay(o.offer_date)}</span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-bold tabular-nums text-foreground">{fmtMoney(o.offer_price)}</p>
                    <p className="text-[10px] text-muted-foreground tabular-nums">
                      List {o.list_price === null ? "not recorded" : fmtMoney(o.list_price)}
                    </p>
                  </div>
                </div>

                {o.result === "lost" && (
                  <p className="text-[10px] text-muted-foreground">
                    Lost: {lostReasonLabel(o.lost_reason ?? "not_recorded")}
                    {o.winning_price !== null && `. Sold for ${fmtMoney(o.winning_price)}`}
                  </p>
                )}
                {o.collapsed_on && (
                  <p className="text-[10px] text-muted-foreground">
                    Fell through {fmtDay(o.collapsed_on)} on {conditionLabel(o.collapse_condition).toLowerCase()}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="xs" onClick={() => openExisting(o, "full")}>
                    <Pencil /> Edit
                  </Button>
                  <Button variant="ghost" size="xs" onClick={() => openExisting(o, "result")}>
                    Set result
                  </Button>
                  {o.result === "accepted" && !o.collapsed_on && (
                    <Button variant="ghost" size="xs" onClick={() => openExisting(o, "collapse")}>
                      Fell through
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    className="text-red-600 hover:text-red-700"
                    onClick={() => setDeleting(o)}
                    aria-label={`Delete the offer on ${o.property_address}`}
                  >
                    <Trash2 /> Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {hasListingSide && (
        <ListingRecordsCards
          clientId={clientId}
          userId={userId}
          listings={listingOptions}
          showings={listingShowings}
          priceChanges={priceChanges}
          onChanged={() => { void load(); }}
          onListingPriceChanged={onListingPriceChanged}
        />
      )}

      {dialog && (
        <OfferDialog
          open
          onOpenChange={(open) => { if (!open) setDialog(null); }}
          mode={dialog.mode}
          clientId={clientId}
          userId={userId}
          offerId={dialog.offerId}
          initial={dialog.initial}
          buyerDeals={buyerDeals}
          listings={listingOptions}
          onSaved={(outcome, input) => saved(outcome, input.pipelineDealId ?? null)}
        />
      )}

      <ConfirmDelete
        what={deleting ? "offer" : null}
        detail={deleting ? `The offer on ${deleting.property_address} comes off this client and out of the look-back. This can't be undone.` : undefined}
        onCancel={() => setDeleting(null)}
        onConfirm={() => { void confirmDelete(); }}
      />
    </>
  );
}
