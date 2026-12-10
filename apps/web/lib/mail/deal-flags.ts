/**
 * Flags the email assistant raises for a deal file: a price or closing date in
 * the mail that differs from the deal, and a signing notice whose signed copy
 * is only reachable through a link. Flags only; nothing on the deal changes.
 * The pure checks come first, then raiseFlags, which writes assistant_flags
 * (once per message and title) and records each new row in the ledger.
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
function calendarDay(value: string | null): string | null {
  const m = value?.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** "2026-03-23" -> "23 Mar 2026", built from the parts so no zone shifts the day. */
function dayLabel(day: string): string {
  const [y, m, d] = day.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

function parsePrice(value: string): number | null {
  const cleaned = value.replace(/[^0-9.]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function moneyLabel(n: number): string {
  return `$${n.toLocaleString("en-CA", { maximumFractionDigits: 2 })}`;
}

export function dealDiscrepancies(
  deal: DealForCompare,
  facts: MailUnderstanding["facts"],
  // Kept for the caller's signature; the checks compare against the deal only.
  _emailDate: string,
): DiscrepancyFlag[] {
  const dealDay = calendarDay(deal.kind === "transaction" ? deal.date : deal.expectedCloseDate);
  const dealPrice = deal.kind === "transaction" ? deal.salePrice : deal.estimatedPrice;
  const out: DiscrepancyFlag[] = [];

  if (dealDay) {
    for (const f of facts) {
      if (f.kind !== "closing_date") continue;
      const day = calendarDay(f.value);
      if (!day || day === dealDay) continue;
      out.push({
        title: `Closing date differs: Agent Runway has ${dayLabel(dealDay)}, the email says ${dayLabel(day)}`,
        details: { field: "closing_date", inAgentRunway: dayLabel(dealDay), inEmail: dayLabel(day), quote: f.quote },
      });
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
  kind: "discrepancy" | "signing_link" | "unsure_match";
  title: string;
  details: Record<string, unknown>;
};

/** Inserts the flags (a repeat is ignored), records the new rows, returns how many were new. Never throws. */
export async function raiseFlags(
  deps: { admin: SupabaseClient },
  input: { userId: string; dealFileId: string; mailMessageId: string; messageGraphId: string; flags: RaisableFlag[] },
): Promise<number> {
  if (input.flags.length === 0) return 0;
  try {
    const rows = input.flags.map((f) => ({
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
