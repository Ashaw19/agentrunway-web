/** Drives the phone noticed (drive-writers.ts). Made-up drives only. */
import { describe, expect, it } from "vitest";
import { answerDrive, driveProblem, loadWaitingDrives, reopenDrive, saveDrive, SHOWING_PURPOSE, type NewDrive } from "../drive-writers";
import { MILEAGE_TRIP_PURPOSES } from "../vehicle-logbook-writes";
import { fakeDb, type Row } from "./helpers/capture-fake-db";

const USER = "user-1";
const ID = "00000000-0000-4000-8000-0000000000a1";
const drive: NewDrive = {
  id: ID, startedAt: "2027-01-05T01:30:00Z", endedAt: "2027-01-05T01:52:00Z", km: 14.26,
  fromPlace: "1 Sample St, Saint John", toPlace: " 12 Demo Dr, Rothesay ",
};
const row = (over: Row = {}): Row => ({
  id: ID, user_id: USER, started_at: drive.startedAt, ended_at: drive.endedAt, km: 14.3,
  from_place: "1 Sample St, Saint John", to_place: "12 Demo Dr, Rothesay", status: "waiting", booked_showing_id: null, ...over,
});

describe("saveDrive", () => {
  it("saves a waiting drive once, and a repeat never touches the answer", async () => {
    const { db, tables } = fakeDb({ detected_drives: [] });
    expect((await saveDrive(db, USER, drive)).ok).toBe(true);
    expect(tables.detected_drives[0]).toMatchObject({ id: ID, user_id: USER, km: 14.3, to_place: "12 Demo Dr, Rothesay", booked_showing_id: null });
    tables.detected_drives[0].status = "personal";
    expect((await saveDrive(db, USER, drive)).ok).toBe(true);
    expect(tables.detected_drives).toHaveLength(1);
    expect(tables.detected_drives[0].status).toBe("personal");
  });

  it("refuses a drive that makes no sense, and reports a dropped connection", async () => {
    expect(driveProblem({ ...drive, id: "x" })).toBeTruthy();
    expect(driveProblem({ ...drive, endedAt: "2027-01-05T01:00:00Z" })).toBeTruthy();
    expect(driveProblem({ ...drive, km: 0.02 })).toBeTruthy();
    expect(driveProblem({ ...drive, km: Number.NaN })).toBeTruthy();
    const { db } = fakeDb({ detected_drives: [] }, { offline: ["detected_drives"] });
    expect(await saveDrive(db, USER, drive)).toMatchObject({ ok: false });
  });
});

describe("answerDrive", () => {
  it("business logs the trip on its Atlantic day with the drive's own id", async () => {
    const { db, tables } = fakeDb({ detected_drives: [row()], mileage_logs: [], vehicles: [] });
    const out = await answerDrive(db, USER, { driveId: ID, answer: "business", purpose: "Client meeting" });
    expect(out.ok).toBe(true);
    // 1:30 am UTC on the 5th is 9:30 pm on the 4th in New Brunswick.
    expect(tables.mileage_logs).toEqual([expect.objectContaining({
      id: ID, trip_date: "2027-01-04", km: 14.3, purpose: "Client meeting", description: "Client meeting, 12 Demo Dr, Rothesay",
      from_location: "1 Sample St, Saint John", to_location: "12 Demo Dr, Rothesay",
    })]);
    expect(tables.detected_drives[0].status).toBe("business");
  });

  it("the same answer again logs nothing twice, also when the first reply was lost", async () => {
    const { db, tables } = fakeDb({ detected_drives: [row()], mileage_logs: [{ id: ID, user_id: USER }], vehicles: [] });
    expect((await answerDrive(db, USER, { driveId: ID, answer: "business", description: "Drop off a sign" })).ok).toBe(true);
    expect((await answerDrive(db, USER, { driveId: ID, answer: "business", description: "Drop off a sign" })).ok).toBe(true);
    expect(tables.mileage_logs).toHaveLength(1);
  });

  it("business with no purpose is refused", async () => {
    const { db, tables } = fakeDb({ detected_drives: [row()], mileage_logs: [], vehicles: [] });
    expect((await answerDrive(db, USER, { driveId: ID, answer: "business", description: "  " })).ok).toBe(false);
    expect(tables.mileage_logs).toEqual([]);
    expect(tables.detected_drives[0].status).toBe("waiting");
  });

  it.each(["personal", "not_my_car"] as const)("%s logs nothing and drops the places", async (answer) => {
    const { db, tables } = fakeDb({ detected_drives: [row()], mileage_logs: [] });
    expect((await answerDrive(db, USER, { driveId: ID, answer })).ok).toBe(true);
    expect(tables.detected_drives[0]).toMatchObject({ status: answer, from_place: null, to_place: null, booked_showing_id: null, km: 14.3 });
    expect(tables.mileage_logs).toEqual([]);
  });

  it("never touches another person's drive, and won't change a given answer", async () => {
    const other = fakeDb({ detected_drives: [row({ user_id: "other" })], mileage_logs: [] });
    expect(await answerDrive(other.db, USER, { driveId: ID, answer: "personal" })).toMatchObject({ ok: false, missing: true });
    const done = fakeDb({ detected_drives: [row({ status: "personal", from_place: null, to_place: null })], mileage_logs: [], vehicles: [] });
    expect((await answerDrive(done.db, USER, { driveId: ID, answer: "business", purpose: "Open house" })).ok).toBe(false);
    expect(done.tables.mileage_logs).toEqual([]);
  });
});

describe("reopenDrive and loadWaitingDrives", () => {
  it("takes the logged trip back out and waits for an answer again", async () => {
    const { db, tables } = fakeDb({ detected_drives: [row({ status: "business" })], mileage_logs: [{ id: ID, user_id: USER }, { id: "m2", user_id: USER }] });
    expect((await reopenDrive(db, USER, ID)).ok).toBe(true);
    expect(tables.mileage_logs.map((m) => m.id)).toEqual(["m2"]);
    expect(tables.detected_drives[0].status).toBe("waiting");
    expect((await reopenDrive(db, USER, ID)).ok).toBe(true);
  });

  it("lists only the user's waiting drives", async () => {
    const { db } = fakeDb({ detected_drives: [row(), row({ id: "b", status: "personal" }), row({ id: "c", user_id: "other" })] });
    expect((await loadWaitingDrives(db, USER)).map((d) => d.id)).toEqual([ID]);
  });

  it("a showing's purpose is one of the quick picks", () => {
    expect(MILEAGE_TRIP_PURPOSES).toContain(SHOWING_PURPOSE);
  });
});
