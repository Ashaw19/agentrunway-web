/**
 * Drives the phone noticed (detected_drives, migration 00225): saving one,
 * answering it, and putting an answer back. The phone, Flight Crew and the
 * Claude connector all answer through here.
 *
 *   saveDrive      a finished drive, waiting for an answer. Sent again after a
 *                  dropped connection, it changes nothing.
 *   answerDrive    business: a mileage_logs row through `writeMileage`, with
 *                  the drive's OWN id, so the same answer can't log it twice.
 *                  personal / not_my_car: the drive keeps its date and km and
 *                  loses its place names.
 *   reopenDrive    "not a showing": takes the logged trip back out and puts
 *                  the drive back to waiting.
 *   loadWaitingDrives  the drives still waiting, newest first.
 *
 * Whether a drive was business is always the agent's answer, except a drive
 * that ended at a showing confirmed by email at that time (`showing` below),
 * which he asked to have logged without being asked.
 */

import { atlanticISODate } from "./local-date";
import { writeMileage } from "./record-writers";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (table: string) => any };

export type DriveStatus = "waiting" | "business" | "personal" | "not_my_car";
export type DriveAnswer = Exclude<DriveStatus, "waiting">;

export interface DetectedDrive {
  id: string;
  started_at: string;
  ended_at: string;
  km: number;
  from_place: string | null;
  to_place: string | null;
  status: DriveStatus;
  booked_showing_id: string | null;
}

export interface NewDrive {
  id: string;
  startedAt: string;
  endedAt: string;
  km: number;
  fromPlace?: string | null;
  toPlace?: string | null;
  bookedShowingId?: string | null;
}

export interface DriveOutcome {
  ok: boolean;
  message: string;
  /** The drive isn't there (answered and removed elsewhere, or never saved). */
  missing?: boolean;
}

/** The purpose a drive to a confirmed showing is logged with (a quick pick in MILEAGE_TRIP_PURPOSES). */
export const SHOWING_PURPOSE = "Client showing";

const COLUMNS = "id, started_at, ended_at, km, from_place, to_place, status, booked_showing_id";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const place = (s: string | null | undefined) => s?.trim().slice(0, 200) || null;
const fail = (message: string, missing?: boolean): DriveOutcome => ({ ok: false, message, ...(missing ? { missing } : {}) });
const reason = (err: unknown) => (err instanceof Error ? err.message : String((err as { message?: unknown })?.message ?? err));

