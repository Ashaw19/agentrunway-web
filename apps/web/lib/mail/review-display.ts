/**
 * Plain-words display helpers for the "What Agent Runway understood" page.
 * Pure and client-safe: no server imports, types only from the understanding.
 */

import type { MailUnderstanding } from "./understanding";

export type MailReviewFilter = "understood" | "skipped" | "error" | "all";

export interface MailReviewItem {
  id: string;
  subject: string | null;
  fromName: string | null;
  fromAddress: string | null;
  receivedAt: string;
  folder: string;
  status: string;
  skipReason: string | null;
  error: string | null;
  /** Acting on this email failed three times. */
  applyFailed: boolean;
  /** Reply draft state, its Outlook link, and when Andrew replied. */
  draftState: string;
  draftWebLink: string | null;
  repliedAt: string | null;
  understanding: MailUnderstanding | null;
  /** Display names resolved server-side from the ids in the understanding. */
  names: {
    client: string | null;
    workContact: { name: string; role: string } | null;
    deal: string | null;
  };
}

/** What to show about a reply: "Replied", "Reply drafted" (linked only for https), or nothing. */
export function replyStatus(
  item: Pick<MailReviewItem, "draftState" | "draftWebLink" | "repliedAt">,
): { kind: "replied" } | { kind: "drafted"; href: string | null } | null {
  if (item.repliedAt) return { kind: "replied" };
  if (item.draftState === "created") {
    return { kind: "drafted", href: item.draftWebLink?.startsWith("https://") ? item.draftWebLink : null };
  }
  return null;
}

const SKIP_REASONS: Record<string, string> = {
  no_reply_sender: "From a no-reply address",
  newsletter: "Newsletter",
  own_alert: "Your own alert",
  self: "Sent to yourself",
};

export function skipReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "Skipped";
  return SKIP_REASONS[reason] ?? "Skipped";
}

/** "Not sure" when low; otherwise null (nothing to flag). */
export function confidenceLabel(level: string | null | undefined): string | null {
  return level === "low" ? "Not sure" : null;
}

const FACT_KIND_LABELS: Record<string, string> = {
  closing_date: "Closing date",
  possession_date: "Possession date",
  condition_date: "Condition date",
  deposit_date: "Deposit date",
  price: "Price",
  deposit_amount: "Deposit amount",
  condition_fulfilled: "Condition fulfilled",
  condition_waived: "Condition waived",
  item_included: "Included",
  item_excluded: "Excluded",
  other: "Other",
};

export function factKindLabel(kind: string): string {
  return FACT_KIND_LABELS[kind] ?? "Other";
}

const SENDER_ROLE_LABELS: Record<string, string> = {
  client: "Client",
  co_op_agent: "Other agent",
  lawyer: "Lawyer",
  lender: "Lender",
  mortgage_broker: "Mortgage broker",
  brokerage_admin: "Brokerage admin",
  inspector: "Inspector",
  appraiser: "Appraiser",
  contractor: "Contractor",
  e_signature_service: "E-signature service",
  receipt_or_bill: "Receipt or bill",
  new_lead: "New lead",
  personal: "Personal",
  other: "Other",
};

export function senderRoleLabel(role: string): string {
  return SENDER_ROLE_LABELS[role] ?? "Other";
}

export function receiptTypeLabel(v: "business" | "personal" | "unsure"): string {
  return v === "business" ? "Business" : v === "personal" ? "Personal" : "Not sure if business or personal";
}

/** Who line: the matched contact, a new person, or nobody. */
export function whoLabel(item: Pick<MailReviewItem, "names" | "understanding">): string {
  const u = item.understanding;
  if (!u) return "Unknown";
  if (item.names.client) return item.names.client;
  if (item.names.workContact) return item.names.workContact.name;
  if (u.contact.newPerson) return `New person: ${u.contact.newPerson.name}`;
  return "Nobody in your contacts";
}

export function dealLabel(item: Pick<MailReviewItem, "names" | "understanding">): string {
  return item.names.deal ?? "No deal";
}

// ── Normaliser ──────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const lvl = (v: unknown): "high" | "medium" | "low" => (v === "high" || v === "medium" || v === "low" ? v : "low");

/**
 * Turns whatever is stored in the understanding column into a complete
 * MailUnderstanding, defaulting every missing or malformed field. Never throws.
 * Returns null only when the value is not an object at all.
 */
