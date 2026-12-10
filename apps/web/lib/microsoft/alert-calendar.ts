/**
 * "Agent Runway" alert calendar: a dedicated Outlook calendar whose events
 * carry a reminder at start time, so Outlook on the phone pops an alert.
 * Agent Runway never sends mail; an alert only prompts the user to act.
 */

import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import type { OutlookCalendarEvent, OutlookEventInput } from "@/lib/microsoft/calendar-client";

export const ALERT_CALENDAR_NAME = "Agent Runway";

const GRAPH = "https://graph.microsoft.com/v1.0";
const GRAPH_TIME_ZONE = "Atlantic Standard Time";
const ALERT_LENGTH_MS = 15 * 60 * 1000;

export interface AlertInput {
  at: Date;
  title: string;
  what: string;
  draftText?: string;
  textTo?: { name: string; phone: string };
  draftWebLink?: string;
  arUrl?: string;
}

/** North American numbers to +1XXXXXXXXXX; null when not 10 or 11 digits. */
export function toE164(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

export function smsLink(phone: string, body: string): string | null {
  const e164 = toE164(phone);
  if (!e164) return null;
  return `sms:${e164}&body=${encodeURIComponent(body)}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Wall-clock time in Atlantic, as Graph expects with a named time zone. */
function atlanticWallTime(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

export function buildAlertEvent(input: AlertInput): OutlookEventInput {
  const end = new Date(input.at.getTime() + ALERT_LENGTH_MS);

  const html: string[] = [`<p>${escapeHtml(input.what)}</p>`];
  if (input.draftText) {
    html.push(`<blockquote>${escapeHtml(input.draftText).replace(/\n/g, "<br>")}</blockquote>`);
  }
  if (input.textTo) {
    const link = smsLink(input.textTo.phone, input.draftText ?? "");
    if (link) {
      html.push(`<p><a href="${escapeHtml(link)}">Text ${escapeHtml(input.textTo.name)}</a></p>`);
    }
  }
  if (input.draftWebLink) {
    html.push(`<p><a href="${escapeHtml(input.draftWebLink)}">Open the draft in Outlook</a></p>`);
  }
  if (input.arUrl) {
    html.push(`<p><a href="${escapeHtml(input.arUrl)}">Open in Agent Runway</a></p>`);
  }

  return {
    subject: input.title,
    body: { contentType: "html", content: html.join("") },
    start: { dateTime: atlanticWallTime(input.at), timeZone: GRAPH_TIME_ZONE },
    end: { dateTime: atlanticWallTime(end), timeZone: GRAPH_TIME_ZONE },
    isReminderOn: true,
    reminderMinutesBeforeStart: 0,
    showAs: "free",
  };
}

async function graphError(label: string, res: Response): Promise<Error> {
  const text = await res.text().catch(() => "");
  const err = new Error(`${label} failed: ${res.status} ${text}`);
  (err as Error & { status: number }).status = res.status;
  return err;
}

/**
 * Finds the "Agent Runway" calendar or creates it. With a stored id, checks
 * that calendar first (404 falls back to the list). The list is paged so a
 * calendar past the first page is still found, not duplicated.
 */
export async function ensureAlertCalendar(
  accessToken: string,
  knownId?: string | null
): Promise<string> {
  const headers = { Authorization: `Bearer ${accessToken}` };

  if (knownId) {
    const known = await fetch(`${GRAPH}/me/calendars/${encodeURIComponent(knownId)}?$select=id,name`, { headers });
    if (known.ok) return knownId;
    if (known.status !== 404) throw await graphError("Outlook calendar lookup", known);
  }

  const wanted = ALERT_CALENDAR_NAME.toLowerCase();
  let url: string | undefined = `${GRAPH}/me/calendars?$select=id,name&$top=100`;
  while (url) {
    const list: Response = await fetch(url, { headers });
    if (!list.ok) throw await graphError("Outlook calendar list", list);
    const json = (await list.json()) as {
      value?: Array<{ id: string; name?: string }>;
      "@odata.nextLink"?: string;
    };
    const found = (json.value ?? []).find((c) => (c.name ?? "").toLowerCase() === wanted);
    if (found) return found.id;
    url = json["@odata.nextLink"];
  }

  const created = await fetch(`${GRAPH}/me/calendars`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ name: ALERT_CALENDAR_NAME }),
  });
  if (!created.ok) throw await graphError("Outlook calendar create", created);
  return ((await created.json()) as { id: string }).id;
}

export async function createAlert(
  accessToken: string,
  calendarId: string,
  input: AlertInput
): Promise<OutlookCalendarEvent> {
  const res = await fetch(`${GRAPH}/me/calendars/${encodeURIComponent(calendarId)}/events`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(buildAlertEvent(input)),
  });
  if (!res.ok) throw await graphError("Outlook alert create", res);
  return (await res.json()) as OutlookCalendarEvent;
}

export async function deleteAlert(
  accessToken: string,
  calendarId: string,
  eventId: string
): Promise<void> {
  const res = await fetch(
    `${GRAPH}/me/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok && res.status !== 404) throw await graphError("Outlook alert delete", res);
}
