/**
 * Agent Runway alerts: events on the user's main Outlook calendar, labelled
 * with the "Agent Runway" category, with a reminder at start time so Outlook
 * on the phone pops an alert. (A separate calendar was tried first; the
 * phone's Outlook did not alert for it, 2026-12-10.)
 * Agent Runway never sends mail; an alert only prompts the user to act.
 */

import { APP_TIME_ZONE } from "@agent-runway/core/lib/local-date";
import type { OutlookCalendarEvent, OutlookEventInput } from "@/lib/microsoft/calendar-client";

export const ALERT_CATEGORY = "Agent Runway";

const GRAPH = "https://graph.microsoft.com/v1.0";
const GRAPH_TIME_ZONE = "Atlantic Standard Time";
const ALERT_LENGTH_MS = 15 * 60 * 1000;
/**
 * The phone's Outlook did not alert for reminders set at the start time on
 * "free" events (laptop did, 2026-12-10). Alerts copy a normal meeting
 * instead: the event starts this many minutes after the alert time, marked
 * busy, with the reminder this many minutes before start, so it fires at
 * the alert time. Five minutes because Outlook on Andrew's iPhone alerts 5
 * minutes before an event whatever the event's own reminder says (seen
 * 2026-12-10); with 5 the phone and the laptop both fire at the alert time.
 */
const REMINDER_LEAD_MIN = 5;
/** A Graph call that hangs is given up after this, so a run never waits on it. */
const GRAPH_TIMEOUT_MS = 15_000;

export interface AlertInput {
  at: Date;
  title: string;
  what: string;
  draftText?: string;
  textTo?: { name: string; phone: string };
  draftWebLink?: string;
  arUrl?: string;
  /**
   * Sent as the event's transactionId: Graph drops a repeated POST with the
   * same value, so a retry after a timeout never makes a second event.
   */
  transactionId?: string;
}

/**
 * The event body Graph receives; transactionId only when one was given.
 * Private, so anyone the calendar is shared with sees only "busy".
 */
export type AlertEvent = OutlookEventInput & { transactionId?: string; sensitivity: "private" };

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

export function buildAlertEvent(input: AlertInput): AlertEvent {
  const start = new Date(input.at.getTime() + REMINDER_LEAD_MIN * 60 * 1000);
  const end = new Date(start.getTime() + ALERT_LENGTH_MS);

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
    start: { dateTime: atlanticWallTime(start), timeZone: GRAPH_TIME_ZONE },
    end: { dateTime: atlanticWallTime(end), timeZone: GRAPH_TIME_ZONE },
    isReminderOn: true,
    reminderMinutesBeforeStart: REMINDER_LEAD_MIN,
    showAs: "busy",
    categories: [ALERT_CATEGORY],
    sensitivity: "private",
    ...(input.transactionId ? { transactionId: input.transactionId } : {}),
  };
}

async function graphError(label: string, res: Response): Promise<Error> {
  const text = await res.text().catch(() => "");
  const err = new Error(`${label} failed: ${res.status} ${text}`);
  (err as Error & { status: number }).status = res.status;
  return err;
}

export async function createAlert(
  accessToken: string,
  input: AlertInput
): Promise<OutlookCalendarEvent> {
  const res = await fetch(`${GRAPH}/me/events`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(buildAlertEvent(input)),
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
  if (!res.ok) throw await graphError("Outlook alert create", res);
  return (await res.json()) as OutlookCalendarEvent;
}

export async function deleteAlert(accessToken: string, eventId: string): Promise<void> {
  const res = await fetch(`${GRAPH}/me/events/${encodeURIComponent(eventId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
  if (!res.ok && res.status !== 404) throw await graphError("Outlook alert delete", res);
}
