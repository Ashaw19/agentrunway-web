/**
 * The pure planner for the email assistant: given one understood email and the
 * deal it points at, decide what to write. No database, no network, no model.
 * The apply step executes the plan.
 */
import {
  calendarDay,
  closingDateDiffFlag,
  dealDiscrepancies,
  type RaisableFlag,
} from "./deal-flags";
import type { MailUnderstanding } from "./understanding";

export type DealSnapshot =
  | { kind: "pipeline"; id: string; expectedCloseDate: string | null; estimatedPrice: number | null }
  | { kind: "transaction"; id: string; date: string | null; salePrice: number | null };

export interface ApplyContext {
  folder: "inbox" | "sent";
  subject: string | null;
  fromName: string | null;
  /** The message's from address, as Graph gave it. */
  fromAddress: string | null;
  /**
   * The role of the stored work contact (user's own, email matched ignoring
   * case) the message is from, or null when there is none. The executor leaves
   * out contacts the email assistant created itself, so only people Andrew
   * entered count.
   */
  senderWorkRole: string | null;
  understanding: MailUnderstanding;
  deal: DealSnapshot | null;
  vendorRule: "business" | "personal" | null;
  openConditions: { kind: string; label: string }[];
}

export interface ApplyPlan {
  skipAll: boolean;
  client:
    | { kind: "existing"; id: string }
    | { kind: "create"; name: string; email: string | null; phone: string | null }
    | null;
  timeline: { line: string } | null;
  notes: { text: string }[];
  followUps: { title: string; dueDate: string }[];
  closingDate: { action: "fill" | "apply"; date: string; quote: string } | null;
  flags: RaisableFlag[];
  fileDocuments: boolean;
  linkPeople: boolean;
  receipt: { decision: "business" | "personal" | "ask"; decidedBy: "assistant" | "vendor_rule" } | null;
}

/** Senders whose emailed closing date may change the deal's. */
const CLOSING_DATE_WRITERS: ReadonlySet<MailUnderstanding["senderRole"]> = new Set([
  "lawyer",
  "lender",
  "mortgage_broker",
  "brokerage_admin",
  "co_op_agent",
]);

/**
 * Stored work contact roles trusted to move a closing date. Brokerage admin
 * and transaction coordinator both count as the brokerage's admin.
 */
export const TRUSTED_WORK_ROLES: ReadonlySet<string> = new Set([
  "lawyer",
  "lender",
  "mortgage_broker",
  "brokerage_admin",
  "transaction_coordinator",
  "co_op_agent",
]);

/** A receipt that names US dollars: never an automatic CAD expense. */
const USD = /\bUSD\b|\bUS\s*\$|\$\s*US\b|\bU\.S\.|\bUS\s+dollars?\b/i;

/** True when the email states a new closing date: only then is the sender's work role looked up. */
export function statesClosingDateChange(u: MailUnderstanding): boolean {
  return u.facts.some((f) => f.kind === "closing_date" && f.statesChange);
}

/** Lower-case, punctuation and company suffixes stripped, spaces collapsed. */
export function vendorKey(vendor: string): string {
  return vendor
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w && w !== "inc" && w !== "ltd" && w !== "ltee" && w !== "ltée")
    .join(" ");
}

/** The flag asking Andrew to check a guessed contact or deal. */
export function unsureMatchFlag(subject: string | null, confidence: MailUnderstanding["confidence"]): RaisableFlag {
  return {
    kind: "unsure_match",
    title: `Check this match: ${subject?.trim() || "no subject"}`,
    details: { reason: "low confidence", contact: confidence.contact, deal: confidence.deal },
  };
}

const firstWord = (s: string | null | undefined): string | null => s?.trim().split(/\s+/)[0] || null;

