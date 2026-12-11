/**
 * Flags the email assistant raises for a deal file: a price or closing date in
 * the mail that differs from the deal, and a signing notice whose signed copy
 * is only reachable through a link. Flags only; nothing on the deal changes.
 * The pure checks come first, then raiseFlags, which writes assistant_flags
 * (once per deal file, kind and title, whichever email raised it first) and
 * records each new row in the ledger.
 *
 * Only a lawyer, a brokerage admin or a lender speaks for the deal's price
 * and closing date. Offers and counter-offers from agents and clients carry
 * other prices and dates on purpose, so their facts are never compared.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordAssistantWrites, type AssistantWrite } from "./assistant-writes";
import type { MailUnderstanding } from "./understanding";

type DealForCompare =
  | { kind: "transaction"; date: string | null; salePrice: number | null }
  | { kind: "pipeline"; expectedCloseDate: string | null; estimatedPrice: number | null };

export type DiscrepancyFlag = {
  title: string;
  details: { field: string; inAgentRunway: string | null; inEmail: string; quote: string };
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PRICE_TOLERANCE = 1;

/** The YYYY-MM-DD at the start of a value, or null. */
export function calendarDay(value: string | null): string | null {
  const m = value?.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** "2026-03-23" -> "23 Mar 2026", built from the parts so no zone shifts the day. */
export function dayLabel(day: string): string {
  const [y, m, d] = day.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** Senders whose price and closing date are compared with the deal. */
export const AUTHORITATIVE_SENDERS: ReadonlySet<MailUnderstanding["senderRole"]> = new Set([
  "lawyer",
  "brokerage_admin",
  "lender",
]);

const SUFFIX: Record<string, number> = { k: 1_000, m: 1_000_000 };

/**
 * "$360,000" -> 360000, "$360k" -> 360000, "$1.2M" -> 1200000. Null when the
 * amount is followed by a word ("1.2 million", "360 thousand") or the text
 * holds more than one number ("2 offers at $360,000"): too loose to compare.
 */
function parsePrice(value: string): number | null {
  const amounts = [...value.matchAll(/\d[\d,]*(?:\.\d+)?/g)];
  if (amounts.length !== 1) return null;
  const m = amounts[0]!;
  let rest = value.slice(m.index! + m[0].length);
  let factor = 1;
  const suffix = rest.match(/^\s*([kKmM])(?![A-Za-z])/);
  if (suffix) {
    factor = SUFFIX[suffix[1]!.toLowerCase()]!;
    rest = rest.slice(suffix[0].length);
  }
  if (/^\s*[A-Za-z]/.test(rest)) return null;
  const n = Number(m[0].replace(/,/g, "")) * factor;
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function moneyLabel(n: number): string {
  return `$${n.toLocaleString("en-CA", { maximumFractionDigits: 2 })}`;
}

/** The flag for a closing date in the mail that differs from the deal's. Both days are YYYY-MM-DD. */
export function closingDateDiffFlag(dealDay: string, emailDay: string, quote: string): DiscrepancyFlag {
  return {
    title: `Closing date differs: Agent Runway has ${dayLabel(dealDay)}, the email says ${dayLabel(emailDay)}`,
    details: { field: "closing_date", inAgentRunway: dayLabel(dealDay), inEmail: dayLabel(emailDay), quote },
  };
}

export function dealDiscrepancies(
  deal: DealForCompare,
  facts: MailUnderstanding["facts"],
  senderRole: MailUnderstanding["senderRole"],
): DiscrepancyFlag[] {
  if (!AUTHORITATIVE_SENDERS.has(senderRole)) return [];
  const dealDay = calendarDay(deal.kind === "transaction" ? deal.date : deal.expectedCloseDate);
  const dealPrice = deal.kind === "transaction" ? deal.salePrice : deal.estimatedPrice;
  const out: DiscrepancyFlag[] = [];

  if (dealDay) {
    for (const f of facts) {
      if (f.kind !== "closing_date") continue;
      const day = calendarDay(f.value);
      if (!day || day === dealDay) continue;
      out.push(closingDateDiffFlag(dealDay, day, f.quote));
      break;
    }
  }

  if (dealPrice != null) {
    for (const f of facts) {
      if (f.kind !== "price") continue;
      const price = parsePrice(f.value);
      if (price == null || Math.abs(price - dealPrice) <= PRICE_TOLERANCE) continue;
      out.push({
        title: `Price differs: Agent Runway has ${moneyLabel(dealPrice)}, the email says ${moneyLabel(price)}`,
        details: { field: "price", inAgentRunway: moneyLabel(dealPrice), inEmail: moneyLabel(price), quote: f.quote },
      });
      break;
    }
  }
  return out;
}

/** The deal document type a signing notice's document name stands for, or null. */
export function signingDocType(documentName: string): string | null {
  const n = documentName.toLowerCase();
  if (n.includes("listing agreement")) return "listing_agreement";
  if (n.includes("purchase and sale") || /\baps\b/.test(n)) return "aps";
  if (n.includes("dual agency")) return "dual_agency_agreement";
  if (n.includes("buyer agency")) return "buyer_agency_agreement";
  if (n.includes("sales record") || n.includes("trade record")) return "sales_record_sheet";
  if (n.includes("waiver") || n.includes("fulfillment") || n.includes("fulfilment")) return "fulfillment_waiver";
  if (n.includes("amendment")) return "amendment";
  if (n.includes("disclosure")) return "rpds";
  if (n.includes("working with a realtor")) return "working_with_realtor";
  if (n.includes("offer")) return "offer";
  return null;
}

export function signingFlag(
  u: MailUnderstanding,
  filedCount: number,
): { title: string; details: { documentName: string; signedBy: string[] } } | null {
  const n = u.signingNotice;
  if (!n || filedCount > 0) return null;
  return {
    title: `Signed copy of ${n.documentName} is only available through the link in the email`,
    details: { documentName: n.documentName, signedBy: n.signedBy },
  };
}

export type RaisableFlag = {
  kind: "discrepancy" | "signing_link" | "unsure_match" | "condition_email";
  title: string;
  details: Record<string, unknown>;
};

const flagKey = (kind: string, title: string) => `${kind}\u0000${title}`;

/**
 * Inserts the flags, records the new rows, returns how many were new. A flag
 * the deal file already has with the same kind and title (open or dismissed,
 * from any email) is skipped, so the same difference is raised once. With no
 * deal file (an unsure match on an email with no deal), the check is the same
 * kind and title raised from this email with no deal file. Never throws.
 */
export async function raiseFlags(
  deps: { admin: SupabaseClient },
  input: { userId: string; dealFileId: string | null; mailMessageId: string; messageGraphId: string; flags: RaisableFlag[] },
): Promise<number> {
  if (input.flags.length === 0) return 0;
  try {
    const lookup = deps.admin.from("assistant_flags").select("kind, title").eq("user_id", input.userId);
    const scoped =
      input.dealFileId === null
        ? lookup.is("deal_file_id", null).eq("mail_message_id", input.mailMessageId)
        : lookup.eq("deal_file_id", input.dealFileId);
    const { data: existing, error: readError } = await scoped.in("kind", [...new Set(input.flags.map((f) => f.kind))]);
    if (readError) {
      console.warn("[deal-flags] lookup failed:", readError.code ?? "", readError.message);
      return 0;
    }
    const taken = new Set(((existing ?? []) as { kind: string; title: string }[]).map((r) => flagKey(r.kind, r.title)));
    const fresh = input.flags.filter((f) => {
      const k = flagKey(f.kind, f.title);
      if (taken.has(k)) return false;
      taken.add(k);
      return true;
    });
    if (fresh.length === 0) return 0;
    const rows = fresh.map((f) => ({
      user_id: input.userId,
      kind: f.kind,
      deal_file_id: input.dealFileId,
      mail_message_id: input.mailMessageId,
      title: f.title,
      details: f.details,
    }));
    const { data, error } = await deps.admin
      .from("assistant_flags")
      .upsert(rows, { onConflict: "user_id,kind,mail_message_id,title", ignoreDuplicates: true })
      .select();
    if (error) {
      console.warn("[deal-flags] insert failed:", error.code ?? "", error.message);
      return 0;
    }
    const inserted = (data ?? []) as Array<Record<string, unknown> & { id: string }>;
    const writes: AssistantWrite[] = inserted.map((r) => ({
      table: "assistant_flags",
      rowId: r.id,
      action: "insert",
      before: null,
      after: r,
    }));
    await recordAssistantWrites(deps.admin, input.userId, input.messageGraphId, "flags", writes);
    return inserted.length;
  } catch (err) {
    console.warn("[deal-flags] raiseFlags threw:", err instanceof Error ? err.name : "unknown");
    return 0;
  }
}
