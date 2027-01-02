/** Taking drafted messages off Flight Control (queued-drafts.ts). Made-up people only. */
import { describe, expect, it } from "vitest";
import { clearDraftsForReason, contactedInsteadOfDraft, skipQueuedDraft, type QueuedDraft } from "../queued-drafts";
import { fakeDb, type Row } from "./helpers/capture-fake-db";

const USER = "user-1";
const TODAY = "2027-01-02";
const draft: QueuedDraft = { id: "00000000-0000-4000-8000-0000000000d1", client_id: "c1", opportunity_type: "birthday", trigger_date: "2027-01-01" };
const queued = (over: Row = {}): Row => ({ ...draft, user_id: USER, status: "ready", channel: "email", ...over });
const seed = (...rows: Row[]) => ({
  outreach_queue: rows,
  clients: [{ id: "c1", user_id: USER }],
  contact_activities: [] as Row[],
  flight_control_dismissals: [] as Row[],
});
const texted = { how: "text" as const, day: "2027-01-01", clientName: "Pat Example", about: "Birthday" };

describe("contactedInsteadOfDraft", () => {
  it("logs the text on the day it happened and takes the birthday email off for good", async () => {
    const { db, tables } = fakeDb(seed(queued()));
    expect((await contactedInsteadOfDraft(db, USER, draft, texted, TODAY)).ok).toBe(true);
    expect(tables.contact_activities).toEqual([expect.objectContaining({
      client_id: "c1", type: "text", description: "Birthday", activity_date: "2027-01-01T12:00:00.000Z",
    })]);
    expect(tables.outreach_queue[0].status).toBe("skipped");
    // The next scan deletes skipped drafts; this is what stops it drafting again.
    expect(tables.flight_control_dismissals).toEqual([expect.objectContaining({
      client_id: "c1", opportunity_type: "birthday", trigger_date: "2027-01-01", kind: "skip",
    })]);
  });

  it("trying again after the draft wouldn't come off logs it once", async () => {
    const fail: Record<string, { code: string; message: string }> = { outreach_queue: { code: "500", message: "no" } };
    const { db, tables } = fakeDb(seed(queued()), { fail });
    expect((await contactedInsteadOfDraft(db, USER, draft, texted, TODAY)).ok).toBe(false);
    delete fail.outreach_queue;
    expect((await contactedInsteadOfDraft(db, USER, draft, texted, TODAY)).ok).toBe(true);
    expect(tables.contact_activities).toHaveLength(1);
    expect(tables.outreach_queue[0].status).toBe("skipped");
  });

  it("keeps the draft when the contact can't be logged", async () => {
    const { db, tables } = fakeDb(seed(queued()), { offline: ["contact_activities"] });
    expect(await contactedInsteadOfDraft(db, USER, draft, texted, TODAY)).toMatchObject({ ok: false, offline: true });
    expect(tables.outreach_queue[0].status).toBe("ready");
  });

  it("refuses a day that hasn't come, and someone else's client", async () => {
    const { db, tables } = fakeDb({ ...seed(queued()), clients: [{ id: "c1", user_id: "other" }] });
    expect((await contactedInsteadOfDraft(db, USER, draft, { ...texted, day: "2027-01-03" }, TODAY)).ok).toBe(false);
    expect((await contactedInsteadOfDraft(db, USER, draft, texted, TODAY)).ok).toBe(false);
    expect(tables.contact_activities).toEqual([]);
    expect(tables.outreach_queue[0].status).toBe("ready");
  });

  it("a consent request can come back: being in touch is not a yes", async () => {
    const consent = { ...draft, opportunity_type: "consent_lapsing" };
    const { db, tables } = fakeDb(seed(queued(consent as unknown as Row)));
    expect((await contactedInsteadOfDraft(db, USER, consent, texted, TODAY)).ok).toBe(true);
    expect(tables.outreach_queue[0].status).toBe("skipped");
    expect(tables.flight_control_dismissals).toEqual([]);
  });
});

describe("skipQueuedDraft", () => {
  it("skips the draft and its occasion, and logs no contact", async () => {
    const { db, tables } = fakeDb(seed(queued()));
    expect((await skipQueuedDraft(db, USER, draft)).ok).toBe(true);
    expect(tables.outreach_queue[0].status).toBe("skipped");
    expect(tables.flight_control_dismissals).toHaveLength(1);
    expect(tables.contact_activities).toEqual([]);
  });

  it("a text the agent asked for has no occasion to skip, and a sent one stays sent", async () => {
    const text = { ...draft, opportunity_type: "text_message" };
    const { db, tables } = fakeDb(seed(queued({ opportunity_type: "text_message", status: "sent" })));
    expect((await skipQueuedDraft(db, USER, text)).ok).toBe(true);
    expect(tables.outreach_queue[0].status).toBe("sent");
    expect(tables.flight_control_dismissals).toEqual([]);
  });
});

describe("clearDraftsForReason", () => {
  it("clears that person's drafts for that reason only", async () => {
    const { db, tables } = fakeDb(seed(
      queued({ id: "a", opportunity_type: "closing_anniversary" }),
      queued({ id: "b", opportunity_type: "birthday" }),
      queued({ id: "c", opportunity_type: "closing_anniversary", client_id: "c2" }),
      queued({ id: "d", opportunity_type: "closing_anniversary", user_id: "other" }),
    ));
    await clearDraftsForReason(db, USER, { client_id: "c1", opportunity_type: "closing_anniversary" });
    expect(tables.outreach_queue.map((r) => r.status)).toEqual(["skipped", "ready", "ready", "ready"]);
    expect(tables.flight_control_dismissals).toEqual([]);
    await clearDraftsForReason(db, USER, { client_id: "c1", opportunity_type: "birthday" });
    expect(tables.flight_control_dismissals).toHaveLength(1);
  });

  it("leaves a consent request where it is", async () => {
    const { db, tables } = fakeDb(seed(queued({ opportunity_type: "consent_lapsing" })));
    await clearDraftsForReason(db, USER, { client_id: "c1", opportunity_type: "consent_lapsing" });
    expect(tables.outreach_queue[0].status).toBe("ready");
  });
});
