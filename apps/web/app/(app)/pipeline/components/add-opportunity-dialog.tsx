"use client";

/**
 * Add Opportunity dialog — 3-tab capture (Listing Appointment / Buyer Prospect
 * / Referral). Each tab writes directly to its canonical table (mirrors the
 * existing listing-appointment insert in pipeline-content.tsx):
 *   - listing_appointment → listing_appointments (status 'scheduled')
 *   - buyer_prospect      → pipeline_deals (side 'buyer', stage 'lead')
 *   - referral            → referral_opportunities (status 'open')
 *
 * Clients are chosen by name (ClientNameField). user_id is always set from
 * supabase.auth.getUser().
 *
 * Edit mode (`editing` set, 2026-11-26): Andrew couldn't change an open
 * opportunity from the Pipeline page. The same form opens on that row's tab,
 * filled from its own table, and saves with an UPDATE by id + user_id. Status,
 * stage and conversion links are never touched here (Promote / Advance / Lost
 * own those).
 */

import { useCallback, useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CloseQuarterSelect } from "@/components/close-quarter-select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";
import { fmtCurrency } from "@/lib/formatters";
import { supabaseErrorMessage } from "@/lib/crm/opportunity-form";
import { ClientNameField, NO_CLIENT, keepEscapeForClientList } from "@/components/client-name-field";
import type { OpportunityV, ReferralType } from "@/lib/types/database";
import {
  blankPotentialDeal,
  NEW_POTENTIAL_DEAL,
  POTENTIAL_DEAL_TABLE,
  potentialDealFields,
  type PotentialDealForm,
  type PotentialDealProblem,
} from "@agent-runway/core/lib/potential-deal";

type Tab = "listing_appointment" | "buyer_prospect" | "referral";

/** What each problem reads as here. The rules themselves are core's, shared with the phone. */
const PROBLEM_TEXT: Record<PotentialDealProblem, string> = {
  address_missing: "Property address is required.",
  buyer_missing: "A client is required for a buyer prospect.",
  client_not_picked: "Pick the client from the list.",
  referred_name_missing: "Referred person name is required.",
  price: "Enter a price between $0 and $100,000,000.",
  commission: "Commission must be between 0% and 25%.",
  odds: "Close odds must be between 0 and 100.",
};

const SAVED_TEXT: Record<Tab, string> = {
  listing_appointment: "Listing appointment",
  buyer_prospect: "Buyer prospect",
  referral: "Referral",
};

function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A stored fraction (0.25) as the form's percent text ("25"); null → "". */
function pctText(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(Number(v))) return "";
  return String(Math.round(Number(v) * 10000) / 100);
}

/** A stored number as form text; null → "". */
function numText(v: number | null | undefined): string {
  return v == null || !Number.isFinite(Number(v)) ? "" : String(v);
}