export function normaliseUnderstanding(v: unknown): MailUnderstanding | null {
  if (!isObj(v)) return null;
  const contact = isObj(v.contact) ? v.contact : {};
  const np = isObj(contact.newPerson) ? contact.newPerson : null;
  const deal = isObj(v.deal) ? v.deal : {};
  const ref = isObj(deal.ref)
    ? typeof deal.ref.pipelineDealId === "string"
      ? { pipelineDealId: deal.ref.pipelineDealId }
      : typeof deal.ref.transactionId === "string"
        ? { transactionId: deal.ref.transactionId }
        : null
    : null;
  const conf = isObj(v.confidence) ? v.confidence : {};
  const sn = isObj(v.signingNotice) ? v.signingNotice : null;
  const rc = isObj(v.receipt) ? v.receipt : null;
  const bop = rc?.businessOrPersonal;
  // Understandings stored before leads have none: null.
  const ld = isObj(v.lead) && typeof v.lead.name === "string" ? v.lead : null;
  return {
    senderRole: (typeof v.senderRole === "string" ? v.senderRole : "other") as MailUnderstanding["senderRole"],
    contact: {
      matchedClientId: str(contact.matchedClientId),
      matchedWorkContactId: str(contact.matchedWorkContactId),
      newPerson:
        np && typeof np.name === "string"
          ? { name: np.name, email: str(np.email), phone: str(np.phone), company: str(np.company) }
          : null,
    },
    deal: { ref, evidence: str(deal.evidence) ?? "" },
    facts: arr(v.facts).map((f) => ({
      kind: (typeof f.kind === "string" ? f.kind : "other") as MailUnderstanding["facts"][number]["kind"],
      value: str(f.value) ?? "",
      quote: str(f.quote) ?? "",
      statesChange: f.statesChange === true,
    })),
    personalDetails: arr(v.personalDetails).map((p) => ({
      detail: str(p.detail) ?? "",
      followUpOn: str(p.followUpOn),
      quote: str(p.quote) ?? "",
    })),
    documents: arr(v.documents).map((d) => ({
      attachmentName: str(d.attachmentName) ?? "",
      docType: str(d.docType) ?? "other",
    })),
    signingNotice: sn
      ? {
          documentName: str(sn.documentName) ?? "",
          signedBy: Array.isArray(sn.signedBy) ? sn.signedBy.filter((x): x is string => typeof x === "string") : [],
        }
      : null,
    receipt: rc
      ? {
          vendor: str(rc.vendor) ?? "",
          total: str(rc.total) ?? "",
          hst: str(rc.hst),
          businessOrPersonal: bop === "business" || bop === "personal" ? bop : "unsure",
          quote: str(rc.quote) ?? "",
          receiptDate: str(rc.receiptDate),
          categoryKey: str(rc.categoryKey),
        }
      : null,
    lead: ld
      ? {
          name: ld.name as string,
          email: str(ld.email),
          phone: str(ld.phone),
          property: str(ld.property),
          message: str(ld.message),
          side: ld.side === "buyer" || ld.side === "seller" ? ld.side : "unknown",
          source: str(ld.source),
        }
      : null,
    replyOwed: v.replyOwed === true,
    draftReply: str(v.draftReply),
    confidence: { contact: lvl(conf.contact), deal: lvl(conf.deal) },
  };
}

/** The error text for a Problems card, cut to 140 characters. */
export function truncateError(e: string | null | undefined, max = 140): string {
  const t = (e ?? "").trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

// ── "Needs your eye" flags ──────────────────────────────────────────────────

export interface AssistantFlagItem {
  id: string;
  kind: string;
  title: string;
  details: Record<string, unknown>;
  dealAddress: string | null;
  createdAt: string;
}

const FLAG_KIND_LABELS: Record<string, string> = {
  discrepancy: "Dates or prices don't match",
  signing_link: "Signed copy only by link",
  unsure_match: "Not sure which deal",
};

export function flagKindLabel(kind: string): string {
  return FLAG_KIND_LABELS[kind] ?? "Needs a look";
}

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Display lines and quote from a flag's details. Tolerates any shape. */
export function flagView(kind: string, details: unknown): { lines: string[]; quote: string | null } {
  const d = details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : {};
  if (kind === "discrepancy") {
    const field = text(d.field);
    const mine = text(d.inAgentRunway);
    const theirs = text(d.inEmail);
    const lines: string[] = [];
    if (field && mine && theirs) {
      lines.push(`${factKindLabel(field)}: Agent Runway has ${mine}, the email says ${theirs}.`);
    }
    return { lines, quote: text(d.quote) };
  }
  if (kind === "signing_link") {
    const lines: string[] = [];
    const name = text(d.documentName);
    if (name) lines.push(name);
    const by = Array.isArray(d.signedBy) ? d.signedBy.map(text).filter((s): s is string => !!s) : [];
    if (by.length > 0) lines.push(`Signed by ${by.join(", ")}`);
    return { lines, quote: null };
  }
  return { lines: [], quote: null };
}
