/**
 * Showings booked through Touchbase, read from its emails (fixed layouts, no
 * AI), so the phone can tell a drive to a showing from any other drive.
 *
 * Two emails name a showing that is on:
 *   "Showing confirmation - ..."   Address: MLS: NB000000, 12 Sample Drive Saint John
 *                                  Date/Time: Sunday, 2026-01-04, 1:00 PM - 1:30 PM
 *   "Thanks for showing 12 Sample Drive on Sunday, 2026-01-04, 1:00 PM."
 * A Touchbase email whose subject says cancelled or declined, with the same
 * address and time, marks the showing cancelled. Every other Touchbase email
 * (feedback, messages, a request not confirmed yet) names no showing.
 *
 * syncBookedShowings runs in the mail job. It re-reads the last 30 days each
 * time and upserts on (user_id, match_key), so a missed run catches up and a
 * repeat changes nothing.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { atlanticDayStart, atlanticWallClock } from "@agent-runway/core/lib/local-date";

export const SHOWING_SENDER = "touchbase@telmatik.com";
const LOOK_BACK_DAYS = 30;
/** A showing whose email gives no end time. */
const DEFAULT_LENGTH_MS = 30 * 60_000;

export interface ShowingEmail {
  matchKey: string;
  address: string;
  mlsNumber: string | null;
  startsAt: string;
  endsAt: string;
  cancelled: boolean;
}

/** The instant of an Atlantic wall-clock time ("2026-01-04", "1:00 PM"), or null. */
export function atlanticInstant(day: string, clock: string): Date | null {
  const m = /^(\d{1,2}):(\d{2})\s*([ap])\.?m\.?$/i.exec(clock.trim());
  if (!m) return null;
  const hour12 = Number(m[1]);
  const minute = Number(m[2]);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = (hour12 % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  const start = atlanticDayStart(day);
  if (Number.isNaN(start.getTime())) return null;
  const at = new Date(start.getTime() + (hour * 60 + minute) * 60_000);
  // On the two clock-change days an hour count from midnight is an hour off.
  const off = hour - atlanticWallClock(at).getUTCHours();
  return off === 0 ? at : new Date(at.getTime() + (off > 12 ? off - 24 : off < -12 ? off + 24 : off) * 3_600_000);
}

/** Civic number and first street word: the two emails write the rest of an address differently. */
function addressKey(address: string): string | null {
  const m = /^(\d+[a-z]?)(?:\s*-\s*\d+)?\s+([\p{L}'.-]+)/iu.exec(address.trim());
  return m ? `${m[1]} ${m[2]}`.toLowerCase().replace(/[.']/g, "") : null;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** The showing a Touchbase email is about, or null when it names none. Pure. */
export function parseShowingEmail(subject: string | null, body: string | null): ShowingEmail | null {
  const s = subject ?? "";
  const text = (body ?? "").replace(/\r/g, "");
  const cancelled = /\b(cancel+ed|cancel+ation|declined|refused)\b/i.test(s);

  const line = /^Address:[ \t]*(?:MLS:?[ \t]*([A-Z]{0,3}\d{4,}),[ \t]*)?(.+)$/im.exec(text);
  const when = /^Date\/Time:[ \t]*(?:\p{L}+,?[ \t]*)?(\d{4}-\d{2}-\d{2}),?[ \t]*(\d{1,2}:\d{2}[ \t]*[ap]\.?m\.?)(?:[ \t]*-[ \t]*(\d{1,2}:\d{2}[ \t]*[ap]\.?m\.?))?/imu.exec(text);
  const thanks = /\bfor showing[ \t]+(.+?)[ \t]+on[ \t]+(?:\p{L}+,?[ \t]*)?(\d{4}-\d{2}-\d{2}),?[ \t]*(\d{1,2}:\d{2}[ \t]*[ap]\.?m)/iu.exec(text);

  let address: string;
  let mls: string | null = null;
  let day: string;
  let from: string;
  let to: string | undefined;
  if (line && when && (cancelled || /showing confirmation/i.test(s))) {
    address = clean(line[2]);
    mls = line[1]?.toUpperCase() ?? null;
    [, day, from, to] = when;
  } else if (thanks) {
    address = clean(thanks[1]);
    [, , day, from] = thanks;
  } else return null;

  const key = addressKey(address);
  const start = atlanticInstant(day, from);
  if (!key || !start) return null;
  const end = to ? atlanticInstant(day, to) : null;
  const ends = end && end.getTime() >= start.getTime() ? end : new Date(start.getTime() + DEFAULT_LENGTH_MS);
  return {
    matchKey: `${key} ${start.toISOString()}`,
    address: address.slice(0, 200),
    mlsNumber: mls,
    startsAt: start.toISOString(),
    endsAt: ends.toISOString(),
    cancelled,
  };
}

interface MailRow { id: string; user_id: string; subject: string | null; body_text: string | null }

/** The rows to save, one per showing. Mail is oldest first: a later cancellation wins. Pure. */
export function showingRows(mail: readonly MailRow[]): Array<Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown> & { mls_number: string | null }>();
  for (const m of mail) {
    const s = parseShowingEmail(m.subject, m.body_text);
    if (!s) continue;
    const key = `${m.user_id} ${s.matchKey}`;
    const prior = rows.get(key);
    if (prior) {
      // The confirmation has the full address, MLS number and end time. The latest confirmation or cancellation counts.
      if (s.cancelled || s.mlsNumber) prior.cancelled = s.cancelled;
      if (!prior.mls_number && s.mlsNumber) {
        Object.assign(prior, { address: s.address, mls_number: s.mlsNumber, ends_at: s.endsAt, mail_message_id: m.id });
      }
      continue;
    }
    rows.set(key, {
      user_id: m.user_id,
      match_key: s.matchKey,
      mail_message_id: m.id,
      address: s.address,
      mls_number: s.mlsNumber,
      starts_at: s.startsAt,
      ends_at: s.endsAt,
      cancelled: s.cancelled,
    });
  }
  return [...rows.values()];
}

/** Reads the last 30 days of Touchbase mail and saves each showing. Returns how many are on file from it. */
export async function syncBookedShowings(admin: SupabaseClient, now: Date = new Date()): Promise<number> {
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * 86_400_000).toISOString();
  const { data, error } = await admin
    .from("mail_messages")
    .select("id, user_id, subject, body_text")
    .eq("from_address", SHOWING_SENDER)
    .eq("folder", "inbox")
    .gte("received_at", since)
    .order("received_at", { ascending: true })
    .limit(500);
  if (error) throw new Error(`mail_messages showings: ${error.message}`);
  const rows = showingRows((data ?? []) as MailRow[]);
  if (rows.length === 0) return 0;
  const { error: saveError } = await admin.from("booked_showings").upsert(rows, { onConflict: "user_id,match_key" });
  if (saveError) throw new Error(`booked_showings: ${saveError.message}`);
  return rows.length;
}

/** The showing in an email, as the phone takes it with the notice's push. Null when there is none. */
export async function showingForMail(
  admin: SupabaseClient,
  userId: string,
  mailMessageId: string,
): Promise<{ id: string; address: string; startsAt: string; endsAt: string } | null> {
  const { data, error } = await admin
    .from("booked_showings")
    .select("id, address, starts_at, ends_at")
    .eq("user_id", userId)
    .eq("mail_message_id", mailMessageId)
    .eq("cancelled", false)
    .maybeSingle();
  if (error || !data) return null;
  return { id: data.id, address: data.address, startsAt: data.starts_at, endsAt: data.ends_at };
}
