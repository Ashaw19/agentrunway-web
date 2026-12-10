import { describe, it, expect, vi } from "vitest";
import { alertDueAt, alertTime, conditionAlertDue, sendConditionAlerts } from "@/lib/deals/condition-alerts";
import { memorySupabase } from "./helpers/memory-supabase";

describe("alertDueAt", () => {
  it("is 09:00 ADT the day before in March", () => {
    expect(alertDueAt("2026-03-14").toISOString()).toBe("2026-03-13T12:00:00.000Z");
  });
  it("is 09:00 AST the day before in December", () => {
    expect(alertDueAt("2026-12-15").toISOString()).toBe("2026-12-14T13:00:00.000Z");
  });
  it("stays 09:00 on a clock-change day", () => {
    // Clocks went forward 8 Mar 2026 and back 1 Nov 2026.
    expect(alertDueAt("2026-03-09").toISOString()).toBe("2026-03-08T12:00:00.000Z");
    expect(alertDueAt("2026-11-02").toISOString()).toBe("2026-11-01T13:00:00.000Z");
  });
});

describe("conditionAlertDue", () => {
  const base = { status: "open" as const, deadline: "2026-12-15", alert_sent_at: null };
  const at = (iso: string) => new Date(iso);
  it("is true at 09:00 Atlantic the day before", () => {
    expect(conditionAlertDue(base, at("2026-12-14T13:00:00Z"))).toBe(true);
  });
  it("is false at 08:59", () => {
    expect(conditionAlertDue(base, at("2026-12-14T12:59:00Z"))).toBe(false);
  });
  it("is true on the deadline day itself", () => {
    expect(conditionAlertDue(base, at("2026-12-15T15:00:00Z"))).toBe(true);
  });
  it("is false for fulfilled, waived, no deadline, past deadline or already sent", () => {
    const now = at("2026-12-14T15:00:00Z");
    expect(conditionAlertDue({ ...base, status: "fulfilled" }, now)).toBe(false);
    expect(conditionAlertDue({ ...base, status: "waived" }, now)).toBe(false);
    expect(conditionAlertDue({ ...base, deadline: null }, now)).toBe(false);
    expect(conditionAlertDue({ ...base, deadline: "2026-12-13" }, now)).toBe(false);
    expect(conditionAlertDue({ ...base, alert_sent_at: "2026-12-14T13:01:00Z" }, now)).toBe(false);
  });
});

type Tables = Record<string, Array<Record<string, unknown>>>;

function fakeAdmin(over: { condition?: Record<string, unknown>; source?: Record<string, unknown> | null; extra?: Array<Record<string, unknown>> } = {}) {
  const tables: Tables = {
    deal_conditions: [
      {
        id: "c1", user_id: "u1", deal_file_id: "f1", kind: "inspection", label: "Home inspection",
        status: "open", deadline: "2026-12-15", alert_sent_at: null, source_document_id: "d1",
        ...over.condition,
      },
    ],
    deal_documents:
      over.source === null
        ? []
        : [
            {
              id: "d1", user_id: "u1", deal_file_id: "f1", doc_type: "aps", doc_type_source: "assistant",
              read_status: "read", doc_date: null, received_at: "2026-12-01T12:00:00Z",
              reading: { coSigned: true, acceptanceDate: "2026-12-01" },
              ...over.source,
            },
            ...(over.extra ?? []),
          ],
    deal_files: [{ id: "f1", user_id: "u1", transaction_id: "t1", pipeline_deal_id: null }],
    transactions: [{ id: "t1", user_id: "u1", address: "12 Elm St" }],
  };
  const db = memorySupabase(tables);
  const cond = () => tables.deal_conditions[0]!;
  return { admin: db.client as never, cond, log: db.log };
}

type AlertArg = { at: Date; title: string; what: string };
const alertArg = (create: ReturnType<typeof vi.fn>, i = 0) => (create.mock.calls[i] as unknown as [string, AlertArg])[1];

