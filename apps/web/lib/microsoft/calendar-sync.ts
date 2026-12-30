/**
 * Outlook calendar sync, both ways, for one user. Used by the nightly cron
 * (/api/cron/calendar-sync) and by POST /api/microsoft/calendar/sync.
 *
 * Every run reads the whole window (7 days back, 90 ahead) from calendarView.
 * It used the delta query until 2026-12-30: that rejects $top and $select
 * with a 400, so no run ever read an event, and it returns the occurrences of
 * a repeating event without a title.
 *
 * Server only. Never log event titles, descriptions or tokens.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getValidMicrosoftToken, type MicrosoftConnection } from "@/lib/microsoft/token-manager";
import {
  createEvent,
  listCalendarWindow,
  type OutlookCalendarEvent,
  type OutlookDateTime,
} from "@/lib/microsoft/calendar-client";

const DAY = 86_400_000;
export const SYNC_DAYS_BACK = 7;
export const SYNC_DAYS_AHEAD = 90;

export interface OutlookSyncResult {
  /** Outlook events saved in Agent Runway. */
  pulled: number;
  /** Agent Runway events created in Outlook. */
  pushed: number;
  /** Events gone from Outlook, marked deleted here. */
  removed: number;
  errors: number;
}

/** Times are asked for in UTC (calendar-client), so the value only needs its "Z". */
export function outlookUtcISO(value: OutlookDateTime, allDay: boolean): string {
  if (allDay) return `${value.dateTime.slice(0, 10)}T00:00:00Z`;
  if (value.timeZone && !/^(Etc\/)?UTC$/i.test(value.timeZone)) {
    throw new Error(`Outlook returned a time in ${value.timeZone}, not UTC`);
  }
  return `${value.dateTime.replace(/\.\d+$/, "").replace(/Z$/, "")}Z`;
}

/** The columns an Outlook event fills in, whichever side it was made on. */
function eventFields(ev: OutlookCalendarEvent, nowISO: string) {
  return {
    title: ev.subject || "(No title)",
    description: ev.bodyPreview || null,
    location: ev.location?.displayName || null,
    start_at: outlookUtcISO(ev.start, ev.isAllDay ?? false),
    end_at: outlookUtcISO(ev.end, ev.isAllDay ?? false),
    all_day: ev.isAllDay ?? false,
    google_updated: ev.lastModifiedDateTime ?? null, // the column holds the provider's own "updated" time
    synced_at: nowISO,
    updated_at: nowISO,
    sync_status: "synced",
  };
}

function fail(step: string, error: { code?: string; message: string }): never {
  throw new Error(`${step}: ${error.code ?? ""} ${error.message}`.trim());
}

/** Throws when Outlook can't be read or the events can't be saved. */
export async function syncOutlookCalendar(
  db: SupabaseClient,
  userId: string,
  conn: MicrosoftConnection,
  now: Date = new Date(),
): Promise<OutlookSyncResult> {
  const nowISO = now.toISOString();

  const token = await getValidMicrosoftToken(conn);
  if (token.refreshed) {
    const { error } = await db
      .from("email_connections")
      .update({
        access_token_enc: token.newAccessTokenEnc!,
        expires_at: token.newExpiresAt!.toISOString(),
        updated_at: nowISO,
        ...(token.newRefreshTokenEnc ? { refresh_token_enc: token.newRefreshTokenEnc } : {}),
      })
      .eq("id", conn.id);
    if (error) fail("Saving the refreshed Microsoft token failed", error);
  }

  // ── Outlook → Agent Runway ───────────────────────────────────────────────
  const from = new Date(now.getTime() - SYNC_DAYS_BACK * DAY).toISOString();
  const to = new Date(now.getTime() + SYNC_DAYS_AHEAD * DAY).toISOString();
  const listed = await listCalendarWindow(token.accessToken, { startDateTime: from, endDateTime: to });
  // One entry per id: a repeated id would make the batch upsert fail.
  const live = new Map(listed.filter((e) => e.id && !e.isCancelled).map((e) => [e.id, e]));

  const { data: known, error: knownError } = await db
    .from("calendar_events")
    .select("id, source, outlook_event_id")
    .eq("user_id", userId)
    .not("outlook_event_id", "is", null)
    .neq("sync_status", "deleted")
    .lt("start_at", to)
    .gt("end_at", from);
  if (knownError) fail("Reading saved events failed", knownError);

  // An event made here keeps its source; Outlook's changes to it still land.
  const ownRows = new Map(
    (known ?? []).filter((r) => r.source === "agent_runway").map((r) => [r.outlook_event_id as string, r.id as string]),
  );
  const incoming = [...live.values()].filter((e) => !ownRows.has(e.id));
  if (incoming.length > 0) {
    const { error } = await db.from("calendar_events").upsert(
      incoming.map((e) => ({
        user_id: userId,
        outlook_event_id: e.id,
        source: "outlook",
        source_type: "personal",
        ...eventFields(e, nowISO),
      })),
      { onConflict: "user_id,outlook_event_id" },
    );
    if (error) fail("Saving Outlook events failed", error);
  }

  let errors = 0;
  for (const [outlookId, id] of ownRows) {
    const ev = live.get(outlookId);
    if (!ev) continue;
    const { error } = await db.from("calendar_events").update(eventFields(ev, nowISO)).eq("id", id);
    if (error) {
      console.error(`[outlook-calendar-sync] Update of ${id} failed:`, error.code ?? "", error.message);
      errors++;
    }
  }

  const goneIds = (known ?? []).filter((r) => !live.has(r.outlook_event_id as string)).map((r) => r.id as string);
  if (goneIds.length > 0) {
    const { error } = await db
      .from("calendar_events")
      .update({ sync_status: "deleted", updated_at: nowISO })
      .in("id", goneIds);
    if (error) fail("Marking removed events failed", error);
  }

  // ── Agent Runway → Outlook ───────────────────────────────────────────────
  const { data: pending, error: pendingError } = await db
    .from("calendar_events")
    .select("id, title, description, location, start_at, end_at, all_day")
    .eq("user_id", userId)
    .eq("source", "agent_runway")
    .is("outlook_event_id", null)
    .in("sync_status", ["pending", "synced"]);
  if (pendingError) fail("Reading events to send to Outlook failed", pendingError);

  let pushed = 0;
  for (const row of pending ?? []) {
    try {
      const at = (iso: string) => ({
        dateTime: row.all_day ? `${iso.slice(0, 10)}T00:00:00` : new Date(iso).toISOString().slice(0, 19),
        timeZone: "UTC",
      });
      const created = await createEvent(token.accessToken, {
        subject: row.title,
        body: row.description ? { contentType: "Text", content: row.description } : undefined,
        location: row.location ? { displayName: row.location } : undefined,
        start: at(row.start_at),
        end: at(row.end_at),
        isAllDay: row.all_day ?? false,
      });
      const { error } = await db
        .from("calendar_events")
        .update({ outlook_event_id: created.id, synced_at: nowISO, sync_status: "synced" })
        .eq("id", row.id);
      if (error) fail("Saving the Outlook id failed", error);
      pushed++;
    } catch (err) {
      console.error(`[outlook-calendar-sync] Push of ${row.id} failed:`, err instanceof Error ? err.message : err);
      errors++;
    }
  }

  const { error: stampError } = await db
    .from("email_connections")
    .update({ calendar_sync_token: null, last_calendar_sync: nowISO, updated_at: nowISO })
    .eq("id", conn.id);
  if (stampError) fail("Saving the sync time failed", stampError);

  return { pulled: incoming.length, pushed, removed: goneIds.length, errors };
}
