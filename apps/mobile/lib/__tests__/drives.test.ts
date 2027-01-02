/**
 * From the phone to the log: drive-sync (send, answer, take back), drive-stop
 * (what the records say is at an address) and drive-when. The core writers are
 * tested in packages/core; here they are stand-ins that record the calls.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PhoneDrive } from "../../modules/drive-tracker";

const core = vi.hoisted(() => ({
  saveDrive: vi.fn(),
  answerDrive: vi.fn(),
  reopenDrive: vi.fn(),
  loadWaitingDrives: vi.fn(),
  loadBookedShowings: vi.fn(),
}));
vi.mock("@agent-runway/core/lib/drive-writers", () => ({ ...core, SHOWING_PURPOSE: "Client showing" }));

import { driveRows, lastPurposes, syncPhoneDrives, whatFor, SHOWING_KEPT_MS, type Tracker } from "../drive-sync";
import { driveStop, houseAndStreet, type StopRecords } from "../drive-stop";
import { driveWhen } from "../drive-when";
import { withDrives } from "../next-up-copy";

const NOW = Date.parse("2027-01-05T18:00:00Z");
const ok = { ok: true, message: "ok" };
const offline = { ok: false, message: "Couldn't save the drive: Network request failed" };
const db = {} as never;

const drive = (over: Partial<PhoneDrive> = {}): PhoneDrive => ({
  id: "11111111-1111-4111-8111-111111111111",
  startedAt: NOW - 3_600_000,
  endedAt: NOW - 3_000_000,
  km: 8.4,
  fromPlace: "1 Start Road, Saint John",
  toPlace: "12 Sample Drive, Saint John",
  placesDone: true,
  bookingId: null,
  bookingAddress: null,
  answer: null,
  answerText: null,
  synced: "none",
  ...over,
});

/** A phone that keeps its drives in a list. */
function phone(drives: PhoneDrive[]) {
  let list = drives.map((d) => ({ ...d }));
  const tracker: Tracker = {
    getDrives: async () => list.map((d) => ({ ...d })),
    setBookings: vi.fn(async () => undefined),
    setSynced: async (id, state) => {
      list = list.map((d) => (d.id === id ? { ...d, synced: state } : d));
    },
    remove: async (id) => {
      list = list.filter((d) => d.id !== id);
    },
  };
  return { tracker, left: () => list };
}

beforeEach(() => {
  vi.resetAllMocks();
  core.saveDrive.mockResolvedValue(ok);
  core.answerDrive.mockResolvedValue(ok);
  core.reopenDrive.mockResolvedValue(ok);
  core.loadBookedShowings.mockResolvedValue([]);
  core.loadWaitingDrives.mockResolvedValue([{ id: drive().id }]);
});

describe("sending drives", () => {
  it("an unanswered drive is saved and waits", async () => {
    const p = phone([drive()]);
    expect(await syncPhoneDrives(db, "u", p.tracker, NOW)).toMatchObject({ failed: false, logged: false });
    expect(core.saveDrive).toHaveBeenCalledTimes(1);
    expect(core.answerDrive).not.toHaveBeenCalled();
    expect(p.left()[0].synced).toBe("waiting");
  });

  it("business goes in the log with its purpose and leaves the phone", async () => {
    const p = phone([drive({ answer: "business", answerText: "Listing appointment" })]);
    expect((await syncPhoneDrives(db, "u", p.tracker, NOW)).logged).toBe(true);
    expect(core.answerDrive.mock.calls[0][2]).toEqual({ driveId: drive().id, answer: "business", purpose: "Listing appointment" });
    expect(p.left()).toEqual([]);
  });

  it("personal is sent without its places, even ones the phone still had", async () => {
    const p = phone([drive({ answer: "personal", placesDone: false })]);
    await syncPhoneDrives(db, "u", p.tracker, NOW);
    expect(core.saveDrive.mock.calls[0][2]).toMatchObject({ fromPlace: null, toPlace: null });
    expect(p.left()).toEqual([]);
  });

  it("without a connection nothing leaves the phone", async () => {
    core.saveDrive.mockResolvedValue(offline);
    core.loadWaitingDrives.mockRejectedValue(new Error("Network request failed"));
    const p = phone([drive({ answer: "business", answerText: "Open house" })]);
    expect((await syncPhoneDrives(db, "u", p.tracker, NOW)).failed).toBe(true);
    expect(p.left()).toHaveLength(1);

    core.saveDrive.mockResolvedValue(ok);
    core.answerDrive.mockResolvedValue({ ok: false, message: "Couldn't save your answer: Network request failed" });
    await syncPhoneDrives(db, "u", p.tracker, NOW);
    expect(p.left()).toHaveLength(1);
  });

  it("waits for the addresses, up to two days", async () => {
    const fresh = phone([drive({ placesDone: false })]);
    await syncPhoneDrives(db, "u", fresh.tracker, NOW);
    expect(core.saveDrive).not.toHaveBeenCalled();
    const old = phone([drive({ placesDone: false, endedAt: NOW - 3 * 86_400_000, startedAt: NOW - 3 * 86_400_000 - 600_000 })]);
    await syncPhoneDrives(db, "u", old.tracker, NOW);
    expect(core.saveDrive).toHaveBeenCalledTimes(1);
  });

  it("a drive answered somewhere else leaves the phone", async () => {
    core.loadWaitingDrives.mockResolvedValue([]);
    const p = phone([drive({ synced: "waiting" })]);
    await syncPhoneDrives(db, "u", p.tracker, NOW);
    expect(p.left()).toEqual([]);
  });
});

