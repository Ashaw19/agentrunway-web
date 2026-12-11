/** Andrew's Yes / No to trusting a saved person on closing dates, and its route. Made-up data only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, rateCalls } = vi.hoisted(() => ({
  state: { user: true as boolean, allowed: true as boolean },
  rateCalls: [] as unknown[][],
}));

type Row = Record<string, unknown>;

/** A fake admin client over one work_contacts array: update / select with eq and is filters. */
function fakeAdmin(rows: Row[], fail = false) {
  return {
    from: () => {
      let op: "select" | "update" = "select";
      let patch: Row = {};
      const filters: Array<(r: Row) => boolean> = [];
      const run = () => {
        if (fail) return { data: null, error: { code: "XX" } };
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === "update") for (const r of hit) Object.assign(r, patch);
        return { data: hit.map((r) => ({ id: r.id })), error: null };
      };
      const q: Record<string, unknown> = {
        update: (p: Row) => ((op = "update"), (patch = p), q),
        select: () => q,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
        maybeSingle: async () => {
          const { data, error } = run();
          return { data: data?.[0] ?? null, error };
        },
        then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  } as never;
}

const sharedRows: Row[] = [];

vi.mock("@/lib/supabase/request-user", () => ({
  getRequestUser: async () => (state.user ? { user: { id: "user-1" }, supabase: {} } : null),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => fakeAdmin(sharedRows) }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: async (...args: unknown[]) => (rateCalls.push(args), { allowed: state.allowed }),
  rateLimitHeaders: () => ({ "Retry-After": "30" }),
}));

import { answerContactTrust } from "@/lib/mail/contact-trust";
import { POST } from "@/app/api/assistant/contacts/trust/route";

const ID = "8f2d6c1e-4b7a-4c3d-9e1f-2a3b4c5d6e7f";
const NOW = new Date("2026-12-11T15:00:00.000Z");
const person = (over: Row = {}): Row => ({ id: ID, user_id: "user-1", confirmed_at: null, trust_declined_at: null, ...over });

describe("answerContactTrust", () => {
  it("Yes sets confirmed_at; No sets trust_declined_at", async () => {
    const yes = [person()];
    expect(await answerContactTrust(fakeAdmin(yes), "user-1", ID, true, NOW)).toBe("answered");
    expect(yes[0]).toMatchObject({ confirmed_at: NOW.toISOString(), trust_declined_at: null });
    const no = [person()];
    expect(await answerContactTrust(fakeAdmin(no), "user-1", ID, false, NOW)).toBe("answered");
    expect(no[0]).toMatchObject({ confirmed_at: null, trust_declined_at: NOW.toISOString() });
  });

  it("never flips an answer already given", async () => {
    const rows = [person({ trust_declined_at: "2026-12-10T12:00:00.000Z" })];
    expect(await answerContactTrust(fakeAdmin(rows), "user-1", ID, true, NOW)).toBe("already");
    expect(rows[0]).toMatchObject({ confirmed_at: null, trust_declined_at: "2026-12-10T12:00:00.000Z" });
  });

  it("another user's person, or none, is gone and untouched", async () => {
    const rows = [person({ user_id: "other-user" })];
    expect(await answerContactTrust(fakeAdmin(rows), "user-1", ID, true, NOW)).toBe("gone");
    expect(rows[0]!.confirmed_at).toBeNull();
  });

  it("throws on a database error", async () => {
    await expect(answerContactTrust(fakeAdmin([person()], true), "user-1", ID, true, NOW)).rejects.toThrow(/work_contacts/);
  });
});

function post(body: unknown) {
  return POST(new Request("http://localhost/api/assistant/contacts/trust", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

describe("POST /api/assistant/contacts/trust", () => {
  beforeEach(() => {
    state.user = true;
    state.allowed = true;
    rateCalls.length = 0;
    sharedRows.splice(0, Infinity, person());
  });

  it("401 signed out; 429 rate limited; 400 on a bad body", async () => {
    state.user = false;
    expect((await post({ contactId: ID, trust: true })).status).toBe(401);
    state.user = true;
    state.allowed = false;
    expect((await post({ contactId: ID, trust: true })).status).toBe(429);
    state.allowed = true;
    for (const body of ["not json", { contactId: "nope", trust: true }, { contactId: ID, trust: "yes" }, { contactId: ID }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(sharedRows[0]!.confirmed_at).toBeNull();
  });

  it("200 answers for the signed-in user (never a user id from the body), and 200 again when already answered", async () => {
    const res = await post({ contactId: ID, trust: true, userId: "someone-else" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(sharedRows[0]!.confirmed_at).toEqual(expect.any(String));
    expect((await post({ contactId: ID, trust: false })).status).toBe(200);
    expect(sharedRows[0]!.trust_declined_at).toBeNull();
    expect(rateCalls[0]).toEqual(["user-1", "assistant_contact_trust", 120, 60]);
  });

  it("404 when the person is gone", async () => {
    sharedRows.splice(0);
    const res = await post({ contactId: ID, trust: true });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "That person is no longer saved." });
  });
});
