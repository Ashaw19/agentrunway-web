"use client";

/**
 * The offer dialog on the client profile: log an offer, edit one, set its
 * result, or record that an accepted offer fell through. Saves through the
 * core writers (packages/core/lib/offer-writers.ts), which check the offer
 * and move the buyer's potential deal forward.
 */

import { useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createClient } from "@/lib/supabase/client";
import {
  CONDITION_KIND_LABELS,
  DEAL_CONDITION_KINDS,
  NO_CIVIC_NUMBER_WARNING,
  OFFER_LOST_REASONS,
  OFFER_LOST_REASON_LABELS,
  OFFER_RESULTS,
  OFFER_RESULT_LABELS,
  OFFER_SIDES,
  OFFER_SIDE_LABELS,
  hasCivicNumber,
  type OfferInput,
} from "@agent-runway/core/lib/offers";
import { updateOffer, writeOffer, type OfferWriteOutcome } from "@agent-runway/core/lib/offer-writers";
import { newRecordId } from "@agent-runway/core/lib/record-writers";
import { localISODate } from "@agent-runway/core/lib/local-date";
import {
  buyerDealChoices,
  listingAskingPrice,
  offerInputFromForm,
  type BuyerDealOption,
  type ListingOption,
  type OfferForm,
} from "./offer-display";

export type OfferDialogMode = "full" | "result" | "collapse";

const NONE = "_none";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: OfferDialogMode;
  clientId: string;
  userId: string;
  /** Null for a new offer. */
  offerId: string | null;
  initial: OfferForm;
  buyerDeals: BuyerDealOption[];
  listings: ListingOption[];
  /** After a save, with the input that was saved. */
  onSaved: (outcome: OfferWriteOutcome, input: OfferInput) => void;
}

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className ?? "space-y-1"}>
      <Label className="text-xs">{label}</Label>
      {children}
    </div>
  );
}