describe("showings", () => {
  const showing = { bookingId: "22222222-2222-4222-8222-222222222222", bookingAddress: "12 Sample Drive" };

  it("is logged by itself once, and stays on screen with its button for two days", async () => {
    const p = phone([drive(showing)]);
    expect((await syncPhoneDrives(db, "u", p.tracker, NOW)).logged).toBe(true);
    expect(core.answerDrive.mock.calls[0][2]).toMatchObject({
      answer: "business", purpose: "Client showing", description: "Client showing, 12 Sample Drive", bookedShowingId: showing.bookingId,
    });
    await syncPhoneDrives(db, "u", p.tracker, NOW);
    expect(core.answerDrive).toHaveBeenCalledTimes(1);
    expect(driveRows(await p.tracker.getDrives(), [])[0].showing).toBe("12 Sample Drive");
    await syncPhoneDrives(db, "u", p.tracker, NOW + SHOWING_KEPT_MS);
    expect(p.left()).toEqual([]);
  });

  it("\"Not a showing\" takes it out of the log and the drive waits", async () => {
    const p = phone([drive({ synced: "business" })]);
    expect((await syncPhoneDrives(db, "u", p.tracker, NOW)).logged).toBe(true);
    expect(core.reopenDrive).toHaveBeenCalledTimes(1);
    expect(p.left()[0].synced).toBe("waiting");
  });

  it("\"Not a showing\", then personal before it was sent: out of the log, then personal", async () => {
    const p = phone([drive({ synced: "business", answer: "personal", fromPlace: null, toPlace: null })]);
    await syncPhoneDrives(db, "u", p.tracker, NOW);
    expect(core.reopenDrive.mock.invocationCallOrder[0]).toBeLessThan(core.answerDrive.mock.invocationCallOrder[0]);
    expect(p.left()).toEqual([]);
  });

  it("the phone is told about every booked showing", async () => {
    core.loadBookedShowings.mockResolvedValue([{ id: "b", address: "12 Sample Drive", starts_at: "s", ends_at: "e" }]);
    const p = phone([]);
    await syncPhoneDrives(db, "u", p.tracker, NOW);
    expect(p.tracker.setBookings).toHaveBeenCalledWith([{ id: "b", address: "12 Sample Drive", startsAt: "s", endsAt: "e" }]);
  });
});