/** What's wrong with a drive, or null. */
export function driveProblem(d: NewDrive): string | null {
  if (!UUID.test(d.id)) return "The drive has no id.";
  const start = Date.parse(d.startedAt);
  const end = Date.parse(d.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "The drive's times don't make sense.";
  if (!Number.isFinite(d.km) || Math.round(d.km * 10) / 10 <= 0 || d.km > 5000) return "The drive's km don't make sense.";
  return null;
}

export async function saveDrive(db: Db, userId: string, d: NewDrive): Promise<DriveOutcome> {
  const problem = driveProblem(d);
  if (problem) return fail(problem);
  try {
    const { error } = await db.from("detected_drives").upsert(
      {
        id: d.id,
        user_id: userId,
        started_at: d.startedAt,
        ended_at: d.endedAt,
        km: Math.round(d.km * 10) / 10,
        from_place: place(d.fromPlace),
        to_place: place(d.toPlace),
        booked_showing_id: d.bookedShowingId ?? null,
      },
      { onConflict: "id", ignoreDuplicates: true },
    );
    return error ? fail(`Couldn't save the drive: ${reason(error)}`) : { ok: true, message: "Drive saved." };
  } catch (err) {
    return fail(`Couldn't save the drive: ${reason(err)}`);
  }
}

async function readDrive(db: Db, userId: string, id: string): Promise<DetectedDrive | null> {
  const { data, error } = await db.from("detected_drives").select(COLUMNS).eq("user_id", userId).eq("id", id).maybeSingle();
  if (error) throw new Error(reason(error));
  return data ? { ...(data as DetectedDrive), km: Number((data as DetectedDrive).km) } : null;
}

async function setDrive(db: Db, userId: string, id: string, values: Record<string, unknown>): Promise<void> {
  const { error } = await db.from("detected_drives").update(values).eq("user_id", userId).eq("id", id).select("id");
  if (error) throw new Error(reason(error));
}

export interface AnswerDriveInput {
  driveId: string;
  answer: DriveAnswer;
  /** business: why and where, as the agent said it. */
  description?: string | null;
  /** business: a quick pick (MILEAGE_TRIP_PURPOSES). Left out: the description. */
  purpose?: string | null;
  /** business: the emailed showing the drive ended at, when the phone matched one. */
  bookedShowingId?: string | null;
}

export async function answerDrive(db: Db, userId: string, a: AnswerDriveInput): Promise<DriveOutcome> {
  try {
    const drive = await readDrive(db, userId, a.driveId);
    if (!drive) return fail("That drive wasn't found.", true);
    if (drive.status !== "waiting") {
      return drive.status === a.answer
        ? { ok: true, message: "That drive was already answered." }
        : fail("That drive was already answered.");
    }
    if (a.answer !== "business") {
      // An earlier "business" whose second step never landed would have left its trip.
      const { error } = await db.from("mileage_logs").delete().eq("user_id", userId).eq("id", drive.id);
      if (error) throw new Error(reason(error));
      await setDrive(db, userId, drive.id, { status: a.answer, from_place: null, to_place: null, booked_showing_id: null });
      return {
        ok: true,
        message: a.answer === "personal" ? "Marked personal. It isn't in your mileage log." : "Marked as not your car. It isn't in your mileage log.",
      };
    }
    const purpose = a.purpose?.trim() || "";
    const description = a.description?.trim() || [purpose, drive.to_place].filter(Boolean).join(", ");
    // CRA's logbook lists each business trip's purpose, so one is asked for.
    if (!purpose && !a.description?.trim()) return fail("A business trip needs its purpose (what it was for).");
    const logged = await writeMileage(
      db as Parameters<typeof writeMileage>[0],
      userId,
      {
        tripDate: atlanticISODate(new Date(drive.started_at)),
        km: drive.km,
        description,
        purpose: purpose || undefined,
        fromLocation: drive.from_place ?? undefined,
        toLocation: drive.to_place ?? undefined,
      },
      { id: drive.id },
    );
    // ID_IN_USE: this drive's trip is already in the log (the step below never landed).
    if (!logged.ok && logged.code !== "ID_IN_USE") return fail(logged.message);
    await setDrive(db, userId, drive.id, { status: "business", ...(a.bookedShowingId ? { booked_showing_id: a.bookedShowingId } : {}) });
    return { ok: true, message: logged.ok ? logged.message : "That drive is already in your mileage log." };
  } catch (err) {
    return fail(`Couldn't save your answer: ${reason(err)}`);
  }
}

/** Takes a logged drive back out of the mileage log; it waits for an answer again. */
export async function reopenDrive(db: Db, userId: string, driveId: string): Promise<DriveOutcome> {
  try {
    const drive = await readDrive(db, userId, driveId);
    if (!drive) return fail("That drive wasn't found.", true);
    if (drive.status === "waiting") return { ok: true, message: "That drive is waiting for your answer." };
    if (drive.status !== "business") return fail("That drive isn't in your mileage log.");
    const { error } = await db.from("mileage_logs").delete().eq("user_id", userId).eq("id", driveId);
    if (error) throw new Error(reason(error));
    await setDrive(db, userId, driveId, { status: "waiting", booked_showing_id: null });
    return { ok: true, message: "Taken out of your mileage log. The drive is waiting for your answer." };
  } catch (err) {
    return fail(`Couldn't take that drive back out: ${reason(err)}`);
  }
}

export async function loadWaitingDrives(db: Db, userId: string, limit = 50): Promise<DetectedDrive[]> {
  const { data, error } = await db
    .from("detected_drives")
    .select(COLUMNS)
    .eq("user_id", userId)
    .eq("status", "waiting")
    .order("started_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(reason(error));
  return ((data ?? []) as DetectedDrive[]).map((d) => ({ ...d, km: Number(d.km) }));
}

export interface BookedShowing {
  id: string;
  address: string;
  starts_at: string;
  ends_at: string;
}

/** Showings confirmed by email from two weeks ago on, for the phone to compare drives with. */
export async function loadBookedShowings(db: Db, userId: string, now: Date = new Date()): Promise<BookedShowing[]> {
  const { data, error } = await db
    .from("booked_showings")
    .select("id, address, starts_at, ends_at")
    .eq("user_id", userId)
    .eq("cancelled", false)
    .gte("starts_at", new Date(now.getTime() - 14 * 86_400_000).toISOString())
    .order("starts_at", { ascending: true })
    .limit(200);
  if (error) throw new Error(reason(error));
  return (data ?? []) as BookedShowing[];
}
