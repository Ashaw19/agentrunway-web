/** Morning list routes, flag dismissal and clearAlerts. Made-up data only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const { state, buildMorningList, rate } = vi.hoisted(() => ({
  state: { user: true as boolean, tables: {} as Record<string, Row[]>, updates: [] as Array<{ table: string; patch: Row; eq: Record<string, unknown> }>, inserts: [] as Array<{ table: string; row: Row }> },
  buildMorningList: vi.fn(),
  rate: { allowed: true },
}));

/** A tiny chain: update/select/eq/in/maybeSingle, upsert; writes recorded. */
function fakeAdmin() {
  return {
    from(table: string) {
      const eq: Record<string, unknown> = {};
      let patch: Row | null = null;
      let ins: string[] | null = null;
      const rows = () => (state.tables[table] ?? []).filter((r) => Object.entries(eq).every(([k, v]) => r[k] === v) && (!ins || ins.includes(r.source_id as string)));
      const chain: Record<string, unknown> = {
        select: () => chain,
        update: (p: Row) => { patch = p; return chain; },
        upsert: (row: Row) => { state.inserts.push({ table, row }); return Promise.resolve({ error: null }); },
        eq: (k: string, v: unknown) => { eq[k] = v; return chain; },
        in: (k: string, v: string[]) => { if (k === "source_id") ins = v; return chain; },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (res: (v: unknown) => unknown) => {
          const hit = rows();
          if (patch) { for (const r of hit) Object.assign(r, patch); state.updates.push({ table, patch, eq: { ...eq } }); }
          return Promise.resolve({ data: hit, error: null }).then(res);
        },
      };
      return chain;
    },
  };
}

vi.mock("@/lib/supabase/request-user", () => ({
  getRequestUser: async () => (state.user ? { user: { id: "user-1" }, supabase: {} } : null),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => fakeAdmin() }));
vi.mock("@/lib/mail/morning-list", () => ({ buildMorningList }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: rate.allowed }),
  rateLimitHeaders: () => ({ "Retry-After": "30" }),
}));
vi.mock("@/lib/microsoft/alert-calendar", () => ({ deleteAlert: async () => undefined }));
vi.mock("@/lib/mail/outlook-token", () => ({ outlookTokenForUser: () => async () => "tok" }));

import { GET } from "@/app/api/assistant/morning-list/route";
import { POST as DONE } from "@/app/api/assistant/morning-list/done/route";
import { POST as DISMISS } from "@/app/api/assistant/flags/dismiss/route";
import { clearAlerts } from "@/lib/mail/clear-alerts";

const FLAG = "8f2d6c1e-4b7a-4c3d-9e1f-2a3b4c5d6e7f";
const post = (url: string, body: unknown) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

beforeEach(() => {
  state.user = true;
  state.updates = [];
  state.inserts = [];
  state.tables = {
    assistant_flags: [{ id: FLAG, user_id: "user-1", status: "open" }],
    assistant_alerts: [{ id: "al1", user_id: "user-1", kind: "flag", source_id: FLAG, event_id: "ev1", status: "sent" }],
    user_settings: [{ user_id: "user-1", assistant_list_done_at: null }],
  };
  buildMorningList.mockReset();
  buildMorningList.mockResolvedValue({ since: "2026-12-10T00:00:00.000Z", questions: [], emails: [] });
  rate.allowed = true;
});

describe("GET /api/assistant/morning-list", () => {
  it("401 without a user", async () => {
    state.user = false;
    expect((await GET(new Request("http://localhost/api/assistant/morning-list"))).status).toBe(401);
    expect(buildMorningList).not.toHaveBeenCalled();
  });

  it("returns the builder's list for the request user, uncached", async () => {
    const res = await GET(new Request("http://localhost/api/assistant/morning-list"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ since: "2026-12-10T00:00:00.000Z", questions: [], emails: [] });
    expect(buildMorningList.mock.calls[0]![1]).toBe("user-1");
  });

  it("429 when rate limited", async () => {
    rate.allowed = false;
    expect((await GET(new Request("http://localhost/api/assistant/morning-list"))).status).toBe(429);
  });
});