/** Parse a numeric form field; empty / non-finite → null. */
function num(v: string): number | null {
  if (v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}


export function AddOpportunityDialog({
  open,
  onOpenChange,
  onSaved,
  editing = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a successful insert or update — caller does router.refresh(). */
  onSaved: () => void;
  /** An open opportunity to edit. Null (the default) adds a new one. */
  editing?: OpportunityV | null;
}) {
  const [tab, setTab] = useState<Tab>("listing_appointment");
  const [saving, setSaving] = useState(false);
  /** Edit mode: true until the row's own fields have loaded into the form. */
  const [loadingRow, setLoadingRow] = useState(false);

  // ── Listing Appointment form ───────────────────────────────────────────
  const [la, setLa] = useState({
    client: NO_CLIENT,
    property_address: "",
    appointment_date: todayLocal(),
    estimated_list_price: "",
    estimated_commission_pct: "2.5",
    close_odds_pct: "40",
    expected_close_date: "",
    go_live_date: "",
    notes: "",
  });

  // ── Buyer Prospect form ────────────────────────────────────────────────
  const [bp, setBp] = useState({
    client: NO_CLIENT,
    address: "",
    estimated_price: "",
    estimated_commission_pct: "2.5",
    close_odds_pct: "25",
    expected_close_date: "",
    notes: "",
  });

  // ── Referral form ──────────────────────────────────────────────────────
  const [rf, setRf] = useState({
    referred_person_name: "",
    referrer: NO_CLIENT,
    referral_type: "unknown" as ReferralType,
    referral_date: todayLocal(),
    estimated_price: "",
    estimated_commission_pct: "2.5",
    close_odds_pct: "20",
    expected_close_date: "",
    notes: "",
  });

  const resetForms = useCallback(() => {
    setLa({
      client: NO_CLIENT,
      property_address: "",
      appointment_date: todayLocal(),
      estimated_list_price: "",
      estimated_commission_pct: "2.5",
      close_odds_pct: "40",
      expected_close_date: "",
      go_live_date: "",
      notes: "",
    });
    setBp({
      client: NO_CLIENT,
      address: "",
      estimated_price: "",
      estimated_commission_pct: "2.5",
      close_odds_pct: "25",
      expected_close_date: "",
      notes: "",
    });
    setRf({
      referred_person_name: "",
      referrer: NO_CLIENT,
      referral_type: "unknown",
      referral_date: todayLocal(),
      estimated_price: "",
      estimated_commission_pct: "2.5",
      close_odds_pct: "20",
      expected_close_date: "",
      notes: "",
    });
  }, []);

  // Edit mode: read the row from its own table (the view lacks the address,
  // referrer and referral type) and fill that tab's form.
  useEffect(() => {
    if (!open || !editing) return;
    let cancelled = false;
    setTab(editing.opportunity_type);
    setLoadingRow(true);
    (async () => {
      try {
        const supabase = createClient();
        const clientName = async (id: string | null): Promise<string> => {
          if (!id) return "";
          const { data, error } = await supabase.from("clients").select("name").eq("id", id).maybeSingle();
          if (error) throw error;
          return (data?.name as string | undefined) ?? "";
        };
        if (editing.opportunity_type === "listing_appointment") {
          const { data: r, error } = await supabase.from("listing_appointments").select("*").eq("id", editing.id).single();
          if (error) throw error;
          const name = await clientName(r.client_id);
          if (cancelled) return;
          setLa({
            client: r.client_id ? { id: r.client_id, name } : NO_CLIENT,
            property_address: r.property_address ?? "",
            appointment_date: r.appointment_date ?? todayLocal(),
            estimated_list_price: numText(r.estimated_list_price),
            estimated_commission_pct: pctText(r.estimated_commission_pct ?? 0.025),
            close_odds_pct: pctText(r.close_odds_pct),
            expected_close_date: r.expected_close_date ?? "",
            go_live_date: r.go_live_date ?? "",
            notes: r.notes ?? "",
          });
        } else if (editing.opportunity_type === "buyer_prospect") {
          const { data: r, error } = await supabase.from("pipeline_deals").select("*").eq("id", editing.id).single();
          if (error) throw error;
          const name = r.client_id ? (await clientName(r.client_id)) || r.client_name || "" : r.client_name || "";
          if (cancelled) return;
          setBp({
            client: { id: r.client_id ?? null, name },
            address: r.address ?? "",
            estimated_price: numText(r.estimated_price),
            estimated_commission_pct: pctText(r.estimated_commission_pct ?? 0.025),
            close_odds_pct: pctText(r.probability_override),
            expected_close_date: r.expected_close_date ?? "",
            notes: r.notes ?? "",
          });
        } else {
          const { data: r, error } = await supabase.from("referral_opportunities").select("*").eq("id", editing.id).single();
          if (error) throw error;
          const name = r.referrer_client_id ? (await clientName(r.referrer_client_id)) || r.referrer_name || "" : r.referrer_name || "";
          if (cancelled) return;
          setRf({
            referred_person_name: r.referred_person_name ?? "",
            referrer: { id: r.referrer_client_id ?? null, name },
            referral_type: (r.referral_type ?? "unknown") as ReferralType,
            referral_date: r.referral_date ?? todayLocal(),
            estimated_price: numText(r.estimated_price),
            estimated_commission_pct: pctText(r.estimated_commission_pct ?? 0.025),
            close_odds_pct: pctText(r.close_odds_pct),
            expected_close_date: r.expected_close_date ?? "",
            notes: r.notes ?? "",
          });
        }
        if (!cancelled) setLoadingRow(false);
      } catch (err) {
        if (cancelled) return;
        toast.error(supabaseErrorMessage(err, "Couldn't load this opportunity."));
        console.error(err);
        onOpenChange(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, editing, onOpenChange]);

  function commissionFraction(v: string): number | null {
    const n = num(v);
    if (n == null) return null;
    if (n < 0 || n > 25) return null;
    return n / 100;
  }

  const handleSubmit = useCallback(async () => {
    setSaving(true);
    try {
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");

      const today = todayLocal();
      const typed: Partial<PotentialDealForm> =
        tab === "listing_appointment"
          ? {
              client: la.client,
              address: la.property_address,
              date: la.appointment_date,
              price: la.estimated_list_price,
              commission: la.estimated_commission_pct,
              odds: la.close_odds_pct,
              expectedClose: la.expected_close_date,
              goLive: la.go_live_date,
              notes: la.notes,
            }
          : tab === "buyer_prospect"
            ? {
                client: bp.client,
                address: bp.address,
                price: bp.estimated_price,
                commission: bp.estimated_commission_pct,
                odds: bp.close_odds_pct,
                expectedClose: bp.expected_close_date,
                notes: bp.notes,
              }
            : {
                referredName: rf.referred_person_name,
                referrer: rf.referrer,
                referralType: rf.referral_type,
                date: rf.referral_date,
                price: rf.estimated_price,
                commission: rf.estimated_commission_pct,
                odds: rf.close_odds_pct,
                expectedClose: rf.expected_close_date,
                notes: rf.notes,
              };
      const checked = potentialDealFields(tab, { ...blankPotentialDeal(tab, today), ...typed }, today);
      if (!checked.ok) {
        toast.error(
          tab === "listing_appointment" && checked.problem === "client_not_picked"
            ? "Pick the client from the list, or clear the Client box."
            : PROBLEM_TEXT[checked.problem],
        );
        return;
      }
      const table = supabase.from(POTENTIAL_DEAL_TABLE[tab]);
      const { error } = editing
        ? await table.update(checked.fields).eq("id", editing.id).eq("user_id", user.id)
        : await table.insert({ ...checked.fields, ...NEW_POTENTIAL_DEAL[tab], user_id: user.id });
      if (error) throw error;
      toast.success(`${SAVED_TEXT[tab]} ${editing ? "updated" : "logged"}.`);

      resetForms();
      onOpenChange(false);
      onSaved();
    } catch (err) {
      toast.error(supabaseErrorMessage(err));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }, [tab, la, bp, rf, editing, onOpenChange, onSaved, resetForms]);

  // GCI preview helper per active tab.
  const previewGci = (() => {
    if (tab === "listing_appointment") {
      const p = num(la.estimated_list_price) ?? 0;
      const c = commissionFraction(la.estimated_commission_pct) ?? 0;
      return p * c;
    }
    if (tab === "buyer_prospect") {
      const p = num(bp.estimated_price) ?? 0;
      const c = commissionFraction(bp.estimated_commission_pct) ?? 0;
      return p * c;
    }
    const p = num(rf.estimated_price) ?? 0;
    const c = commissionFraction(rf.estimated_commission_pct) ?? 0;
    return p * c;
  })();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[95vw] max-w-lg" onEscapeKeyDown={keepEscapeForClientList}>
        <DialogHeader>
          <DialogTitle>{editing ? "Edit Opportunity" : "Add Opportunity"}</DialogTitle>
        </DialogHeader>

        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          {/* An opportunity's type can't change: editing shows only its own tab. */}
          {!editing && (
            <TabsList className="w-full">
              <TabsTrigger value="listing_appointment">Listing Appt</TabsTrigger>
              <TabsTrigger value="buyer_prospect">Buyer Prospect</TabsTrigger>
              <TabsTrigger value="referral">Referral</TabsTrigger>
            </TabsList>
          )}

          {/* ── Listing Appointment ─────────────────────────────────── */}
          <TabsContent value="listing_appointment" className="mt-3 grid gap-4">
            <div className="grid gap-1.5">
              <Label>Property Address *</Label>
              <Input
                placeholder="123 Main St"
                value={la.property_address}
                onChange={(e) => setLa({ ...la, property_address: e.target.value })}
              />
            </div>
            <ClientNameField
              label="Client (optional)"
              value={la.client}
              onChange={(client) => setLa((f) => ({ ...f, client }))}
            />
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Estimated List Price ($)</Label>
                <Input
                  type="number"
                  placeholder="750000"
                  value={la.estimated_list_price}
                  onChange={(e) => setLa({ ...la, estimated_list_price: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Commission %</Label>
                <Input
                  type="number"
                  step="0.25"
                  value={la.estimated_commission_pct}
                  onChange={(e) => setLa({ ...la, estimated_commission_pct: e.target.value })}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Appointment Date</Label>
                <Input
                  type="date"
                  value={la.appointment_date}
                  onChange={(e) => setLa({ ...la, appointment_date: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Close Odds %</Label>
                <Input
                  type="number"
                  step="5"
                  value={la.close_odds_pct}
                  onChange={(e) => setLa({ ...la, close_odds_pct: e.target.value })}
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="opportunity-go-live">Expected on the Market By</Label>
                <Input
                  id="opportunity-go-live"
                  type="date"
                  value={la.go_live_date}
                  onChange={(e) => setLa({ ...la, go_live_date: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Expected Close</Label>
                <CloseQuarterSelect
                  value={la.expected_close_date}
                  onChange={(iso) => setLa({ ...la, expected_close_date: iso })}
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label>Notes</Label>
              <Textarea
                rows={2}
                value={la.notes}
                onChange={(e) => setLa({ ...la, notes: e.target.value })}
              />
            </div>
          </TabsContent>

          {/* ── Buyer Prospect ──────────────────────────────────────── */}
          <TabsContent value="buyer_prospect" className="mt-3 grid gap-4">
            <ClientNameField
              label="Client *"
              value={bp.client}
              onChange={(client) => setBp((f) => ({ ...f, client }))}
            />
            <div className="grid gap-1.5">
              <Label>Target Address (optional)</Label>
              <Input
                placeholder="e.g. searching in East End"
                value={bp.address}
                onChange={(e) => setBp({ ...bp, address: e.target.value })}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Budget ($)</Label>
                <Input
                  type="number"
                  placeholder="500000"
                  value={bp.estimated_price}
                  onChange={(e) => setBp({ ...bp, estimated_price: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Commission %</Label>
                <Input
                  type="number"
                  step="0.25"
                  value={bp.estimated_commission_pct}
                  onChange={(e) => setBp({ ...bp, estimated_commission_pct: e.target.value })}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Close Odds %</Label>
                <Input
                  type="number"
                  step="5"
                  value={bp.close_odds_pct}
                  onChange={(e) => setBp({ ...bp, close_odds_pct: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Expected Close</Label>
                <CloseQuarterSelect
                  value={bp.expected_close_date}
                  onChange={(iso) => setBp({ ...bp, expected_close_date: iso })}
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label>Notes</Label>
              <Textarea
                rows={2}
                value={bp.notes}
                onChange={(e) => setBp({ ...bp, notes: e.target.value })}
              />
            </div>
          </TabsContent>

          {/* ── Referral ────────────────────────────────────────────── */}
          <TabsContent value="referral" className="mt-3 grid gap-4">
            <div className="grid gap-1.5">
              <Label>Referred Person Name *</Label>
              <Input
                placeholder="Jane Doe"
                value={rf.referred_person_name}
                onChange={(e) => setRf({ ...rf, referred_person_name: e.target.value })}
              />
            </div>
            <ClientNameField
              label="Referred by (optional)"
              value={rf.referrer}
              onChange={(referrer) => setRf((f) => ({ ...f, referrer }))}
              placeholder="Start typing a name, client or not"
              freeTextHint="Not one of your clients. The name will be saved as typed."
            />
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Referral Type</Label>
                <Select
                  value={rf.referral_type}
                  onValueChange={(v) => setRf({ ...rf, referral_type: v as ReferralType })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="seller">Seller</SelectItem>
                    <SelectItem value="buyer">Buyer</SelectItem>
                    <SelectItem value="unknown">Unknown</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label>Referral Date</Label>
                <Input
                  type="date"
                  value={rf.referral_date}
                  onChange={(e) => setRf({ ...rf, referral_date: e.target.value })}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Estimated Price ($)</Label>
                <Input
                  type="number"
                  value={rf.estimated_price}
                  onChange={(e) => setRf({ ...rf, estimated_price: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Commission %</Label>
                <Input
                  type="number"
                  step="0.25"
                  value={rf.estimated_commission_pct}
                  onChange={(e) => setRf({ ...rf, estimated_commission_pct: e.target.value })}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>Close Odds %</Label>
                <Input
                  type="number"
                  step="5"
                  value={rf.close_odds_pct}
                  onChange={(e) => setRf({ ...rf, close_odds_pct: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>Expected Close (optional)</Label>
                <CloseQuarterSelect
                  value={rf.expected_close_date}
                  onChange={(iso) => setRf({ ...rf, expected_close_date: iso })}
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label>Notes</Label>
              <Textarea
                rows={2}
                value={rf.notes}
                onChange={(e) => setRf({ ...rf, notes: e.target.value })}
              />
            </div>
          </TabsContent>
        </Tabs>

        {previewGci > 0 && (
          <p className="text-sm text-muted-foreground">
            Est. GCI:{" "}
            <span className="font-medium text-foreground">{fmtCurrency(previewGci)}</span>
          </p>
        )}

        <Button onClick={handleSubmit} disabled={saving || loadingRow}>
          {saving ? "Saving…" : loadingRow ? "Loading…" : editing ? "Save Changes" : "Add Opportunity"}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