describe("sendConditionAlerts", () => {
  const now = () => new Date("2026-12-14T14:00:00Z");
  const run = (admin: never, create: unknown, at: () => Date = now, token: string | null = "tok") =>
    sendConditionAlerts(
      { admin, now: at, tokenForUser: async () => token, createAlert: create as never },
      { deadlineMs: Number.MAX_SAFE_INTEGER },
    );

  it("creates one alert and stamps alert_sent_at", async () => {
    const { admin, cond } = fakeAdmin();
    const create = vi.fn(async () => ({}) as never);
    const r = await run(admin, create);
    expect(r).toEqual({ sent: 1, errors: 0 });
    expect(create).toHaveBeenCalledTimes(1);
    const input = alertArg(create);
    expect(input.title).toBe("Home inspection condition due tomorrow");
    expect(input.what).toContain("12 Elm St");
    expect(input.what).toContain("15 Dec 2026");
    expect(cond().alert_sent_at).toBe("2026-12-14T14:00:00.000Z");
  });

  it("a 09:03 run sets the alert 5 minutes out, never in the past", async () => {
    // 09:03 AST on 14 Dec 2026 is 13:03Z; the due time 09:00 has passed.
    const { admin } = fakeAdmin();
    const create = vi.fn(async () => ({}) as never);
    await run(admin, create, () => new Date("2026-12-14T13:03:00Z"));
    expect(alertArg(create).at.toISOString()).toBe("2026-12-14T13:08:00.000Z");
  });

  it("on the deadline day the title says due today", async () => {
    const { admin } = fakeAdmin();
    const create = vi.fn(async () => ({}) as never);
    await run(admin, create, () => new Date("2026-12-15T15:00:00Z"));
    const input = alertArg(create);
    expect(input.title).toBe("Home inspection condition due today");
    expect(input.what).toContain("is due 15 Dec 2026");
    expect(input.at.toISOString()).toBe("2026-12-15T15:05:00.000Z");
  });

  it("an APS read at 20:00 the evening before alerts 5 minutes later, due tomorrow", async () => {
    // 20:00 AST on 14 Dec 2026 is 00:00Z on 15 Dec.
    const { admin } = fakeAdmin();
    const create = vi.fn(async () => ({}) as never);
    await run(admin, create, () => new Date("2026-12-15T00:00:00Z"));
    const input = alertArg(create);
    expect(input.at.toISOString()).toBe("2026-12-15T00:05:00.000Z");
    expect(input.title).toBe("Home inspection condition due tomorrow");
  });

  it("alertTime keeps the 09:00 due time when the run is before it", () => {
    expect(alertTime("2026-12-15", new Date("2026-12-14T12:00:00Z")).toISOString()).toBe("2026-12-14T13:00:00.000Z");
  });

  it("skips a user with no Outlook connection and does not stamp", async () => {
    const { admin, cond } = fakeAdmin();
    const create = vi.fn();
    const r = await run(admin, create, now, null);
    expect(r).toEqual({ sent: 0, errors: 0 });
    expect(create).not.toHaveBeenCalled();
    expect(cond().alert_sent_at).toBeNull();
  });

  it("counts a Graph failure and clears the stamp so the next run retries", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { admin, cond, log } = fakeAdmin();
    const r = await run(admin, async () => { throw new Error("boom"); });
    expect(r).toEqual({ sent: 0, errors: 1 });
    expect(cond().alert_sent_at).toBeNull();
    expect(log.map((w) => w.payload.alert_sent_at === null ? "clear" : "stamp")).toEqual(["stamp", "clear"]);
    vi.mocked(console.warn).mockRestore();
  });

  it("stamps before creating the alert; another run that stamped first means no alert", async () => {
    const { admin, cond } = fakeAdmin();
    const create = vi.fn(async () => {
      expect(cond().alert_sent_at).not.toBeNull();
      return {} as never;
    });
    await run(admin, create);
    expect(create).toHaveBeenCalledTimes(1);

    // The lookup saw it unsent, but the stamp finds it already sent.
    const second = fakeAdmin();
    const realFrom = (second.admin as unknown as { from: (t: string) => unknown }).from;
    let lookups = 0;
    const racing = {
      from: (t: string) => {
        if (t === "deal_conditions" && lookups++ === 1) second.cond().alert_sent_at = "2026-12-14T13:59:00Z";
        return realFrom(t);
      },
    };
    const create2 = vi.fn(async () => ({}) as never);
    const r = await run(racing as never, create2);
    expect(r).toEqual({ sent: 0, errors: 0 });
    expect(create2).not.toHaveBeenCalled();
  });

  it("no alert when the stamp fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const tables = fakeAdmin();
    const failing = memorySupabase(
      { deal_conditions: [{ ...tables.cond() }], deal_documents: [{ id: "d1", user_id: "u1", deal_file_id: "f1", doc_type: "aps", doc_type_source: "assistant", read_status: "read", doc_date: null, received_at: "2026-12-01T12:00:00Z", reading: { coSigned: true, acceptanceDate: "2026-12-01" } }] },
      { writeError: () => ({ code: "XX", message: "down" }) },
    );
    const create = vi.fn();
    const r = await run(failing.client as never, create);
    expect(r).toEqual({ sent: 0, errors: 1 });
    expect(create).not.toHaveBeenCalled();
    vi.mocked(console.warn).mockRestore();
  });

  it("skips a condition whose APS was moved to another deal file", async () => {
    const { admin, cond } = fakeAdmin({ source: { deal_file_id: "f2" } });
    const create = vi.fn();
    expect(await run(admin, create)).toEqual({ sent: 0, errors: 0 });
    expect(create).not.toHaveBeenCalled();
    expect(cond().alert_sent_at).toBeNull();
  });

  it("skips a condition whose source was retyped away from APS or amendment", async () => {
    const { admin } = fakeAdmin({ source: { doc_type: "offer" } });
    const create = vi.fn();
    await run(admin, create);
    expect(create).not.toHaveBeenCalled();
  });

  const doc = (id: string, over: Record<string, unknown>) => ({
    id, user_id: "u1", deal_file_id: "f1", doc_type: "aps", doc_type_source: "assistant", read_status: "read",
    doc_date: null, received_at: "2026-12-05T12:00:00Z", reading: { coSigned: true, acceptanceDate: "2026-12-05" }, ...over,
  });

  it("alerts a condition that came from an eligible amendment of the governing APS", async () => {
    const { admin } = fakeAdmin({
      condition: { source_document_id: "a1" },
      extra: [doc("a1", { doc_type: "amendment", reading: { coSigned: true, acceptanceDate: "2026-12-03" } })],
    });
    const create = vi.fn(async () => ({}) as never);
    await run(admin, create);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("skips a condition whose source is an older signed APS", async () => {
    const { admin, cond } = fakeAdmin({ extra: [doc("d2", {})] });
    const create = vi.fn();
    expect(await run(admin, create)).toEqual({ sent: 0, errors: 0 });
    expect(create).not.toHaveBeenCalled();
    expect(cond().alert_sent_at).toBeNull();
  });

  it("skips a condition from an unsigned APS, or an amendment to an older agreement or unsigned", async () => {
    const cases = [
      { source: { reading: { coSigned: false, acceptanceDate: "2026-12-01" } } },
      { condition: { source_document_id: "a1" }, extra: [doc("a1", { doc_type: "amendment", reading: { coSigned: true, acceptanceDate: "2026-11-20" } })] },
      { condition: { source_document_id: "a1" }, extra: [doc("a1", { doc_type: "amendment", reading: { coSigned: false, acceptanceDate: "2026-12-03" } })] },
    ];
    for (const over of cases) {
      const { admin } = fakeAdmin(over);
      const create = vi.fn();
      await run(admin, create);
      expect(create).not.toHaveBeenCalled();
    }
  });

  it("skips a condition with no source document, or whose source is gone", async () => {
    for (const over of [{ condition: { source_document_id: null } }, { source: null }]) {
      const { admin } = fakeAdmin(over);
      const create = vi.fn();
      await run(admin, create);
      expect(create).not.toHaveBeenCalled();
    }
  });

  it("while the file is held (an agreement waits to be read again), any document still on it alerts", async () => {
    // d2, a newer signed APS, waits to be re-read: d1's condition alerts as before 00206.
    const { admin } = fakeAdmin({ extra: [doc("d2", { read_status: "pending" })] });
    const create = vi.fn(async () => ({}) as never);
    expect(await run(admin, create)).toEqual({ sent: 1, errors: 0 });

    // A reading from before coSigned holds it too.
    const legacy = fakeAdmin({ extra: [doc("d2", { reading: { acceptanceDate: "2026-12-05" } })] });
    const create2 = vi.fn(async () => ({}) as never);
    expect(await run(legacy.admin, create2)).toEqual({ sent: 1, errors: 0 });
  });

  it("while the file is held, a condition whose source left the file still never alerts", async () => {
    const { admin } = fakeAdmin({ source: { deal_file_id: "f2" }, extra: [doc("d2", { read_status: "pending" })] });
    const create = vi.fn();
    await run(admin, create);
    expect(create).not.toHaveBeenCalled();
  });

  it("stamps only a condition that is still open", async () => {
    const { admin, log } = fakeAdmin();
    await run(admin, vi.fn(async () => ({}) as never));
    const stamp = log.find((w) => w.table === "deal_conditions" && "alert_sent_at" in w.payload && w.payload.alert_sent_at !== null)!;
    expect(stamp.filters).toContainEqual(["eq", "status", "open"]);
  });
});
