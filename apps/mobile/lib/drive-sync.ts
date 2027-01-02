/**
 * Sends the drives the phone noticed to the server, and brings back what
 * changed there (a showing booked by email, a drive answered in Flight Crew).
 * No React and no Supabase import: stores/drives-store.ts passes both in, so
 * the tests can too.
 *
 * Every step can be repeated. A drive leaves the phone only once the server
 * has its answer, so nothing is lost without a connection.
 */
import {
  answerDrive,
  loadBookedShowings,
  loadWaitingDrives,
  reopenDrive,
  saveDrive,
  SHOWING_PURPOSE,
  type DetectedDrive,
  type DriveOutcome,
} from "@agent-runway/core/lib/drive-writers";
import type DriveTrackerModule from "../modules/drive-tracker";
import type { PhoneDrive } from "../modules/drive-tracker";

import { MILEAGE_TRIP_PURPOSES } from "@agent-runway/core/lib/vehicle-logbook-writes";

type Db = Parameters<typeof saveDrive>[0];
export type Tracker = Pick<NonNullable<typeof DriveTrackerModule>, "getDrives" | "setBookings" | "setSynced" | "remove">;

/** A showing the phone logged stays on the Mileage screen this long, with its "Not a showing" button. */
export const SHOWING_KEPT_MS = 2 * 86_400_000;
/** How long an answer waits for the addresses before it is sent without them. */
const PLACES_WAIT_MS = 2 * 86_400_000;

/** One row on the Mileage screen. */
export interface DriveRow {
  id: string;
  startedAt: string;
  endedAt: string;
  km: number;
  fromPlace: string | null;
  toPlace: string | null;
  /** Logged by itself as a showing at this address. */
  showing: string | null;
}

export interface SyncResult {
  /** Something couldn't be sent: try again later. */
  failed: boolean;
  /** A trip was logged or taken out of the log. */
  logged: boolean;
}

async function save(db: Db, userId: string, d: PhoneDrive): Promise<DriveOutcome> {
  const isPrivate = d.answer === "personal" || d.answer === "not_my_car";
  return saveDrive(db, userId, {
    id: d.id,
    startedAt: new Date(d.startedAt).toISOString(),
    endedAt: new Date(d.endedAt).toISOString(),
    km: d.km,
    fromPlace: isPrivate ? null : d.fromPlace,
    toPlace: isPrivate ? null : d.toPlace,
  });
}

/** An answer's words: a quick pick is the trip's purpose, "Client meeting, who" both, anything else its description. */
export function whatFor(text: string | null): { purpose?: string; description?: string } {
  if (!text) return {};
  const pick = MILEAGE_TRIP_PURPOSES.find((p) => text === p || text.startsWith(`${p}, `));
  if (!pick) return { description: text };
  return text === pick ? { purpose: pick } : { purpose: pick, description: text };
}

/**
 * What the last logged trip to each of these places was for, so a regular
 * destination is one obvious tap. Only what is in the mileage log.
 */
export async function lastPurposes(db: Db, userId: string, places: readonly (string | null)[]): Promise<Record<string, string>> {
  const wanted = [...new Set(places.filter((p): p is string => !!p))];
  if (!wanted.length) return {};
  const { data, error } = await db
    .from("mileage_logs")
    .select("to_location, purpose, trip_date")
    .eq("user_id", userId)
    .in("to_location", wanted)
    .order("trip_date", { ascending: false })
    .limit(100);
  if (error) return {};
  const found: Record<string, string> = {};
  for (const r of (data ?? []) as Array<{ to_location: string; purpose: string | null }>) {
    if (r.purpose?.trim() && !found[r.to_location]) found[r.to_location] = r.purpose.trim();
  }
  return found;
}