describe("the list and the words", () => {
  it("shows a drive once, newest first, and hides answered ones", () => {
    const server = [
      { id: drive().id, started_at: "2027-01-05T17:00:00Z" },
      { id: "s2", started_at: "2027-01-05T17:30:00Z", ended_at: "2027-01-05T17:40:00Z", km: 3, from_place: null, to_place: null },
    ] as never;
    expect(driveRows([drive(), drive({ id: "done", answer: "personal" })], server).map((r) => r.id)).toEqual(["s2", drive().id]);
  });

  it("a quick pick is the purpose, with who after it the description", () => {
    expect(whatFor("Open house")).toEqual({ purpose: "Open house" });
    expect(whatFor("Client meeting, Pat Example")).toEqual({ purpose: "Client meeting", description: "Client meeting, Pat Example" });
    expect(whatFor("Picked up a sign")).toEqual({ description: "Picked up a sign" });
    expect(whatFor(null)).toEqual({});
  });

  it("the last trip's purpose, per place", async () => {
    const q: Record<string, unknown> = {};
    for (const k of ["select", "eq", "in", "order"]) q[k] = () => q;
    q.limit = async () => ({ data: [{ to_location: "A", purpose: "Open house" }, { to_location: "A", purpose: "Client meeting" }, { to_location: "B", purpose: null }], error: null });
    expect(await lastPurposes({ from: () => q } as never, "u", ["A", "B", null])).toEqual({ A: "Open house" });
  });

  it("says when", () => {
    const now = new Date(2027, 0, 5, 18);
    const at = (d: number, h: number, m: number) => new Date(2027, 0, d, h, m).toISOString();
    expect(driveWhen(at(5, 13, 5), at(5, 13, 22), now, "en", { today: "Today", yesterday: "Yesterday" })).toMatch(/^Today, 1:05\sPM – 1:22\sPM$/);
    expect(driveWhen(at(4, 9, 0), at(4, 9, 10), now, "en", { today: "Today", yesterday: "Yesterday" })).toMatch(/^Yesterday, /);
    expect(driveWhen(at(2, 9, 0), at(2, 9, 10), now, "en", { today: "Today", yesterday: "Yesterday" })).toMatch(/^Saturday, Jan 2, /);
  });
});

describe("drives on Today", () => {
  it("counts them as waiting, and leaves the day's showings line alone", () => {
    expect(withDrives({ kind: "all_clear" }, 2)).toEqual({ kind: "waiting", count: 2 });
    expect(withDrives({ kind: "waiting", count: 3 }, 1)).toEqual({ kind: "waiting", count: 4 });
    expect(withDrives({ kind: "all_clear" }, 0)).toEqual({ kind: "all_clear" });
    const day = { kind: "schedule", showings: 1, appointments: 0 } as const;
    expect(withDrives(day, 1)).toBe(day);
  });
});

describe("what the records say is there", () => {
  const person = { name: "Pat Example", street_address: "14 Sample Dr", city: "Saint John", is_client: true, personal_circle: null, archived_at: null };
  const none: StopRecords = { listings: [], pipeline: [], clients: [] };
  const at = (r: Partial<StopRecords>, place: string | null = "12 Sample Drive, Saint John") => driveStop(place, "2027-01-05T17:00:00Z", { ...none, ...r });

  it("reads an address the way the Swift rule does", () => {
    expect(houseAndStreet("12 Rue Démo")).toEqual({ house: 12, street: "demo" });
    expect(houseAndStreet("12 St. James St")).toEqual({ house: 12, street: "st james" });
    expect(houseAndStreet("Saint John")).toBeNull();
  });

  it("no record, no guess", () => {
    expect(at({})).toBeNull();
    expect(at({ clients: [person] }, null)).toBeNull();
    expect(at({ clients: [{ ...person, street_address: "40 Sample Dr" }] })).toBeNull();
    expect(at({ clients: [{ ...person, city: "Rothesay" }] })).toBeNull();
    expect(at({ clients: [{ ...person, is_client: false }] })).toBeNull();
  });

  it("a client's home suggests a meeting; for family or a friend it only says whose home", () => {
    expect(at({ clients: [person] })).toEqual({ kind: "home", label: "Pat Example", answer: "Client meeting, Pat Example" });
    expect(at({ clients: [{ ...person, personal_circle: "family" }] })?.answer).toBeNull();
  });

  it("a listing appointment counts on its own day; otherwise it is a listing", () => {
    const l = { property_address: "12 Sample Dr", appointment_date: "2027-01-05", status: "scheduled" };
    expect(at({ listings: [l], clients: [person] })).toMatchObject({ kind: "appointment", answer: "Listing appointment" });
    expect(at({ listings: [{ ...l, appointment_date: "2027-01-04" }] })).toMatchObject({ kind: "listing", answer: null });
  });
});