describe("POST /api/assistant/morning-list/done", () => {
  it("401 without a user", async () => {
    state.user = false;
    expect((await DONE(post("http://localhost/x", {}))).status).toBe(401);
  });

  it("429 when rate limited, and nothing changes", async () => {
    rate.allowed = false;
    expect((await DONE(post("http://localhost/x", {}))).status).toBe(429);
    expect(state.updates).toHaveLength(0);
  });

  it("sets assistant_list_done_at to now for the session user only", async () => {
    const res = await DONE(post("http://localhost/x", { userId: "someone-else" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const u = state.updates.find((x) => x.table === "user_settings")!;
    expect(u.eq).toEqual({ user_id: "user-1" });
    expect(Date.now() - Date.parse(u.patch.assistant_list_done_at as string)).toBeLessThan(5000);
  });

  it("creates the settings row when the user has none", async () => {
    state.tables.user_settings = [];
    const res = await DONE(post("http://localhost/x", {}));
    expect(res.status).toBe(200);
    const ins = state.inserts.find((x) => x.table === "user_settings")!;
    expect(ins.row.user_id).toBe("user-1");
    expect(typeof ins.row.assistant_list_done_at).toBe("string");
  });
});

describe("POST /api/assistant/flags/dismiss", () => {
  it("401 without a user, 400 on a bad body", async () => {
    state.user = false;
    expect((await DISMISS(post("http://localhost/x", { flagId: FLAG }))).status).toBe(401);
    state.user = true;
    expect((await DISMISS(post("http://localhost/x", { flagId: "nope" }))).status).toBe(400);
    expect((await DISMISS(post("http://localhost/x", "not json"))).status).toBe(400);
  });

  it("429 when rate limited, and the flag stays open", async () => {
    rate.allowed = false;
    expect((await DISMISS(post("http://localhost/x", { flagId: FLAG }))).status).toBe(429);
    expect(state.tables.assistant_flags![0]!.status).toBe("open");
  });

  it("dismisses the flag and clears its alert", async () => {
    const res = await DISMISS(post("http://localhost/x", { flagId: FLAG }));
    expect(res.status).toBe(200);
    expect(state.tables.assistant_flags![0]!.status).toBe("dismissed");
    expect(state.tables.assistant_alerts![0]!.status).toBe("cleared");
  });

  it("404 for another user's flag, and nothing changes", async () => {
    state.tables.assistant_flags![0]!.user_id = "user-2";
    const res = await DISMISS(post("http://localhost/x", { flagId: FLAG }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "That note is already gone." });
    expect(state.tables.assistant_flags![0]!.status).toBe("open");
    expect(state.tables.assistant_alerts![0]!.status).toBe("sent");
  });
});

describe("clearAlerts", () => {
  it("deletes a sent alert from Outlook (404 fine) then marks it cleared; pending skips Outlook", async () => {
    state.tables.assistant_alerts!.push({ id: "al2", user_id: "user-1", kind: "flag", source_id: "f2", event_id: null, status: "pending" });
    const del = vi.fn().mockResolvedValue(undefined);
    await clearAlerts(fakeAdmin() as never, "user-1", "flag", [FLAG, "f2"], async () => "tok", del);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith("tok", "ev1");
    expect(state.tables.assistant_alerts!.map((a) => a.status)).toEqual(["cleared", "cleared"]);
  });

  it("leaves a sent alert when there is no token, and never throws", async () => {
    const del = vi.fn();
    await expect(clearAlerts(fakeAdmin() as never, "user-1", "flag", [FLAG], async () => null, del)).resolves.toBeUndefined();
    expect(del).not.toHaveBeenCalled();
    expect(state.tables.assistant_alerts![0]!.status).toBe("sent");
  });
});