/** Sends one drive as it stands on the phone. True when the server has it. */
async function sendDrive(db: Db, userId: string, tracker: Tracker, d: PhoneDrive, now: number, out: SyncResult): Promise<boolean> {
  // The addresses go in the mileage log, so a drive waits for them a while.
  if (!d.placesDone && d.answer !== "personal" && d.answer !== "not_my_car" && now - d.endedAt < PLACES_WAIT_MS) return true;
  if (d.synced === "none" && !(await save(db, userId, d)).ok) return false;

  if (d.answer) {
    if (d.synced === "business") {
      // Logged as a showing, then answered otherwise.
      const reopened = await reopenDrive(db, userId, d.id);
      if (!reopened.ok && !reopened.missing) return false;
      await tracker.setSynced(d.id, "waiting");
      out.logged = true;
    }
    const done = await answerDrive(db, userId, { driveId: d.id, answer: d.answer, ...whatFor(d.answerText) });
    // Gone, or answered somewhere else first: that answer stands.
    if (!done.ok && !done.missing && !/already answered/.test(done.message)) return false;
    if (done.ok && d.answer === "business") out.logged = true;
    await tracker.remove(d.id);
    return true;
  }

  if (d.bookingId && d.bookingAddress) {
    if (d.synced === "business") {
      if (now - d.endedAt > SHOWING_KEPT_MS) await tracker.remove(d.id);
      return true;
    }
    const done = await answerDrive(db, userId, {
      driveId: d.id,
      answer: "business",
      purpose: SHOWING_PURPOSE,
      description: `${SHOWING_PURPOSE}, ${d.bookingAddress}`,
      bookedShowingId: d.bookingId,
    });
    if (done.missing || /already answered/.test(done.message)) {
      await tracker.remove(d.id);
      return true;
    }
    if (!done.ok) return false;
    await tracker.setSynced(d.id, "business");
    out.logged = true;
    return true;
  }

  if (d.synced === "business") {
    // "Not a showing": back out of the log, and the phone asks about it.
    const reopened = await reopenDrive(db, userId, d.id);
    if (!reopened.ok) {
      if (!reopened.missing) return false;
      await tracker.remove(d.id);
      return true;
    }
    out.logged = true;
  }
  if (d.synced !== "waiting") await tracker.setSynced(d.id, "waiting");
  return true;
}

export async function syncPhoneDrives(db: Db, userId: string, tracker: Tracker, now = Date.now()): Promise<SyncResult & { serverWaiting: DetectedDrive[] | null }> {
  const out: SyncResult = { failed: false, logged: false };
  try {
    const bookings = await loadBookedShowings(db, userId, new Date(now));
    await tracker.setBookings(bookings.map((b) => ({ id: b.id, address: b.address, startsAt: b.starts_at, endsAt: b.ends_at })));
  } catch {
    out.failed = true;
  }
  for (const d of await tracker.getDrives()) {
    if (!(await sendDrive(db, userId, tracker, d, now, out))) out.failed = true;
  }
  let serverWaiting: DetectedDrive[] | null = null;
  try {
    serverWaiting = await loadWaitingDrives(db, userId);
    const waiting = new Set(serverWaiting.map((d) => d.id));
    // Waiting here but no longer there: answered in Flight Crew or on another phone.
    for (const d of await tracker.getDrives()) {
      if (d.synced === "waiting" && !d.answer && !d.bookingId && !waiting.has(d.id)) await tracker.remove(d.id);
    }
  } catch {
    out.failed = true;
  }
  return { ...out, serverWaiting };
}

/** The screen's list: what waits on the phone or the server, and showings just logged. Newest first. */
export function driveRows(phone: readonly PhoneDrive[], server: readonly DetectedDrive[]): DriveRow[] {
  const here = new Map(phone.map((d) => [d.id, d]));
  const rows: DriveRow[] = phone
    .filter((d) => !d.answer)
    .map((d) => ({
      id: d.id,
      startedAt: new Date(d.startedAt).toISOString(),
      endedAt: new Date(d.endedAt).toISOString(),
      km: d.km,
      fromPlace: d.fromPlace,
      toPlace: d.toPlace,
      showing: d.bookingAddress,
    }));
  for (const d of server) {
    if (here.has(d.id)) continue;
    rows.push({ id: d.id, startedAt: d.started_at, endedAt: d.ended_at, km: d.km, fromPlace: d.from_place, toPlace: d.to_place, showing: null });
  }
  return rows.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}
