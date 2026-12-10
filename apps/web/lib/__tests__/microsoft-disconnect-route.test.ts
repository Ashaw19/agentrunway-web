/**
 * POST /api/auth/microsoft/disconnect: removes the connection and the mail
 * sync state, so a reconnect starts intake fresh. Made-up ids, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const USER_ID = "00000000-0000-4000-8000-0000000000aa";
const calls: { client: string; table: string; op: string; filters: [string, unknown][] }[] = [];
let user: { id: string } | null = { id: USER_ID };
let syncDeleteError: { message: string } | null = null;

function chain(client: string, table: string) {
  const entry = { client, table, op: "", filters: [] as [string, unknown][] };
  const q: Record<string, unknown> = {};
  const result = () => {
    if (client === "admin" && table === "mail_sync_state" && entry.op === "delete") return { error: syncDeleteError };
    if (entry.op === "select") return { data: null, error: null };
    return { error: null };
  };
  q.select = () => { entry.op ||= "select"; return q; };
  q.delete = () => { entry.op = "delete"; return q; };
  q.eq = (col: string, v: unknown) => { entry.filters.push([col, v]); return q; };
  q.maybeSingle = async () => result();
  q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej);
  calls.push(entry);
  return q;
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user } }) },
    from: (t: string) => chain("user", t),
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: (t: string) => chain("admin", t) }),
}));
vi.mock("@/lib/microsoft/token-manager", () => ({ decrypt: (s: string) => s }));

import { POST } from "@/app/api/auth/microsoft/disconnect/route";

beforeEach(() => {
  calls.length = 0;
  user = { id: USER_ID };
  syncDeleteError = null;
});

describe("microsoft disconnect", () => {
  it("deletes the signed-in user's mail_sync_state rows with the admin client", async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    const del = calls.find((c) => c.table === "mail_sync_state" && c.op === "delete");
    expect(del).toBeDefined();
    expect(del!.client).toBe("admin");
    expect(del!.filters).toEqual([["user_id", USER_ID]]);
    expect(calls.some((c) => c.table === "email_connections" && c.op === "delete")).toBe(true);
  });

  it("touches nothing when signed out", async () => {
    user = null;
    const res = await POST();
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("reports a failure to clear the sync state", async () => {
    syncDeleteError = { message: "boom" };
    const res = await POST();
    expect(res.status).toBe(500);
  });
});