export function OfferDialog({
  open,
  onOpenChange,
  mode,
  clientId,
  userId,
  offerId,
  initial,
  buyerDeals,
  listings,
  onSaved,
}: Props) {
  const supabase = useMemo(() => createClient(), []);
  const [form, setForm] = useState<OfferForm>(initial);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // One row id per open dialog: saving again after a lost reply saves once.
  const [rowId] = useState(() => newRecordId());
  const set = <K extends keyof OfferForm>(key: K, value: OfferForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  const dealChoices = buyerDealChoices(buyerDeals, initial.pipelineDealId || null);
  const showFull = mode === "full";
  const showResult = mode === "full" || mode === "result";
  const showCollapse = mode === "collapse" || (mode === "full" && form.result === "accepted");

  const pickListing = (id: string) => {
    const listing = listings.find((l) => l.id === id);
    setForm((f) => {
      const asking = listingAskingPrice(listing);
      return {
        ...f,
        listingAppointmentId: id,
        propertyAddress: f.propertyAddress.trim() ? f.propertyAddress : listing?.property_address ?? "",
        listPrice: f.listPrice.trim() || asking === null ? f.listPrice : String(asking),
      };
    });
  };

  const pickDeal = (id: string) => {
    const deal = buyerDeals.find((d) => d.id === id);
    setForm((f) => ({
      ...f,
      pipelineDealId: id,
      propertyAddress: f.propertyAddress.trim() ? f.propertyAddress : deal?.address ?? "",
    }));
  };

  const pickSide = (v: string) => {
    const side = OFFER_SIDES.find((s) => s === v);
    if (!side) return;
    const listing = listings.find((l) => l.id === form.listingAppointmentId);
    const deal = buyerDeals.find((d) => d.id === form.pipelineDealId);
    const asking = listingAskingPrice(listing);
    setForm((f) => ({
      ...f,
      side,
      // A new offer with nothing typed yet takes the address (and asking price) of what it links to.
      propertyAddress: f.propertyAddress.trim()
        ? f.propertyAddress
        : (side === "listing" ? listing?.property_address : deal?.address) ?? "",
      listPrice: side === "listing" && !f.listPrice.trim() && asking !== null ? String(asking) : f.listPrice,
    }));
  };

  const pickResult = (v: string) => {
    const result = OFFER_RESULTS.find((r) => r === v);
    if (!result) return;
    setForm((f) => ({
      ...f,
      result,
      // A decided result usually came in today.
      resultDate: f.resultDate || (result === "pending" ? "" : localISODate()),
    }));
  };

  const toggleCondition = (kind: OfferForm["conditions"][number]) => {
    setForm((f) => ({
      ...f,
      conditions: f.conditions.includes(kind) ? f.conditions.filter((c) => c !== kind) : [...f.conditions, kind],
    }));
  };

  async function save() {
    setSaving(true);
    setProblem(null);
    const input = offerInputFromForm(form, clientId);
    let outcome: OfferWriteOutcome;
    if (mode === "full") {
      outcome = offerId
        ? await updateOffer(supabase, userId, offerId, input)
        : await writeOffer(supabase, userId, input, { id: rowId });
    } else if (mode === "result" && offerId) {
      outcome = await updateOffer(supabase, userId, offerId, {
        result: input.result,
        resultDate: input.resultDate,
        lostReason: input.lostReason,
        winningPrice: input.winningPrice,
      });
    } else if (mode === "collapse" && offerId) {
      outcome = await updateOffer(supabase, userId, offerId, {
        collapsedOn: form.collapsedOn || null,
        collapseCondition: form.collapseCondition || null,
      });
    } else {
      outcome = { ok: false, message: "Pick the offer first." };
    }
    setSaving(false);
    if (!outcome.ok) {
      setProblem(outcome.message);
      toast.error(outcome.message);
      return;
    }
    toast.success(outcome.message);
    for (const w of outcome.warnings ?? []) toast.warning(w);
    onSaved(outcome, input);
    onOpenChange(false);
  }

  const title =
    mode === "collapse" ? "It fell through"
    : mode === "result" ? "Set the result"
    : offerId ? "Edit offer" : "Log an offer";
  const description =
    mode === "collapse" ? "The accepted offer fell through. Record the day and the condition it fell through on."
    : mode === "result" ? form.propertyAddress
    : "Every offer counts toward the win rate and the look-back, won or lost.";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {showFull && (
            <>
              <Field label="Whose offer">
                <Select
                  value={form.side}
                  onValueChange={pickSide}
                >
                  <SelectTrigger className="h-8 w-full text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {OFFER_SIDES.map((s) => (
                      <SelectItem key={s} value={s}>{OFFER_SIDE_LABELS[s]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              {form.side === "buyer" ? (
                <Field label="Potential deal">
                  {dealChoices.length > 0 ? (
                    <Select value={form.pipelineDealId || NONE} onValueChange={(v) => (v === NONE ? set("pipelineDealId", "") : pickDeal(v))}>
                      <SelectTrigger className="h-8 w-full text-sm"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>Not linked</SelectItem>
                        {dealChoices.map((d) => (
                          <SelectItem key={d.id} value={d.id}>
                            {d.address ? `${d.address} (${d.stage} stage)` : `Potential deal at the ${d.stage} stage`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      This buyer has no open potential deal. The offer is saved on the client.
                    </p>
                  )}
                </Field>
              ) : (
                <Field label="Listing">
                  {listings.length > 0 ? (
                    <Select value={form.listingAppointmentId || NONE} onValueChange={(v) => (v === NONE ? set("listingAppointmentId", "") : pickListing(v))}>
                      <SelectTrigger className="h-8 w-full text-sm"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>Not linked</SelectItem>
                        {listings.map((l) => (
                          <SelectItem key={l.id} value={l.id}>{l.property_address || "No address"}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      This seller has no listing on file. The offer is saved on the client.
                    </p>
                  )}
                </Field>
              )}

              <Field label="Property address *">
                <Input
                  className="h-8 text-sm"
                  placeholder="e.g. 12 King St"
                  value={form.propertyAddress}
                  onChange={(e) => set("propertyAddress", e.target.value)}
                />
                {form.propertyAddress.trim() && !hasCivicNumber(form.propertyAddress) && (
                  <p className="text-xs text-amber-600 dark:text-amber-500">{NO_CIVIC_NUMBER_WARNING}</p>
                )}
              </Field>

              <div className="grid grid-cols-2 gap-2">
                <Field label="Offer price *">
                  <Input className="h-8 text-sm" inputMode="decimal" value={form.offerPrice} onChange={(e) => set("offerPrice", e.target.value)} />
                </Field>
                <Field label="List price">
                  <Input className="h-8 text-sm" inputMode="decimal" value={form.listPrice} onChange={(e) => set("listPrice", e.target.value)} />
                </Field>
                <Field label="Escalation cap">
                  <Input className="h-8 text-sm" inputMode="decimal" value={form.escalationCap} onChange={(e) => set("escalationCap", e.target.value)} />
                </Field>
                <Field label="Offer date *">
                  <Input className="h-8 text-sm" type="date" value={form.offerDate} onChange={(e) => set("offerDate", e.target.value)} />
                </Field>
                <Field label="Other offers on it">
                  <Input
                    className="h-8 text-sm"
                    inputMode="numeric"
                    placeholder="Blank if not known"
                    value={form.competingOffers}
                    onChange={(e) => set("competingOffers", e.target.value)}
                  />
                </Field>
                <Field label={form.side === "buyer" ? "Listing agent or brokerage" : "Buyer's agent or brokerage"}>
                  <Input className="h-8 text-sm" value={form.otherParty} onChange={(e) => set("otherParty", e.target.value)} />
                </Field>
              </div>

              <Field label="Conditions">
                <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                  {DEAL_CONDITION_KINDS.map((kind) => (
                    <label key={kind} className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5"
                        checked={form.conditions.includes(kind)}
                        onChange={() => toggleCondition(kind)}
                      />
                      {CONDITION_KIND_LABELS[kind]}
                    </label>
                  ))}
                </div>
              </Field>
            </>
          )}

          {showResult && (
            <div className="grid grid-cols-2 gap-2">
              <Field label="Result">
                <Select value={form.result} onValueChange={pickResult}>
                  <SelectTrigger className="h-8 w-full text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {OFFER_RESULTS.map((r) => (
                      <SelectItem key={r} value={r}>{OFFER_RESULT_LABELS[r]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Result date">
                <Input className="h-8 text-sm" type="date" value={form.resultDate} onChange={(e) => set("resultDate", e.target.value)} />
              </Field>
              {form.result === "lost" && (
                <>
                  <Field label="Why it lost">
                    <Select
                      value={form.lostReason || NONE}
                      onValueChange={(v) => set("lostReason", OFFER_LOST_REASONS.find((r) => r === v) ?? "")}
                    >
                      <SelectTrigger className="h-8 w-full text-sm"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>Not recorded</SelectItem>
                        {OFFER_LOST_REASONS.map((r) => (
                          <SelectItem key={r} value={r}>{OFFER_LOST_REASON_LABELS[r]}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Winning price">
                    <Input
                      className="h-8 text-sm"
                      inputMode="decimal"
                      placeholder="If known"
                      value={form.winningPrice}
                      onChange={(e) => set("winningPrice", e.target.value)}
                    />
                  </Field>
                </>
              )}
            </div>
          )}

          {showCollapse && (
            <div className="space-y-2 rounded-lg border border-border/60 p-3">
              {mode === "full" && (
                <p className="text-xs text-muted-foreground">
                  Only if this accepted offer fell through. Leave both blank otherwise.
                </p>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Field label="Day it fell through">
                  <Input className="h-8 text-sm" type="date" value={form.collapsedOn} onChange={(e) => set("collapsedOn", e.target.value)} />
                </Field>
                <Field label="Condition it fell through on">
                  <Select
                    value={form.collapseCondition || NONE}
                    onValueChange={(v) => set("collapseCondition", DEAL_CONDITION_KINDS.find((k) => k === v) ?? "")}
                  >
                    <SelectTrigger className="h-8 w-full text-sm"><SelectValue placeholder="Pick one" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>Pick one</SelectItem>
                      {DEAL_CONDITION_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>{CONDITION_KIND_LABELS[k]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            </div>
          )}

          {showFull && (
            <Field label="Notes">
              <Textarea className="min-h-[60px] text-sm" value={form.notes} onChange={(e) => set("notes", e.target.value)} />
            </Field>
          )}

          {problem && <p className="text-xs text-red-600 dark:text-red-400">{problem}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button size="sm" onClick={() => { void save(); }} disabled={saving}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
