"use client";

/**
 * Flight Control — Business Brain + Prioritization Engine.
 *
 * Shows top opportunities: "Who should I focus on right now, and why?"
 * Message drafting is optional and assistive, not the primary experience.
 */

import { useState, useCallback, useRef, useEffect, Fragment } from "react";
import { Button }                          from "@/components/ui/button";
import { Input }                           from "@/components/ui/input";
import { Textarea }                        from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createClient }                    from "@/lib/supabase/client";
import { toast }                           from "sonner";
import { cn }                              from "@/lib/utils";
import { ScoreDial, SEMANTIC }              from "@/components/cockpit-ui";
import {
  Sparkles, Calendar, Clock, Gift, Mail, Copy,
  ChevronDown, Loader2, CheckCircle2, Pen,
  Send, Radar, TrendingUp, Target,
  Home, MessageCircle, Star, Users,
  Handshake, Heart, Repeat2,
  Flower2, Leaf, PartyPopper, Receipt,
  RefreshCw, Timer, Lightbulb, ArrowRight,
  AlertTriangle, Brain, Zap, Phone, PhoneCall, MessageSquare, ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import type { OutreachQueueItem, OutreachOpportunityType, TopOpportunity, NewsletterQueue, ActivityType } from "@/lib/types/database";
import { ACTIVITY_TYPE_LABELS, ACTIVITY_TYPE_ICONS } from "@/lib/types/database";
import { logClientContact } from "@/lib/crm/log-contact";
import { clearDraftsForReason } from "@agent-runway/core/lib/queued-drafts";
import { CONSENT_LAPSING_TYPE } from "@agent-runway/core/lib/suggestion-dismissals";
import {
  applyDismiss, dismissMenuFor, LATER_LABELS, MENU_HEADINGS, SKIP_LABEL, STOP_LABELS,
  type DismissPick,
} from "@/lib/crm/dismiss-menu";
import { markMemoryStaleClient } from "@/lib/ai/mark-memory-stale";
import { AddToChecklistButton } from "@/components/checklist/add-to-checklist-button";
import { useAiChat } from "@/lib/ai-chat-context";
import { getOptimalSendTime, segmentForOutreachType } from "@/lib/engines/send-time-engine";
import { FamilyFriendsSection, type CheckInTarget } from "./family-friends-section";
import type { CheckInCard } from "@/lib/crm/personal-check-ins";
import { NewsletterSection } from "./newsletter-section";

// ── Opportunity type icons ──────────────────────────────────────────────────

const OPTYPE_ICON: Record<OutreachOpportunityType, React.ElementType> = {
  closing_anniversary:   Calendar,
  idle_client:           Clock,
  birthday:              Gift,
  post_close_3:          Home,
  post_close_14:         MessageCircle,
  post_close_90:         TrendingUp,
  review_request:        Star,
  referral_ask:          Users,
  new_client_welcome:    Handshake,
  contact_anniversary:   Heart,
  multi_deal_milestone:  Repeat2,
  seasonal_spring:       Flower2,
  seasonal_fall:         Leaf,
  seasonal_yearend:      PartyPopper,
  seasonal_tax:          Receipt,
  mortgage_renewal_due:  RefreshCw,
  mortgage_renewal_window: RefreshCw,
  past_client_check_in:  Clock,
  timeframe_approaching: Timer,
  property_value_milestone: Home,
  // Batch 5: Memory-Powered Triggers
  pain_point_inactive:    Brain,
  buyer_inventory_match:  Target,
  seller_timing_hesitation: Lightbulb,
  mortgage_renewal_finance: RefreshCw,
  educational_value_inactive: Lightbulb,
  condition_firming:      CheckCircle2,
  scheduled_date_approaching: Timer,
  // Scan call cards (2026-10-07)
  lead_going_quiet:       PhoneCall,
  sphere_check_in:        Users,
  // Text queue (00179): sent from the phone app, never listed here
  text_message:           MessageSquare,
  // CASL consent ledger (00183): implied consent from a purchase lapses soon
  consent_lapsing:        ShieldCheck,
};

// Opportunity score is a HEALTH/magnitude number — it follows the §9.1 score
// bands (emerald top / blue mid / amber low), NOT the violet AI-chrome accent.
function getScoreColor(score: number): { bg: string; text: string; ring: string } {
  if (score >= 80) return { bg: "bg-emerald-500/10", text: "text-emerald-400", ring: "ring-emerald-500/30" };
  if (score >= 65) return { bg: "bg-blue-500/10", text: "text-blue-400", ring: "ring-blue-500/30" };
  return { bg: "bg-amber-500/10", text: "text-amber-400", ring: "ring-amber-500/30" };
}

/** §9.1 hex for an opportunity score, for the ScoreDial. */
function scoreHex(score: number): string {
  if (score >= 80) return SEMANTIC.strong;
  if (score >= 65) return SEMANTIC.onTrack;
  return SEMANTIC.watch;
}

function getContextBadge(level: TopOpportunity["context_level"]): { label: string; cls: string } | null {
  if (level === "sensitive") return { label: "Sensitive", cls: "bg-rose-500/10 text-rose-400 ring-rose-500/20" };
  if (level === "sparse") return { label: "Limited data", cls: "bg-slate-500/10 text-slate-400 ring-slate-500/20" };
  return null; // rich = no badge needed
}

// ── Extended queue item type for drafting ───────────────────────────────────

type QueueItemWithClient = OutreachQueueItem & {
  clients: {
    name:             string;
    city:             string | null;
    province_region:  string | null;
    email:            string | null;
  } | null;
};

// ── Opportunity Card ────────────────────────────────────────────────────────

/** Ways the agent may have reached a client outside Flight Control. */
const LOG_CONTACT_TYPES: ActivityType[] = ["call", "text", "email", "meeting"];

/** Scan shows these regardless of the 14-day contact hold (getTopOpportunities). */
const IGNORES_CONTACT_HOLD = new Set<string>(["birthday", "condition_firming", "consent_lapsing"]);

function OpportunityCard({
  opportunity,
  onDraftMessage,
  onDismiss,
  onLogContact,
  onChecklist,
  onAddedToChecklist,
  draftedMessage,
  onReviewDraft,
  drafting,
  onAskAI,
}: {
  opportunity:    TopOpportunity;
  onDraftMessage: (opp: TopOpportunity) => void;
  onDismiss:      (opp: TopOpportunity, pick: DismissPick) => void;
  onLogContact:   (opp: TopOpportunity, type: ActivityType, note: string) => Promise<boolean>;
  /** The client already has an open Checklist item. */
  onChecklist:    boolean;
  onAddedToChecklist: (clientId: string) => void;
  draftedMessage: QueueItemWithClient | null;
  onReviewDraft:  (item: QueueItemWithClient) => void;
  drafting:       boolean;
  onAskAI:        (opp: TopOpportunity) => void;
}) {
  const Icon = OPTYPE_ICON[opportunity.opportunity_type] ?? Target;
  const scoreColors = getScoreColor(opportunity.score);
  const contextBadge = getContextBadge(opportunity.context_level);
  const [expanded, setExpanded] = useState(false);

  // Dismiss menu: the Later times are read when it opens ("tonight" ends at 19:00).
  const [menuNow,    setMenuNow]    = useState(() => new Date());
  const [hangarOpen, setHangarOpen] = useState(false);
  const dismissMenu = dismissMenuFor(opportunity.opportunity_type, menuNow);

  // Log contact form
  const [logOpen,   setLogOpen]   = useState(false);
  const [logType,   setLogType]   = useState<ActivityType>("call");
  const [logNote,   setLogNote]   = useState("");
  const [logSaving, setLogSaving] = useState(false);

  async function saveLogContact() {
    setLogSaving(true);
    const ok = await onLogContact(opportunity, logType, logNote);
    setLogSaving(false);
    if (ok) {
      setLogOpen(false);
      setLogNote("");
    }
  }

  const hasDraft = draftedMessage && draftedMessage.ai_subject;
  const isPrimary = opportunity.is_primary;
  // CASL: implied consent from the client's last deal has lapsed — no email.
  const isCallOnly = opportunity.contact_channel === "call";
  // A consent request needs the sender's mailing address (SOR/2012-36 s.2).
  const identityMissing = opportunity.opportunity_type === "consent_lapsing" && typeof opportunity.context.identity_missing === "string"
    ? opportunity.context.identity_missing
    : null;
  // "Needs your mailing address" / "...your name" / "...your phone, email or website"
  const identityLabel = typeof opportunity.context.identity_missing_label === "string"
    ? opportunity.context.identity_missing_label
    : "Needs your sender details";

  return (
    <div className={cn(
      "rounded-xl border backdrop-blur-sm p-5 space-y-3",
      "ring-1 transition-all duration-200",
      isPrimary
        ? "bg-gradient-to-br from-[#F0A800]/8 via-card/90 to-card/80 ring-[#F0A800]/45 shadow-lg shadow-[#F0A800]/10 ring-2"
        : cn("bg-card/80", scoreColors.ring, "hover:shadow-lg hover:shadow-black/5 hover:bg-card hover:ring-2"),
    )}>
      {/* Primary badge — gold, the single top opportunity to act on */}
      {isPrimary && (
        <div className="flex flex-wrap items-center gap-2 -mt-1 mb-1">
          <span className="inline-flex shrink-0 items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#F0A800]/15 ring-1 ring-[#F0A800]/35 text-[11px] font-bold text-[#F0A800] uppercase tracking-wider">
            <Zap className="h-3 w-3" />
            Start here
          </span>
          {opportunity.primary_reason && (
            <span className="text-[12px] text-muted-foreground leading-tight">
              {opportunity.primary_reason}
            </span>
          )}
        </div>
      )}

      {/* Top row: icon + label + score (the score drops below the name on a phone) */}
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex items-start gap-3 min-w-[11rem] flex-1">
          <span className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ring-1 shadow-sm",
            isPrimary ? "bg-[#F0A800]/15 ring-[#F0A800]/40" : cn(scoreColors.bg, scoreColors.ring),
          )}>
            <Icon className={cn("h-5 w-5", isPrimary ? "text-[#F0A800]" : scoreColors.text)} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-bold text-[15px] text-foreground leading-tight">
              {opportunity.client_name}
            </p>
            <p className="text-[12px] text-muted-foreground leading-snug mt-0.5">
              {opportunity.label}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {contextBadge && (
            <span className={cn(
              "text-[10px] font-medium px-2 py-0.5 rounded-full ring-1",
              contextBadge.cls,
            )}>
              {contextBadge.label}
            </span>
          )}
          <ScoreDial
            score={opportunity.score}
            size={40}
            hex={scoreHex(opportunity.score)}
            numberColor="currentColor"
          />
        </div>
      </div>

      {/* Why now — always visible */}
      <div className="flex items-start gap-2 pl-0.5">
        <Zap className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-400" />
        <p className="text-[13px] text-foreground/80 leading-relaxed">
          <span className="font-semibold text-foreground/90">Why now:</span>{" "}
          {opportunity.why_now}
        </p>
      </div>

      {/* Suggested angle — always visible */}
      <div className="flex items-start gap-2 pl-0.5">
        <Lightbulb className="h-3.5 w-3.5 mt-0.5 shrink-0 text-violet-400" />
        <p className="text-[13px] text-foreground/80 leading-relaxed">
          <span className="font-semibold text-foreground/90">Angle:</span>{" "}
          {opportunity.suggested_angle}
        </p>
      </div>

      {/* Financial impact — always visible */}
      <div className="flex items-start gap-2 pl-0.5">
        <TrendingUp className="h-3.5 w-3.5 mt-0.5 shrink-0 text-emerald-400" />
        <p className="text-[13px] text-foreground/80 leading-relaxed">
          <span className="font-semibold text-foreground/90">Impact:</span>{" "}
          {opportunity.financial_impact}
        </p>
      </div>

      {/* Call-only card — reason from call_reason (CASL lapsed / active client / sphere) */}
      {isCallOnly && (
        <div className="flex items-start gap-2 pl-0.5">
          <Phone className="h-3.5 w-3.5 mt-0.5 shrink-0 text-muted-foreground" />
          <p className="text-[12px] text-muted-foreground leading-relaxed">
            {opportunity.call_reason === "opted_out"
              ? "Call, don't email. They unsubscribed from your emails."
              : opportunity.call_reason === "personal_check_in"
              ? "Call or text. A personal check-in works better than an email for an active client."
              : opportunity.call_reason === "sphere"
                ? "Call. You haven't done a deal together, so there's no email consent on record."
                : opportunity.call_reason === "consent_lapsed"
                  ? "Call to ask. Under CASL a message asking for consent is a commercial message too, so once implied consent has ended the ask happens by phone."
                  : "Call, don't email. Their last deal closed over 2 years ago, so CASL implied consent for email has lapsed, and no express consent is on record."}
          </p>
        </div>
      )}

      {/* Consent ask: the answer is recorded on the client's profile */}
      {opportunity.opportunity_type === "consent_lapsing" && (
        <div className="flex items-start gap-2 pl-0.5">
          <ShieldCheck className="h-3.5 w-3.5 mt-0.5 shrink-0 text-emerald-400" />
          <p className="text-[12px] text-muted-foreground leading-relaxed">
            {identityMissing && <span className="block mb-1 text-amber-600 dark:text-amber-400">{identityMissing}</span>}
            Only you record consent. When they say yes,{" "}
            <Link href={`/crm?client=${opportunity.client_id}`} className="underline hover:text-foreground">
              record it on their profile
            </Link>{" "}
            with how and when they said it.
          </p>
        </div>
      )}

      {/* Risk if ignored — primary only */}
      {isPrimary && opportunity.risk_if_ignored && (
        <div className="flex items-start gap-2 pl-0.5">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-400/70" />
          <p className="text-[12px] text-muted-foreground leading-relaxed italic">
            {opportunity.risk_if_ignored}
          </p>
        </div>
      )}

      {/* Expandable: why this matters */}
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1.5 text-[12px] text-muted-foreground hover:text-foreground transition-colors pl-0.5"
      >
        <Brain className="h-3 w-3" />
        <span>Why this matters</span>
        <ChevronDown className={cn("h-3 w-3 transition-transform", expanded && "rotate-180")} />
      </button>
      {expanded && (
        <div className="pl-6 text-[12px] text-muted-foreground leading-relaxed border-l-2 border-border/40 ml-1">
          {opportunity.why_this_matters}
        </div>
      )}

      {/* Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-1">
          <DropdownMenu onOpenChange={(open) => { if (open) setMenuNow(new Date()); }}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground h-7 text-xs gap-1"
              >
                Dismiss
                <ChevronDown className="h-3 w-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-52">
              {dismissMenu.map((entry) => {
                if (entry.choice === "skip") {
                  return (
                    <DropdownMenuItem key="skip" onSelect={() => onDismiss(opportunity, { choice: "skip" })}>
                      {SKIP_LABEL}
                    </DropdownMenuItem>
                  );
                }
                if (entry.choice === "later") {
                  return (
                    <Fragment key="later">
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel className="text-xs text-muted-foreground">{MENU_HEADINGS.later}</DropdownMenuLabel>
                      {entry.options.map((option) => (
                        <DropdownMenuItem key={option} onSelect={() => onDismiss(opportunity, { choice: "later", option })}>
                          {LATER_LABELS[option]}
                        </DropdownMenuItem>
                      ))}
                    </Fragment>
                  );
                }
                return (
                  <Fragment key="stop">
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-xs text-muted-foreground">{MENU_HEADINGS.stop}</DropdownMenuLabel>
                    {entry.options.map((option) => (
                      <DropdownMenuItem
                        key={option}
                        onSelect={() => option === "hangar"
                          ? setHangarOpen(true)
                          : onDismiss(opportunity, { choice: "stop", option })}
                      >
                        {STOP_LABELS[option]}
                      </DropdownMenuItem>
                    ))}
                  </Fragment>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="sm"
            className={cn("h-7 text-xs gap-1.5 text-muted-foreground hover:text-foreground", logOpen && "text-foreground")}
            onClick={() => setLogOpen((v) => !v)}
            aria-expanded={logOpen}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            Log contact
          </Button>
          <AddToChecklistButton
            key={`${opportunity.client_id}:${onChecklist}`}
            clientId={opportunity.client_id}
            clientName={opportunity.client_name}
            onList={onChecklist}
            onAdded={() => onAddedToChecklist(opportunity.client_id)}
          />
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="h-8 text-xs gap-1.5 text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10"
            onClick={() => onAskAI(opportunity)}
          >
            <Sparkles className="h-3.5 w-3.5" />
            Ask AI
          </Button>
          {isCallOnly ? (
            <span className="inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-xs font-semibold ring-1 ring-border bg-muted/40 text-foreground/80">
              <Phone className="h-3.5 w-3.5" />
              Call
            </span>
          ) : identityMissing ? (
            <span className="inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-xs font-semibold ring-1 ring-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400">
              <AlertTriangle className="h-3.5 w-3.5" />
              {identityLabel}
            </span>
          ) : hasDraft && !drafting ? (
            <Button
              size="sm"
              className={cn(
                "h-8 text-xs gap-1.5 font-semibold",
                "bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-700 hover:to-indigo-700 text-white border-0 shadow-sm",
              )}
              onClick={() => onReviewDraft(draftedMessage!)}
            >
              Review Draft
              <ArrowRight className="h-3 w-3" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs gap-1.5 font-semibold border-violet-500/40 text-violet-400 hover:text-violet-300 hover:bg-violet-500/10"
              onClick={() => !drafting && onDraftMessage(opportunity)}
              disabled={drafting}
            >
              {drafting ? (
                <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Generating...</>
              ) : (
                <><Pen className="h-3.5 w-3.5" /> Draft Message</>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* The Hangar asks first: it hides the client from the list and from every suggestion. */}
      <AlertDialog open={hangarOpen} onOpenChange={setHangarOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move {opportunity.client_name} to the Hangar?</AlertDialogTitle>
            <AlertDialogDescription>
              They leave your active client list and stop coming up here. Their history and deals stay, and you can bring them back from the Hangar any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep them</AlertDialogCancel>
            <AlertDialogAction onClick={() => onDismiss(opportunity, { choice: "stop", option: "hangar" })}>
              Move to the Hangar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Log contact — reached them another way; takes them off the list */}
      {logOpen && (
        <div className="rounded-lg border border-border/60 bg-muted/30 p-3 space-y-2.5">
          <p className="text-[12px] text-muted-foreground">
            How did you reach {opportunity.client_name}?{" "}
            {opportunity.opportunity_type === "consent_lapsing"
              ? "This logs it in the CRM. If they said yes to hearing from you, record it in the Consent section of their profile; until then the card comes back on the next scan."
              : IGNORES_CONTACT_HOLD.has(opportunity.opportunity_type)
              ? "This logs it in the CRM and clears the card."
              : "This logs it in the CRM and takes them off Flight Control for 14 days."}
          </p>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Contact type">
            {LOG_CONTACT_TYPES.map((t) => (
              <button
                key={t}
                type="button"
                role="radio"
                aria-checked={logType === t}
                onClick={() => setLogType(t)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs ring-1 transition-colors",
                  logType === t
                    ? "bg-background ring-foreground/30 text-foreground font-semibold"
                    : "ring-border text-muted-foreground hover:text-foreground",
                )}
              >
                <span aria-hidden>{ACTIVITY_TYPE_ICONS[t]}</span>
                {ACTIVITY_TYPE_LABELS[t]}
              </button>
            ))}
          </div>
          <Textarea
            value={logNote}
            onChange={(e) => setLogNote(e.target.value)}
            rows={2}
            placeholder="What happened? (optional)"
            className="text-sm resize-none"
          />
          <div className="flex gap-2">
            <Button size="sm" className="h-7 text-xs" disabled={logSaving} onClick={saveLogContact}>
              {logSaving ? <><Loader2 className="h-3 w-3 animate-spin" /> Saving…</> : "Save"}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={logSaving} onClick={() => setLogOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Review drawer (preserved from existing — handles draft review + send) ───

function ReviewDrawer({
  item,
  onClose,
  onSent,
  signature,
  blockedReason,
}: {
  item:      QueueItemWithClient | null;
  onClose:   () => void;
  onSent:    (id: string) => void;
  signature: string;
  /** CASL: their consent no longer covers this email (unsubscribed, or implied consent lapsed). */
  blockedReason: string | null;
}) {
  const [editSubject, setEditSubject] = useState("");
  const [editBody,    setEditBody]    = useState("");
  const [saving,      setSaving]      = useState(false);
  const [copied,      setCopied]      = useState(false);

  // Track the server's updated_at for optimistic locking
  const updatedAtRef = useRef<string | null>(null);

  const prevIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (item && item.id !== prevIdRef.current) {
      prevIdRef.current = item.id;
      setEditSubject(item.final_subject ?? item.ai_subject ?? "");
      setEditBody(item.final_body ?? item.ai_body ?? "");
      setCopied(false);
      updatedAtRef.current = item.updated_at ?? null;
    }
    if (!item) {
      prevIdRef.current = null;
      updatedAtRef.current = null;
    }
  }, [item]);

  // Captures latest editSubject/editBody at execution time
  // to prevent stale values when user edits during an active save.
  const latestEditsRef = useRef({ subject: "", body: "" });
  latestEditsRef.current = { subject: editSubject, body: editBody };

  const saveEdits = useCallback(async () => {
    if (!item) return;
    if (saving) return; // Prevent concurrent saves
    setSaving(true);
    try {
      // Read latest values at save time (not from closure)
      const { subject, body } = latestEditsRef.current;
      const payload: Record<string, unknown> = {
        final_subject: subject,
        final_body: body,
      };
      // Send optimistic lock token if we have one
      if (updatedAtRef.current) {
        payload.expected_updated_at = updatedAtRef.current;
      }
      const res = await fetch(`/api/ai/outreach-queue/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 409) {
        toast.error("This draft was edited elsewhere — please refresh the page");
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Update the lock token with the server's new updated_at
      const json = await res.json();
      if (json.updated_at) updatedAtRef.current = json.updated_at;
    } catch {
      toast.error("Couldn't save edits — your changes may not persist");
    } finally {
      setSaving(false);
    }
  }, [item, saving]);

  const markAsSent = useCallback(async () => {
    if (!item) return;
    try {
      const payload: Record<string, unknown> = {
        status:  "sent",
        sent_at: new Date().toISOString(),
      };
      // Honour the same optimistic lock saveEdits uses, so marking a draft
      // sent can't silently clobber an edit made elsewhere since load.
      if (updatedAtRef.current) {
        payload.expected_updated_at = updatedAtRef.current;
      }
      const res = await fetch(`/api/ai/outreach-queue/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 409) {
        toast.error("This draft was edited elsewhere — please refresh the page");
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onSent(item.id);
      onClose();
      toast.success("Marked as sent");
    } catch {
      toast.error("Couldn't mark as sent — try again");
    }
  }, [item, onSent, onClose]);

  const handleCopy = useCallback(async () => {
    if (!item) return;
    await saveEdits();
    const text = `Subject: ${editSubject}\n\n${editBody}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success("Copied to clipboard");
      setTimeout(() => setCopied(false), 2500);
    } catch {
      toast.error("Couldn't access clipboard");
      return;
    }
    markAsSent();
  }, [item, editSubject, editBody, saveEdits, markAsSent]);

  const handleOpenMailto = useCallback(async () => {
    if (!item) return;
    const to = item.clients?.email?.trim() ?? "";
    if (!to) {
      toast.error("No email address on file for this client");
      return;
    }
    await saveEdits();
    const subject = encodeURIComponent(editSubject);
    if (editBody.length > 1800) {
      toast.warning("Message was trimmed for the email link");
    }
    const body    = encodeURIComponent(editBody.slice(0, 1800));
    const url     = `mailto:${to}?subject=${subject}&body=${body}`;
    window.open(url, "_blank");
    markAsSent();
  }, [item, editSubject, editBody, saveEdits, markAsSent]);

  if (!item) return null;

  return (
    <Sheet open={!!item} onOpenChange={(open: boolean) => !open && onClose()}>
      <SheetContent className="w-full sm:max-w-lg flex flex-col gap-0 p-0 overflow-hidden">
        <SheetHeader className="relative px-6 pt-6 pb-4 shrink-0 overflow-hidden">
          <div className="absolute inset-0 bg-gradient-to-br from-violet-600/8 via-indigo-500/5 to-transparent pointer-events-none" />
          <div className="relative">
            <SheetTitle className="text-base font-bold">
              {item.clients?.name ?? "Client"} — Draft Message
            </SheetTitle>
            <p className="text-xs text-muted-foreground mt-1">
              Review and personalise before sending. Edits are saved automatically.
            </p>
          </div>
          <div className="absolute bottom-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-border/60 to-transparent" />
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {blockedReason && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
              <Phone className="h-3.5 w-3.5 mt-0.5 shrink-0 text-red-400" />
              <p className="text-[12px] text-foreground/85 leading-relaxed">
                <span className="font-semibold">Not sendable.</span> {blockedReason}
              </p>
            </div>
          )}
          {/* Optimal send window (send-time engine; informational only —
              nothing is scheduled or sent automatically) */}
          <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2">
            <Clock className="h-3.5 w-3.5 shrink-0 text-violet-500" />
            <p className="text-[11px] text-muted-foreground">
              Best send window:{" "}
              <span className="font-semibold text-foreground/85">
                {getOptimalSendTime({
                  segment: segmentForOutreachType(item.opportunity_type),
                }).toLocaleString("en-CA", {
                  weekday: "long",
                  hour: "numeric",
                })}
              </span>
              {" · based on when clients like this typically respond"}
            </p>
          </div>
          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
              Subject
            </label>
            <Input
              value={editSubject}
              onChange={(e) => setEditSubject(e.target.value)}
              className="text-sm font-medium"
              placeholder="Subject line..."
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
              Message
            </label>
            <Textarea
              value={editBody}
              onChange={(e) => setEditBody(e.target.value)}
              rows={12}
              className="text-sm leading-relaxed resize-none"
              placeholder="Message body..."
            />
          </div>

          <div className="rounded-lg border border-border/40 bg-muted/20 px-3 py-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                  Your Signature
                </p>
                {signature ? (
                  <p className="text-[11px] text-muted-foreground leading-relaxed whitespace-pre-line line-clamp-3">
                    {signature}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground/60 italic">
                    No signature set — add one in Settings.
                  </p>
                )}
              </div>
              <a
                href="/settings"
                className="shrink-0 text-[10px] text-violet-400 hover:text-violet-300 underline underline-offset-2 transition-colors mt-0.5"
              >
                Edit
              </a>
            </div>
          </div>
        </div>

        {/* Send actions */}
        <div className="px-6 pb-6 pt-4 shrink-0 space-y-3 border-t border-border/30">
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1 gap-2 h-10" onClick={handleCopy} disabled={saving || !!blockedReason}>
              {copied ? <><CheckCircle2 className="h-4 w-4 text-emerald-400" /> Copied!</> : <><Copy className="h-4 w-4" /> Copy to Clipboard</>}
            </Button>
            <Button
              className="flex-1 gap-2 h-10 bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-700 hover:to-indigo-700 text-white border-0 shadow-md shadow-violet-500/20"
              onClick={handleOpenMailto}
              disabled={saving || !!blockedReason}
            >
              <Mail className="h-4 w-4" /> Open in Email
            </Button>
          </div>
          <Button variant="ghost" className="w-full text-muted-foreground text-xs h-8" onClick={markAsSent} disabled={saving || !!blockedReason}>
            Mark as sent without opening
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

type Tab = "opportunities" | "newsletters";

interface FlightControlContentProps {
  initialQueue:        QueueItemWithClient[];
  sentThisMonth:       number;
  initialSignature:    string;
  initialVoiceGuide:   string;
  initialNewsletters:  NewsletterQueue[];
  /** Clients whose CASL implied consent (purchase or inquiry) has lapsed, with no express consent on record. */
  lapsedPastClientNames: string[];
  /** Clients who unsubscribed from email (00173; withdrawals the agent recorded, 00183). */
  optedOutClientNames: string[];
  /** Queued drafts their client's consent no longer covers: queue id → why. */
  consentBlockedQueue: Record<string, string>;
  /** user_settings.mailing_address (00183): a consent request's sender identification. */
  initialMailingAddress: string;
  /** Clients with an open Checklist item. */
  checklistClientIds:  string[];
}

export function FlightControlContent({
  initialQueue,
  sentThisMonth: initialSentThisMonth,
  initialSignature,
  initialVoiceGuide,
  initialNewsletters,
  lapsedPastClientNames,
  optedOutClientNames,
  consentBlockedQueue,
  initialMailingAddress,
  checklistClientIds,
}: FlightControlContentProps) {
  const [onChecklist, setOnChecklist] = useState<Set<string>>(() => new Set(checklistClientIds));
  const { askQuestion } = useAiChat();
  const [activeTab, setActiveTab] = useState<Tab>("opportunities");

  // Top Opportunities state
  const [opportunities, setOpportunities] = useState<TopOpportunity[]>([]);
  const [dismissedIds,  setDismissedIds]  = useState<Set<string>>(new Set());
  const [scanning,      setScanning]      = useState(false);
  const [loaded,        setLoaded]        = useState(false);
  // Last scan failed (rate limit / server error). Never show "All caught up" for a failed scan.
  const [scanError,     setScanError]     = useState<string | null>(null);

  // Drafted messages (from outreach_queue)
  const [checkIns,      setCheckIns]      = useState<CheckInCard[]>([]);
  const [queue,         setQueue]         = useState<QueueItemWithClient[]>(initialQueue);
  const [reviewItem,    setReviewItem]    = useState<QueueItemWithClient | null>(null);
  const [draftingFor,   setDraftingFor]   = useState<string | null>(null); // client_id being drafted
  const [sentThisMonth, setSentThisMonth] = useState(initialSentThisMonth);

  // Settings
  const [signature,     setSignature]     = useState(initialSignature);
  const [sigOpen,       setSigOpen]       = useState(false);
  const [sigSaving,     setSigSaving]     = useState(false);
  const [mailingAddress, setMailingAddress] = useState(initialMailingAddress);
  const addressDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sigDebounce     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [voiceGuide,    setVoiceGuide]    = useState(initialVoiceGuide);
  const [guideOpen,     setGuideOpen]     = useState(false);
  const [guideSaving,   setGuideSaving]   = useState(false);
  const guideDebounce   = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cleanup debounce timers on unmount
  useEffect(() => {
    return () => {
      if (sigDebounce.current) clearTimeout(sigDebounce.current);
      if (guideDebounce.current) clearTimeout(guideDebounce.current);
      if (addressDebounce.current) clearTimeout(addressDebounce.current);
    };
  }, []);

  // ── Load top opportunities on mount ──────────────────────────────────────
  // `refill`: a quiet re-scan after logging a contact, so the next person
  // rotates in. Keeps this session's dismissals and never surfaces an error —
  // the contact itself was already saved.
  const loadOpportunities = useCallback(async (opts: { refill?: boolean } = {}) => {
    setScanning(true);
    try {
      const res = await fetch("/api/ai/top-opportunities");
      const data = await res.json().catch(() => null);
      if (res.ok && data?.opportunities) {
        setOpportunities(data.opportunities);
        setCheckIns(Array.isArray(data.check_ins) ? data.check_ins : []);
        if (!opts.refill) setDismissedIds(new Set());
        setScanError(null);
      } else if (!opts.refill) {
        const msg = res.status === 429
          ? "Scan limit reached for this hour. Try again in a few minutes."
          : "Couldn't scan your clients. Try again.";
        setScanError(msg);
        toast.error(msg);
      }
    } catch {
      if (!opts.refill) {
        setScanError("Couldn't scan your clients. Try again.");
        toast.error("Couldn't load opportunities");
      }
    } finally {
      setScanning(false);
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    loadOpportunities();
  }, [loadOpportunities]);

  // ── Settings persistence ──────────────────────────────────────────────────
  const saveSignature = useCallback((value: string) => {
    setSignature(value);
    if (sigDebounce.current) clearTimeout(sigDebounce.current);
    sigDebounce.current = setTimeout(async () => {
      setSigSaving(true);
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          const { error } = await supabase.from("user_settings").update({ email_signature: value }).eq("user_id", user.id);
          if (error) throw error;
        }
      } catch (err) {
        console.error("[flight-control] Failed to save email signature:", err);
        toast.error("Couldn't save signature — changes may not persist");
      } finally { setSigSaving(false); }
    }, 800);
  }, []);

  // CASL (SOR/2012-36 s.2): a consent request carries this when the
  // signature has no mailing address.
  const saveMailingAddress = useCallback((value: string) => {
    setMailingAddress(value);
    if (addressDebounce.current) clearTimeout(addressDebounce.current);
    addressDebounce.current = setTimeout(async () => {
      setSigSaving(true);
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          const { error } = await supabase.from("user_settings").update({ mailing_address: value.trim() || null }).eq("user_id", user.id);
          if (error) throw error;
        }
      } catch (err) {
        console.error("[flight-control] Failed to save mailing address:", err);
        toast.error("Couldn't save your mailing address. Try again.");
      } finally { setSigSaving(false); }
    }, 800);
  }, []);

  const saveVoiceGuide = useCallback((value: string) => {
    setVoiceGuide(value);
    if (guideDebounce.current) clearTimeout(guideDebounce.current);
    guideDebounce.current = setTimeout(async () => {
      setGuideSaving(true);
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          const { error } = await supabase.from("user_settings").update({ ai_voice_guide: value }).eq("user_id", user.id);
          if (error) throw error;
        }
      } catch (err) {
        console.error("[flight-control] Failed to save AI voice guide:", err);
        toast.error("Couldn't save voice guide — changes may not persist");
      } finally { setGuideSaving(false); }
    }, 800);
  }, []);

  // ── Dismiss opportunity ──────────────────────────────────────────────────
  // Skip, Later and Stop suggesting (lib/crm/dismiss-menu.ts). Persisted
  // (flight_control_dismissals; the Hangar archives the client), so a refresh,
  // another device or tonight's drafter won't bring the card back. Hidden at
  // once; a quiet re-scan backfills the slot. A save that fails puts the card
  // back. Every toast carries Undo, except when nothing was written.
  const handleDismiss = useCallback(async (opp: TopOpportunity | CheckInTarget, pick: DismissPick) => {
    const localKey = `${opp.client_id}:${opp.opportunity_type}`;
    const showAgain = () => setDismissedIds((prev) => {
      const next = new Set(prev);
      next.delete(localKey);
      return next;
    });
    setDismissedIds((prev) => new Set([...prev, localKey]));

    const result = await applyDismiss(createClient(), opp, pick);
    if (!result.ok) {
      showAgain();
      toast.error(result.message);
      return;
    }
    if (!result.hidesCard) showAgain();
    void loadOpportunities({ refill: true });

    const { undo } = result;
    toast(result.toast.title, {
      description: result.toast.description || undefined,
      action: undo
        ? {
            label: "Undo",
            onClick: async () => {
              const undone = await undo();
              if (!undone.ok) {
                toast.error("Couldn't undo. Try again.");
                return;
              }
              showAgain();
              void loadOpportunities({ refill: true });
              if (undone.message) toast(undone.message);
            },
          }
        : undefined,
    });
  }, [loadOpportunities]);

  // ── Log contact: reached them another way, take them off the list ────────
  // The activity moves last_contact_at, so Scan holds them back for 14 days.
  const handleLogContact = useCallback(async (
    opp: TopOpportunity | CheckInTarget,
    type: ActivityType,
    note: string,
  ): Promise<boolean> => {
    const res = await logClientContact(createClient(), {
      clientId:    opp.client_id,
      type,
      description: note.trim() || `${ACTIVITY_TYPE_LABELS[type]} (logged from Flight Control)`,
    });
    if (!res.ok) {
      toast.error("Couldn't log the contact. Try again.");
      return false;
    }
    setDismissedIds((prev) => new Set([...prev, `${opp.client_id}:${opp.opportunity_type}`]));
    markMemoryStaleClient(opp.client_id);
    // The message drafted for the same reason is out of date too. A consent
    // request stays: a contact is not a yes (core queued-drafts).
    if (res.activity && opp.opportunity_type !== CONSENT_LAPSING_TYPE) {
      await clearDraftsForReason(createClient(), res.activity.user_id, opp);
      setQueue((prev) => prev.filter((i) => !(i.client_id === opp.client_id && i.opportunity_type === opp.opportunity_type)));
    }
    const held = !IGNORES_CONTACT_HOLD.has(opp.opportunity_type);
    toast.success(opp.opportunity_type === "personal_check_in"
      ? `Logged. ${opp.client_name} comes up again in three months.`
      : held
      ? `Logged. ${opp.client_name} is off your list for 14 days.`
      : `Logged in ${opp.client_name}'s CRM history.`);
    void loadOpportunities({ refill: true });
    return true;
  }, [loadOpportunities]);

  // ── Ask AI about an opportunity ──────────────────────────────────────────
  const handleAskAI = useCallback((opp: TopOpportunity) => {
    const question = `I have a ${opp.label} opportunity with ${opp.client_name}. ${opp.why_now} The suggested angle is: ${opp.suggested_angle}. What's the best approach, and can you help me log a touchpoint once I reach out?`;
    askQuestion(question);
  }, [askQuestion]);

  // ── Draft message for an opportunity ──────────────────────────────────────
  const handleDraftMessage = useCallback(async (opp: TopOpportunity) => {
    setDraftingFor(opp.client_id);
    try {
      // First, persist the opportunity to outreach_queue via the scan endpoint.
      // The pin makes sure THIS card is queued and drafted, even when its
      // score is below the bar for automated nightly drafting.
      const scanRes = await fetch("/api/ai/detect-opportunities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pin: {
            client_id:        opp.client_id,
            opportunity_type: opp.opportunity_type,
            trigger_date:     opp.trigger_date,
          },
        }),
      });
      const scanData = await scanRes.json();
      if (!scanRes.ok) {
        toast.error(scanData?.error ?? "Couldn't scan opportunities — try again");
        return;
      }
      if (scanData.queue) {
        setQueue(scanData.queue as QueueItemWithClient[]);
      }
      if (scanData.pinned === false) {
        toast.info("Flight Control can't draft this one automatically. Reach out directly, then log it in the CRM.");
        return;
      }

      // Then draft any pending items
      const draftRes = await fetch("/api/ai/detect-opportunities?draft_only=true", { method: "POST" });
      const draftData = await draftRes.json();
      if (!draftRes.ok) {
        toast.error(draftData?.error ?? "Couldn't generate draft — try again");
        return;
      }
      if (draftData.queue) {
        setQueue(draftData.queue as QueueItemWithClient[]);

        // Find the drafted message for this client
        const drafted = (draftData.queue as QueueItemWithClient[]).find(
          (q) =>
            q.client_id === opp.client_id &&
            q.opportunity_type === opp.opportunity_type &&
            q.status === "ready" &&
            q.ai_subject,
        );
        if (drafted) {
          setReviewItem(drafted);
          toast.success("Draft ready for review");
        } else {
          toast.success("Message queued — may still be generating");
        }
      }
    } catch {
      toast.error("Couldn't draft message — try again");
    } finally {
      setDraftingFor(null);
    }
  }, []);

  // ── Mark as sent ──────────────────────────────────────────────────────────
  const handleSent = useCallback((id: string) => {
    setQueue((prev) => prev.filter((i) => i.id !== id));
    setSentThisMonth((n) => n + 1);
  }, []);

  // ── Visible opportunities ──────────────────────────────────────────────────
  const familyFriends = (
    <FamilyFriendsSection
      checkIns={checkIns.filter((c) => !dismissedIds.has(`${c.client_id}:personal_check_in`))}
      onLog={(target, type) => handleLogContact(target, type, "")}
      onDismiss={handleDismiss}
    />
  );
  const visibleOpps = opportunities.filter(
    (opp) => !dismissedIds.has(`${opp.client_id}:${opp.opportunity_type}`),
  );

  // Find matching drafted messages for each opportunity
  const getDraftForOpp = (opp: TopOpportunity): QueueItemWithClient | null => {
    return queue.find(
      (q) =>
        q.client_id === opp.client_id &&
        q.opportunity_type === opp.opportunity_type &&
        q.status === "ready" &&
        q.ai_subject,
    ) ?? null;
  };

  return (
    <>
      <div className="flex flex-col h-full">
        {/* ── Hero header ────────────────────────────────────────────────── */}
        <div className="shrink-0">
          <div className="pt-2 pb-5 space-y-4 sm:px-6 sm:pt-6">
            {/* Title row */}
            <div className="flex items-center justify-between gap-4">
              <div>
                <h1 className="text-xl font-bold tracking-tight">
                  Flight Control
                </h1>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Who should you focus on today?
                </p>
              </div>
              <Button
                onClick={() => loadOpportunities()}
                disabled={scanning}
                size="sm"
                className="gap-2 shrink-0"
              >
                {scanning ? (
                  <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Scanning...</>
                ) : (
                  <><Radar className="h-3.5 w-3.5" /> Scan Now</>
                )}
              </Button>
            </div>

            {/* Stat pills */}
            <div className="flex items-center gap-2 flex-wrap">
              {visibleOpps.length > 0 && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-violet-500/10 ring-1 ring-violet-500/20 text-xs">
                  <Target className="h-3 w-3 text-violet-500" />
                  <span className="font-semibold text-violet-600 dark:text-violet-400">{visibleOpps.length}</span>
                  <span className="text-muted-foreground">top {visibleOpps.length === 1 ? "opportunity" : "opportunities"}</span>
                </span>
              )}
              {sentThisMonth > 0 && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 ring-1 ring-emerald-500/20 text-xs">
                  <Send className="h-3 w-3 text-emerald-500" />
                  <span className="font-semibold text-emerald-600 dark:text-emerald-400">{sentThisMonth}</span>
                  <span className="text-muted-foreground">sent this month</span>
                </span>
              )}
              {loaded && visibleOpps.length === 0 && !scanning && !scanError && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-muted/50 text-xs text-muted-foreground">
                  <CheckCircle2 className="h-3 w-3" />
                  All caught up
                </span>
              )}
            </div>

            {/* Tab switcher */}
            <div className="flex items-center gap-1 p-1 rounded-lg bg-muted/40 ring-1 ring-border/40 self-start">
              <button
                onClick={() => setActiveTab("opportunities")}
                className={cn(
                  "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold transition-all",
                  activeTab === "opportunities"
                    ? "bg-background shadow-sm text-foreground ring-1 ring-border/50"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Target className="h-3 w-3" />
                Opportunities
                {visibleOpps.length > 0 && (
                  <span className={cn(
                    "ml-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold",
                    activeTab === "opportunities"
                      ? "bg-violet-500/20 text-violet-600 dark:text-violet-400"
                      : "bg-muted text-muted-foreground",
                  )}>
                    {visibleOpps.length}
                  </span>
                )}
              </button>
              <button
                onClick={() => setActiveTab("newsletters")}
                className={cn(
                  "flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold transition-all",
                  activeTab === "newsletters"
                    ? "bg-background shadow-sm text-foreground ring-1 ring-border/50"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Mail className="h-3 w-3" />
                Newsletters
              </button>
            </div>

            {/* Settings (collapsible) — opportunities tab only */}
            {activeTab === "opportunities" && (
            <div className="flex flex-col gap-2">
              <div>
                <button
                  onClick={() => setSigOpen(!sigOpen)}
                  className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  <Pen className="h-3 w-3" />
                  <span>Email Signature</span>
                  {signature && !sigOpen && (
                    <span className="text-foreground/50 truncate max-w-[200px]">
                      — {signature.split("\n")[0]}
                    </span>
                  )}
                  <ChevronDown className={cn("h-3 w-3 transition-transform", sigOpen && "rotate-180")} />
                </button>
                {sigOpen && (
                  <div className="mt-2 space-y-1.5">
                    <Textarea
                      value={signature}
                      onChange={(e) => saveSignature(e.target.value)}
                      rows={3}
                      className="text-xs font-mono resize-none"
                      placeholder={"Best regards,\nYour Name\nBrokerage Name\n(555) 123-4567"}
                    />
                    <p className="text-[10px] text-muted-foreground">
                      {sigSaving ? "Saving..." : "Appended to every AI-drafted message. Saves automatically."}
                    </p>
                    <label className="block space-y-1 pt-1">
                      <span className="text-[10px] font-semibold text-muted-foreground">Mailing address</span>
                      <Input
                        value={mailingAddress}
                        onChange={(e) => saveMailingAddress(e.target.value)}
                        className="h-8 text-xs"
                        placeholder="123 Main St, Saint John NB E2L 1A1"
                        maxLength={300}
                      />
                      <span className="block text-[10px] text-muted-foreground">
                        Under CASL&apos;s regulations a consent request carries your mailing address and a phone number,
                        email or website. Agent Runway adds this address to a consent request when your signature
                        doesn&apos;t have one, and won&apos;t draft the ask without it.
                      </span>
                    </label>
                  </div>
                )}
              </div>
              <div>
                <button
                  onClick={() => setGuideOpen(!guideOpen)}
                  className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  <Pen className="h-3 w-3" />
                  <span>AI Voice Guide</span>
                  {voiceGuide && !guideOpen && (
                    <span className="text-foreground/50 truncate max-w-[200px]">
                      — {voiceGuide.slice(0, 40)}{voiceGuide.length > 40 ? "..." : ""}
                    </span>
                  )}
                  <ChevronDown className={cn("h-3 w-3 transition-transform", guideOpen && "rotate-180")} />
                </button>
                {guideOpen && (
                  <div className="mt-2 space-y-1.5">
                    <Textarea
                      value={voiceGuide}
                      onChange={(e) => saveVoiceGuide(e.target.value)}
                      rows={4}
                      className="text-xs resize-none"
                      placeholder={"Describe your writing style so AI drafts sound like you.\n\nExample: I keep messages short and casual. I avoid real estate clichés."}
                    />
                    <p className="text-[10px] text-muted-foreground">
                      {guideSaving ? "Saving..." : "The AI uses this to match your voice. Saves automatically."}
                    </p>
                  </div>
                )}
              </div>
            </div>
            )}
          </div>
        </div>

        {/* ── Tab content ──────────────────────────────────────────────── */}
        <div className="flex-1 overflow-y-auto py-5 sm:px-6">
          {activeTab === "newsletters" ? (
            <NewsletterSection
              initialNewsletters={initialNewsletters}
              signature={signature}
              lapsedPastClientNames={lapsedPastClientNames}
              optedOutClientNames={optedOutClientNames}
            />
          ) : !loaded ? (
            <div className="flex flex-col items-center justify-center py-20 gap-3">
              <Loader2 className="h-6 w-6 animate-spin text-violet-400" />
              <p className="text-sm text-muted-foreground">Analyzing your clients...</p>
            </div>
          ) : visibleOpps.length === 0 ? (
            <>
              <EmptyState onScan={() => loadOpportunities()} scanning={scanning} error={scanError} />
              {familyFriends}
            </>
          ) : (
            <div className="space-y-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5 mb-1">
                <Target className="h-3 w-3 text-violet-400" />
                Top opportunities — who needs your attention
              </p>
              {/* Responsive instrument grid: the gold primary spans full width,
                  the rest flow two-up on wide screens (reclaims the dead gutter). */}
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {visibleOpps.map((opp, i) => (
                  <div
                    key={`${opp.client_id}-${opp.opportunity_type}-${i}`}
                    className={cn(opp.is_primary && "xl:col-span-2")}
                  >
                    <OpportunityCard
                      opportunity={opp}
                      onDraftMessage={handleDraftMessage}
                      onDismiss={handleDismiss}
                      onLogContact={handleLogContact}
                      onChecklist={onChecklist.has(opp.client_id)}
                      onAddedToChecklist={(id) => setOnChecklist((prev) => new Set([...prev, id]))}
                      draftedMessage={getDraftForOpp(opp)}
                      onReviewDraft={setReviewItem}
                      drafting={draftingFor === opp.client_id}
                      onAskAI={handleAskAI}
                    />
                  </div>
                ))}
              </div>
              {familyFriends}
            </div>
          )}
        </div>
      </div>

      {/* Review drawer */}
      <ReviewDrawer
        item={reviewItem}
        onClose={() => setReviewItem(null)}
        onSent={handleSent}
        signature={signature}
        blockedReason={reviewItem ? consentBlockedQueue[reviewItem.id] ?? null : null}
      />
    </>
  );
}

// ── Empty state ───────────────────────────────────────────────────────────────

function EmptyState({
  onScan,
  scanning,
  error,
}: {
  onScan:  () => void;
  scanning: boolean;
  error:   string | null;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center max-w-md mx-auto gap-5">
      {error ? (
        <span className="flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/10 ring-1 ring-amber-500/30">
          <AlertTriangle className="h-8 w-8 text-amber-400" />
        </span>
      ) : (
        <div className="relative">
          <span className="flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-400/20 to-emerald-600/10 ring-1 ring-emerald-500/30 shadow-lg shadow-emerald-500/10">
            <CheckCircle2 className="h-8 w-8 text-emerald-400" />
          </span>
          <span className="absolute -top-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500 shadow-sm">
            <Sparkles className="h-3 w-3 text-white" />
          </span>
        </div>
      )}
      <div className="space-y-2">
        <h2 className="text-lg font-bold text-foreground">
          {error ? "Scan didn't finish" : "Nobody to reach out to right now"}
        </h2>
        <p className="text-sm text-muted-foreground leading-relaxed">
          {error ?? (
            <>
              Flight Control lists a client only for a reason on record: a birthday or
              home anniversary this week, a recent closing, a condition date, a date they
              gave you, email permission about to end, or an active client gone quiet.
            </>
          )}
        </p>
      </div>
      <Button
        onClick={onScan}
        disabled={scanning}
        size="sm"
        className="gap-2 bg-gradient-to-r from-violet-600 to-indigo-600 hover:from-violet-700 hover:to-indigo-700 text-white border-0 shadow-md shadow-violet-500/20"
      >
        {scanning ? (
          <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Scanning...</>
        ) : (
          <><Radar className="h-3.5 w-3.5" /> Scan Now</>
        )}
      </Button>
      <p className="text-[11px] text-muted-foreground/50">
        Scans run automatically each morning.
      </p>
    </div>
  );
}
