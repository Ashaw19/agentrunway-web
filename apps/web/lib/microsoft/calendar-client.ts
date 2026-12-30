/**
 * Microsoft Outlook Calendar API client — list, create, update, and delete events.
 *
 * Uses the Microsoft Graph API v1.0 with the authenticated user's access token.
 * Mirrors the Google Calendar client pattern for consistency.
 */

const GRAPH_EVENTS_BASE = "https://graph.microsoft.com/v1.0/me/events";
const GRAPH_CALENDAR_VIEW = "https://graph.microsoft.com/v1.0/me/calendarView";

// ── Types ──────────────────────────────────────────────────────────────────────

export interface OutlookDateTime {
  dateTime: string; // ISO 8601 without timezone offset (e.g. "2026-04-15T10:00:00")
  timeZone: string; // IANA timezone (e.g. "America/Toronto")
}

export interface OutlookCalendarEvent {
  id: string;
  subject?: string;
  bodyPreview?: string;
  body?: { contentType: string; content: string };
  location?: { displayName?: string };
  start: OutlookDateTime;
  end: OutlookDateTime;
  isAllDay?: boolean;
  isCancelled?: boolean;
  lastModifiedDateTime?: string; // ISO 8601
  webLink?: string;
}

export interface OutlookListResponse {
  value: OutlookCalendarEvent[];
  "@odata.nextLink"?: string;
}

export interface OutlookEventInput {
  subject: string;
  body?: { contentType: "HTML" | "Text" | "html" | "text"; content: string };
  location?: { displayName: string };
  start: OutlookDateTime;
  end: OutlookDateTime;
  isAllDay?: boolean;
  reminderMinutesBeforeStart?: number;
  isReminderOn?: boolean;
  showAs?: "free" | "tentative" | "busy" | "oof" | "workingElsewhere" | "unknown";
  categories?: string[];
}

// ── List / Sync ────────────────────────────────────────────────────────────────

/**
 * Every event in a date window, repeating events as their single occurrences,
 * with times in UTC. Plain calendarView, not its delta query: delta rejects
 * $top and $select (400 ErrorInvalidUrlQuery) and leaves the title off
 * occurrences.
 */
export async function listCalendarWindow(
  accessToken: string,
  window: { startDateTime: string; endDateTime: string }, // ISO 8601
): Promise<OutlookCalendarEvent[]> {
  const first = new URL(GRAPH_CALENDAR_VIEW);
  first.searchParams.set("startDateTime", window.startDateTime);
  first.searchParams.set("endDateTime", window.endDateTime);
  first.searchParams.set("$top", "100");
  first.searchParams.set("$select", "id,subject,bodyPreview,location,start,end,isAllDay,isCancelled,lastModifiedDateTime,webLink");

  const events: OutlookCalendarEvent[] = [];
  let url: string | undefined = first.toString();
  while (url) {
    const res: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Prefer: 'outlook.timezone="UTC"' },
    });
    if (!res.ok) {
      throw new Error(`Outlook calendar list failed: ${res.status} — ${await res.text()}`);
    }
    const page = (await res.json()) as OutlookListResponse;
    events.push(...(page.value ?? []));
    url = page["@odata.nextLink"];
  }
  return events;
}

// ── Create ─────────────────────────────────────────────────────────────────────

/**
 * Create a new event on the user's Outlook calendar.
 * Returns the created event (including its Outlook-assigned ID).
 */
export async function createEvent(
  accessToken: string,
  event: OutlookEventInput
): Promise<OutlookCalendarEvent> {
  const res = await fetch(GRAPH_EVENTS_BASE, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(event),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Outlook calendar create failed: ${res.status} — ${errText}`);
  }

  return (await res.json()) as OutlookCalendarEvent;
}

// ── Update ─────────────────────────────────────────────────────────────────────

/**
 * Update an existing event by its Outlook event ID.
 * Uses PATCH for partial updates.
 */
export async function updateEvent(
  accessToken: string,
  eventId: string,
  updates: Partial<OutlookEventInput>
): Promise<OutlookCalendarEvent> {
  const res = await fetch(`${GRAPH_EVENTS_BASE}/${encodeURIComponent(eventId)}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(updates),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Outlook calendar update failed: ${res.status} — ${errText}`);
  }

  return (await res.json()) as OutlookCalendarEvent;
}

// ── Delete ─────────────────────────────────────────────────────────────────────

/**
 * Delete an event by its Outlook event ID.
 */
export async function deleteEvent(
  accessToken: string,
  eventId: string
): Promise<void> {
  const res = await fetch(`${GRAPH_EVENTS_BASE}/${encodeURIComponent(eventId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  // 204 = success, 404 = already deleted (both OK)
  if (!res.ok && res.status !== 404) {
    const errText = await res.text();
    throw new Error(`Outlook calendar delete failed: ${res.status} — ${errText}`);
  }
}