export function planApply(ctx: ApplyContext): ApplyPlan {
  const u = ctx.understanding;
  const empty: ApplyPlan = {
    skipAll: false,
    client: null,
    timeline: null,
    notes: [],
    followUps: [],
    closingDate: null,
    flags: [],
    fileDocuments: false,
    linkPeople: false,
    receipt: null,
  };
  if (u.senderRole === "personal") return { ...empty, skipAll: true };

  const inbox = ctx.folder === "inbox";
  const contactLow = u.confidence.contact === "low";
  const dealLow = u.confidence.deal === "low";
  const dealRef = u.deal.ref;
  const subject = ctx.subject?.trim() || "no subject";

  // Client
  let client: ApplyPlan["client"] = null;
  // A new person whose own email is not the sender's (a lead portal, someone
  // writing for them) is not the sender: no client, an unsure_match instead.
  let notSender = false;
  const np = u.contact.newPerson;
  if (u.contact.matchedClientId) {
    client = { kind: "existing", id: u.contact.matchedClientId };
  } else if (np && inbox && (u.senderRole === "client" || u.senderRole === "new_lead") && !contactLow) {
    // The email address is the one the message came from, never one read from
    // the body; the phone only when the new person is that sender.
    const from = ctx.fromAddress?.trim() || null;
    const npEmail = np.email?.trim().toLowerCase() || null;
    const sameSender = !!from && !!npEmail && npEmail === from.toLowerCase();
    if (npEmail && !sameSender) notSender = true;
    else client = { kind: "create", name: np.name, email: from, phone: sameSender ? np.phone : null };
  }

  // Name for lines. Sent mail is from Andrew, so only the new person's name applies there.
  const name = firstWord(np?.name) ?? (inbox ? firstWord(ctx.fromName) : null);
  const timeline = client
    ? {
        line: name
          ? `Email ${inbox ? "from" : "to"} ${name}: ${subject}`
          : `Email ${inbox ? "received" : "sent"}: ${subject}`,
      }
    : null;

  const notes: ApplyPlan["notes"] = [];
  const followUps: ApplyPlan["followUps"] = [];
  if (client && !contactLow && inbox) {
    for (const p of u.personalDetails) {
      notes.push({ text: p.detail });
      if (p.followUpOn) followUps.push({ title: `Follow up with ${name ?? "them"}: ${p.detail}`, dueDate: p.followUpOn });
    }
  }

  // Closing date and flags
  const flags: RaisableFlag[] = [];
  let closingDate: ApplyPlan["closingDate"] = null;
  const deal = ctx.deal;
  if (deal && inbox) {
    const dealDay = calendarDay(deal.kind === "transaction" ? deal.date : deal.expectedCloseDate);
    const fact = u.facts.find((f) => f.kind === "closing_date");
    const emailDay = fact ? calendarDay(fact.value) : null;
    if (fact && emailDay && !dealLow) {
      if (!dealDay) {
        closingDate = { action: "fill", date: emailDay, quote: fact.quote };
      } else if (dealDay !== emailDay) {
        const trusted = !!ctx.senderWorkRole && TRUSTED_WORK_ROLES.has(ctx.senderWorkRole);
        if (fact.statesChange && CLOSING_DATE_WRITERS.has(u.senderRole) && trusted) {
          closingDate = { action: "apply", date: emailDay, quote: fact.quote };
        } else {
          flags.push({ kind: "discrepancy", ...closingDateDiffFlag(dealDay, emailDay, fact.quote) });
        }
      }
    }
    for (const f of dealLow ? [] : dealDiscrepancies(deal, u.facts, u.senderRole)) {
      if (f.details.field === "price") flags.push({ kind: "discrepancy", ...f });
    }
  }

  // A guessed contact: the client logged on, or the sender linked as a work contact.
  const linkPeople = !!dealRef && !u.contact.matchedClientId && client?.kind !== "create" && inbox;
  if (notSender || (contactLow && (client || linkPeople)) || (dealLow && dealRef)) flags.push(unsureMatchFlag(ctx.subject, u.confidence));

  if (dealRef && ctx.openConditions.length > 0) {
    for (const f of u.facts) {
      if (f.kind !== "condition_fulfilled" && f.kind !== "condition_waived") continue;
      const doc = f.kind === "condition_fulfilled" ? "Fulfillment" : "Waiver";
      flags.push({
        kind: "condition_email",
        title: `Email says ${f.value.trim().replace(/\.+$/, "")}. No signed ${doc} on file yet.`,
        details: { kind: f.kind, value: f.value, quote: f.quote, openConditions: ctx.openConditions.map((c) => c.label) },
      });
    }
  }

  // Receipt
  let receipt: ApplyPlan["receipt"] = null;
  if (u.receipt) {
    let decision: "business" | "personal" | "ask" =
      ctx.vendorRule ?? (u.receipt.businessOrPersonal === "unsure" ? "ask" : u.receipt.businessOrPersonal);
    let decidedBy: "assistant" | "vendor_rule" = ctx.vendorRule ? "vendor_rule" : "assistant";
    // An automatic business expense only for a bill that came in from a
    // receipt or bill sender with no deal on it; anything else is Andrew's call.
    const automatic = inbox && !dealRef && u.senderRole === "receipt_or_bill";
    const usd = USD.test(u.receipt.quote) || USD.test(u.receipt.total);
    if (decision === "business" && (!u.receipt.categoryKey || !automatic || usd)) {
      decision = "ask";
      decidedBy = "assistant";
    }
    receipt = { decision, decidedBy };
  }

  return {
    skipAll: false,
    client,
    timeline,
    notes,
    followUps,
    closingDate,
    flags,
    fileDocuments: !!dealRef && u.documents.length > 0,
    linkPeople,
    receipt,
  };
}
