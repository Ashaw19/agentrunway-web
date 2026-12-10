import { describe, it, expect, vi } from "vitest";
import { alertDueAt, conditionAlertDue, sendConditionAlerts } from "@/lib/deals/condition-alerts";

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

function fakeAdmin() {
  const updates: Array<Record<string, unknown>> = [];
  const condition = {
    id: "c1", user_id: "u1", deal_file_id: "f1", kind: "inspection", label: "Home inspection",
    status: "open", deadline: "2026-12-15", alert_sent_at: null,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain = (table: string): any => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {};
    for (const m of ["select", "eq", "is", "not", "gte", "lte", "order", "limit"]) q[m] = () => q;
    q.update = (patch: Record<string, unknown>) => { updates.push(patch); return q; };
    q.maybeSingle = async () => ({
      data: table === "deal_files" ? { transaction_id: "t1", pipeline_deal_id: null } : { address: "12 Elm St" },
      error: null,
    });
    q.then = (res: (v: unknown) => unknown) =>
      Promise.resolve(table === "deal_conditions" && updates.length === 0 ? { data: [condition], error: null } : { data: null, error: null }).then(res);
    return q;
  };
  return { admin: { from: (t: string) => chain(t) } as never, updates };
}

describe("sendConditionAlerts", () => {
  const now = () => new Date("2026-12-14T14:00:00Z");
  it("creates one alert and stamps alert_sent_at", async () => {
    const { admin, updates } = fakeAdmin();
    const create = vi.fn(async () => ({}) as never);
    const r = await sendConditionAlerts(
      { admin, now, tokenForUser: async () => "tok", createAlert: create },
      { deadlineMs: Number.MAX_SAFE_INTEGER },
    );
    expect(r).toEqual({ sent: 1, errors: 0 });
    expect(create).toHaveBeenCalledTimes(1);
    const input = (create.mock.calls[0] as unknown as [string, { title: string; what: string }])[1];
    expect(input.title).toBe("Home inspection condition due tomorrow");
    expect(input.what).toContain("12 Elm St");
    expect(input.what).toContain("15 Dec 2026");
    expect(updates[0]).toHaveProperty("alert_sent_at");
  });
  it("skips a user with no Outlook connection and does not stamp", async () => {
    const { admin, updates } = fakeAdmin();
    const create = vi.fn();
    const r = await sendConditionAlerts(
      { admin, now, tokenForUser: async () => null, createAlert: create as never },
      { deadlineMs: Number.MAX_SAFE_INTEGER },
    );
    expect(r).toEqual({ sent: 0, errors: 0 });
    expect(create).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });
  it("counts a Graph failure and does not stamp", async () => {
    const { admin, updates } = fakeAdmin();
    const r = await sendConditionAlerts(
      { admin, now, tokenForUser: async () => "tok", createAlert: (async () => { throw new Error("boom"); }) as never },
      { deadlineMs: Number.MAX_SAFE_INTEGER },
    );
    expect(r).toEqual({ sent: 0, errors: 1 });
    expect(updates).toHaveLength(0);
  });
});
