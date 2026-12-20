"use client";

/**
 * A seller's listing records on the client profile: Showings of the listing
 * (by other agents) and Price changes. Saved through the core writers; a
 * price change also sets the listing's asking price (writePriceChange).
 */

import { useMemo, useState } from "react";
import { newRecordId } from "@agent-runway/core/lib/record-writers";
import { Eye, Loader2, Plus, Tag, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { createClient } from "@/lib/supabase/client";
import { CRM_SECTION_CARD, CRM_SECTION_HEADER, CRM_SECTION_ICON_CHIP } from "@/components/cockpit-ui";
import type { ListingAppointment, ListingInterest, ListingPriceChange, ListingShowing } from "@/lib/types/database";
import {
  LISTING_INTERESTS,
  LISTING_INTEREST_LABELS,
  NO_CIVIC_NUMBER_WARNING,
  hasCivicNumber,
} from "@agent-runway/core/lib/offers";
import {
  deleteListingShowing,
  deletePriceChange,
  writeListingShowing,
  writePriceChange,
} from "@agent-runway/core/lib/offer-writers";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { parseMoneyLoose } from "@/lib/import/normalizers/normalize-money";
import { ConfirmDelete } from "./confirm-delete";
import { defaultListingId, fmtDay, fmtMoney, listingAskingPrice } from "./offer-display";

const NONE = "_none";

interface Props {
  clientId: string;
  userId: string;
  listings: ListingAppointment[];
  showings: ListingShowing[];
  priceChanges: ListingPriceChange[];
  onChanged: () => void;
  onListingPriceChanged?: (listingId: string, price: number) => void;
}

const ROW = "py-1.5 px-2 rounded-lg bg-white/50 dark:bg-slate-900/30 border border-slate-200/60 dark:border-slate-800/40";
const FORM = "space-y-2 bg-white/60 dark:bg-orange-900/20 rounded-lg p-3 border border-orange-100 dark:border-orange-800/30";
const ADD_BUTTON = "flex items-center gap-0.5 text-[10px] text-orange-600 hover:text-orange-700 font-medium";

function Small({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <span className="text-[10px] text-muted-foreground block mb-1">{label}</span>
      {children}
    </div>
  );
}

function ListingPicker({ listings, value, onChange }: { listings: ListingAppointment[]; value: string; onChange: (id: string) => void }) {
  if (listings.length < 2) return null;
  return (
    <Small label="Listing">
      <Select value={value || NONE} onValueChange={(v) => onChange(v === NONE ? "" : v)}>
        <SelectTrigger className="h-7 w-full text-xs"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>Not linked</SelectItem>
          {listings.map((l) => (
            <SelectItem key={l.id} value={l.id}>{l.property_address || "No address"}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Small>
  );
}

function money(v: string): number | null {
  if (!v.trim()) return null;
  return parseMoneyLoose(v);
}

export function ListingRecordsCards({ clientId, userId, listings, showings, priceChanges, onChanged, onListingPriceChanged }: Props) {
  const supabase = useMemo(() => createClient(), []);
  const latestListing = defaultListingId(listings) ?? "";
  const addressOf = (id: string | null) => listings.find((l) => l.id === id)?.property_address ?? null;

  // ── Showings of the listing ──────────────────────────────────────────────
  const [showForm, setShowForm] = useState(false);
  const [showing, setShowing] = useState({ rowId: "", listingId: "", date: "", agent: "", brokerage: "", interest: "" as ListingInterest | "", feedback: "" });
  const [savingShowing, setSavingShowing] = useState(false);
  const [deletingShowing, setDeletingShowing] = useState<ListingShowing | null>(null);

  function openShowingForm() {
    setShowing({ rowId: newRecordId(), listingId: latestListing, date: localISODate(), agent: "", brokerage: "", interest: "", feedback: "" });
    setShowForm((v) => !v);
  }

  async function saveShowing() {
    setSavingShowing(true);
    const outcome = await writeListingShowing(supabase, userId, {
      clientId,
      listingAppointmentId: showing.listingId || null,
      showingDate: showing.date,
      showingAgent: showing.agent,
      brokerage: showing.brokerage,
      interest: showing.interest || null,
      feedback: showing.feedback,
    }, { id: showing.rowId || undefined });
    setSavingShowing(false);
    if (!outcome.ok) { toast.error(outcome.message); return; }
    toast.success(outcome.message);
    for (const w of outcome.warnings ?? []) toast.warning(w);
    setShowForm(false);
    onChanged();
  }

  async function removeShowing() {
    const s = deletingShowing;
    setDeletingShowing(null);
    if (!s) return;
    const outcome = await deleteListingShowing(supabase, userId, s.id);
    if (!outcome.ok) { toast.error(outcome.message); return; }
    toast.success("Showing deleted.");
    onChanged();
  }

  const showingAddress = addressOf(showing.listingId || null);

  // ── Price changes ────────────────────────────────────────────────────────
  const [priceForm, setPriceForm] = useState(false);
  const [price, setPrice] = useState({ rowId: "", listingId: "", date: "", newPrice: "", oldPrice: "", notes: "" });
  const [savingPrice, setSavingPrice] = useState(false);
  const [deletingPrice, setDeletingPrice] = useState<ListingPriceChange | null>(null);

  const askingFor = (id: string) => {
    const asking = listingAskingPrice(listings.find((l) => l.id === id));
    return asking === null ? "" : String(asking);
  };

  function openPriceForm() {
    setPrice({ rowId: newRecordId(), listingId: latestListing, date: localISODate(), newPrice: "", oldPrice: askingFor(latestListing), notes: "" });
    setPriceForm((v) => !v);
  }

  async function savePrice() {
    const newPrice = money(price.newPrice);
    setSavingPrice(true);
    const outcome = await writePriceChange(supabase, userId, {
      clientId,
      listingAppointmentId: price.listingId || null,
      changedOn: price.date,
      oldPrice: money(price.oldPrice),
      newPrice: newPrice ?? 0,
      notes: price.notes,
    }, { id: price.rowId || undefined });
    setSavingPrice(false);
    if (!outcome.ok) { toast.error(outcome.message); return; }
    toast.success(outcome.message);
    for (const w of outcome.warnings ?? []) toast.warning(w);
    if (price.listingId && newPrice !== null && !outcome.alreadySaved) onListingPriceChanged?.(price.listingId, newPrice);
    setPriceForm(false);
    onChanged();
  }

  async function removePrice() {
    const p = deletingPrice;
    setDeletingPrice(null);
    if (!p) return;
    const outcome = await deletePriceChange(supabase, userId, p.id);
    if (!outcome.ok) { toast.error(outcome.message); return; }
    toast.success("Price change deleted. The listing's price stays as it is; change it on the listing if needed.");
    onChanged();
  }

  return (
    <>
      {/* Showings of the listing */}
      <div className={CRM_SECTION_CARD}>
        <div className="flex items-center justify-between">
          <h3 className={CRM_SECTION_HEADER}>
            <div className={CRM_SECTION_ICON_CHIP}><Eye className="h-3 w-3" /></div>
            Showings of the listing
          </h3>
          <button type="button" onClick={openShowingForm} className={ADD_BUTTON}>
            <Plus className="h-3 w-3" /> Add
          </button>
        </div>

        {showForm && (
          <div className={FORM}>
            <ListingPicker listings={listings} value={showing.listingId} onChange={(id) => setShowing((s) => ({ ...s, listingId: id }))} />
            {showingAddress !== null && !hasCivicNumber(showingAddress) && (
              <p className="text-[10px] text-amber-600 dark:text-amber-500">{NO_CIVIC_NUMBER_WARNING}</p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Small label="Date *">
                <Input type="date" className="h-7 text-xs" value={showing.date} onChange={(e) => setShowing((s) => ({ ...s, date: e.target.value }))} />
              </Small>
              <Small label="Interest">
                <Select
                  value={showing.interest || NONE}
                  onValueChange={(v) => setShowing((s) => ({ ...s, interest: LISTING_INTERESTS.find((i) => i === v) ?? "" }))}
                >
                  <SelectTrigger className="h-7 w-full text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>Not recorded</SelectItem>
                    {LISTING_INTERESTS.map((i) => (
                      <SelectItem key={i} value={i}>{LISTING_INTEREST_LABELS[i]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Small>
              <Small label="Showing agent">
                <Input className="h-7 text-xs" value={showing.agent} onChange={(e) => setShowing((s) => ({ ...s, agent: e.target.value }))} />
              </Small>
              <Small label="Brokerage">
                <Input className="h-7 text-xs" value={showing.brokerage} onChange={(e) => setShowing((s) => ({ ...s, brokerage: e.target.value }))} />
              </Small>
            </div>
            <Small label="Feedback">
              <Textarea className="min-h-[50px] text-xs" value={showing.feedback} onChange={(e) => setShowing((s) => ({ ...s, feedback: e.target.value }))} />
            </Small>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="xs" onClick={() => setShowForm(false)} disabled={savingShowing}>Cancel</Button>
              <Button size="xs" onClick={() => { void saveShowing(); }} disabled={savingShowing || !showing.date}>
                {savingShowing && <Loader2 className="animate-spin" />} Save
              </Button>
            </div>
          </div>
        )}

        {showings.length === 0 ? (
          <p className="text-xs text-muted-foreground">No showings logged yet.</p>
        ) : (
          <div className="space-y-1.5">
            {showings.map((s) => (
              <div key={s.id} className={ROW}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-foreground">
                      {fmtDay(s.showing_date)}
                      {(s.showing_agent || s.brokerage) && (
                        <span className="font-normal text-muted-foreground">
                          {" "}by {[s.showing_agent, s.brokerage].filter(Boolean).join(", ")}
                        </span>
                      )}
                    </p>
                    {listings.length > 1 && addressOf(s.listing_appointment_id) && (
                      <p className="text-[10px] text-muted-foreground truncate">{addressOf(s.listing_appointment_id)}</p>
                    )}
                    {s.feedback && <p className="text-[11px] text-foreground/80 mt-0.5 whitespace-pre-wrap">{s.feedback}</p>}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {s.interest && (
                      <span className="text-[9px] font-semibold border rounded-full px-2 py-0 text-slate-700 bg-slate-100 border-slate-200">
                        {LISTING_INTEREST_LABELS[s.interest]}
                      </span>
                    )}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="text-red-600 hover:text-red-700"
                      onClick={() => setDeletingShowing(s)}
                      aria-label={`Delete the showing on ${fmtDay(s.showing_date)}`}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Price changes */}
      <div className={CRM_SECTION_CARD}>
        <div className="flex items-center justify-between">
          <h3 className={CRM_SECTION_HEADER}>
            <div className={CRM_SECTION_ICON_CHIP}><Tag className="h-3 w-3" /></div>
            Price changes
          </h3>
          <button type="button" onClick={openPriceForm} className={ADD_BUTTON}>
            <Plus className="h-3 w-3" /> Add
          </button>
        </div>

        {priceForm && (
          <div className={FORM}>
            <ListingPicker
              listings={listings}
              value={price.listingId}
              onChange={(id) => setPrice((p) => ({ ...p, listingId: id, oldPrice: askingFor(id) }))}
            />
            <div className="grid grid-cols-2 gap-2">
              <Small label="Date *">
                <Input type="date" className="h-7 text-xs" value={price.date} onChange={(e) => setPrice((p) => ({ ...p, date: e.target.value }))} />
              </Small>
              <Small label="New price *">
                <Input inputMode="decimal" className="h-7 text-xs" value={price.newPrice} onChange={(e) => setPrice((p) => ({ ...p, newPrice: e.target.value }))} />
              </Small>
              <Small label="Old price">
                <Input inputMode="decimal" className="h-7 text-xs" value={price.oldPrice} onChange={(e) => setPrice((p) => ({ ...p, oldPrice: e.target.value }))} />
              </Small>
            </div>
            <Small label="Notes">
              <Textarea className="min-h-[50px] text-xs" value={price.notes} onChange={(e) => setPrice((p) => ({ ...p, notes: e.target.value }))} />
            </Small>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="xs" onClick={() => setPriceForm(false)} disabled={savingPrice}>Cancel</Button>
              <Button size="xs" onClick={() => { void savePrice(); }} disabled={savingPrice || !price.newPrice.trim()}>
                {savingPrice && <Loader2 className="animate-spin" />} Save
              </Button>
            </div>
          </div>
        )}

        {priceChanges.length === 0 ? (
          <p className="text-xs text-muted-foreground">No price changes logged.</p>
        ) : (
          <div className="space-y-1.5">
            {priceChanges.map((p) => (
              <div key={p.id} className={ROW}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-foreground">
                      {fmtDay(p.changed_on)}
                      <span className="font-normal text-muted-foreground">
                        {": "}{p.old_price === null ? "" : `${fmtMoney(p.old_price)} to `}{fmtMoney(p.new_price)}
                      </span>
                    </p>
                    {listings.length > 1 && addressOf(p.listing_appointment_id) && (
                      <p className="text-[10px] text-muted-foreground truncate">{addressOf(p.listing_appointment_id)}</p>
                    )}
                    {p.notes && <p className="text-[11px] text-foreground/80 mt-0.5 whitespace-pre-wrap">{p.notes}</p>}
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="text-red-600 hover:text-red-700 shrink-0"
                    onClick={() => setDeletingPrice(p)}
                    aria-label={`Delete the price change on ${fmtDay(p.changed_on)}`}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDelete
        what={deletingShowing ? "showing" : null}
        onCancel={() => setDeletingShowing(null)}
        onConfirm={() => { void removeShowing(); }}
      />
      <ConfirmDelete
        what={deletingPrice ? "price change" : null}
        detail="It comes out of the look-back. The listing's asking price stays as it is. This can't be undone."
        onCancel={() => setDeletingPrice(null)}
        onConfirm={() => { void removePrice(); }}
      />
    </>
  );
}
