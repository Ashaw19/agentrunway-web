/**
 * Notice-only senders: automatic systems whose emails never get a reply
 * (Touchbase books showings for other agents). Andrew only wants to know one
 * came in, so such an email is never skipped, never drafted or alerted as a
 * reply, never makes a client or work contact from its address, and gets one
 * "notice" phone alert (drafts-alerts.ts). Pure, no I/O.
 */

/** Address (lowercase) to the name used in the alert. */
export const NOTICE_ONLY_SENDERS: ReadonlyMap<string, string> = new Map([["touchbase@telmatik.com", "Touchbase"]]);

const norm = (a: string | null | undefined): string => (a ?? "").trim().toLowerCase();

export function isNoticeOnlySender(address: string | null | undefined): boolean {
  const a = norm(address);
  return !!a && NOTICE_ONLY_SENDERS.has(a);
}

/** The service's name for the alert ("Touchbase"), or null for any other sender. */
export function noticeSenderLabel(address: string | null | undefined): string | null {
  return NOTICE_ONLY_SENDERS.get(norm(address)) ?? null;
}
