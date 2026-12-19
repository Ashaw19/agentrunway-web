import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_CONSENT_VERSION } from "@/lib/types/organizations";

// Creating a team, inviting, leaving and coming back, run against an
// in-memory database that keeps the rules these actions rely on (00117, 00217,
// 00219): a signed-in user can't insert an organization, a membership or an
// audit entry, and can't read billing columns. The same rules are checked on a
// real Postgres in scripts/db/behavior-checks.sql.

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  me: "leader" as string,
  tables: {} as Record<string, Row[]>,
  failOn: null as null | { table: string; op: string },
  userSelects: [] as { table: string; columns: string }[],
  seq: 0,
}));

const UNIQUE: Record<string, string[][]> = {
  organizations: [["slug"]],
  organization_members: [["org_id", "user_id"]],
  organization_invitations: [["org_id", "email"], ["token"]],
};
const SERVER_ONLY = ["organizations", "organization_members", "security_audit_log"];

function client(server: boolean) {
  const from = (table: string) => {
    const rows = (h.tables[table] ??= []);
    const filters: ((r: Row) => boolean)[] = [];
    let op = "select";
    let payload: Row[] = [];
    let conflict: string[] = [];
    let head = false;

    const run = (): { data: Row[] | null; count: number; error: { code: string; message: string } | null } => {
      const fail = (code: string, message: string) => ({ data: null, count: 0, error: { code, message } });
      if (h.failOn?.table === table && h.failOn.op === op) return fail("XX000", "the database said no");
      if (!server && op === "insert" && SERVER_ONLY.includes(table)) return fail("42501", `permission denied for table ${table}`);
      if (op === "insert" || op === "upsert") {
        const out: Row[] = [];
        for (const p of payload) {
          const same = (keys: string[]) => rows.find((r) => keys.every((k) => r[k] === p[k]));
          const existing = op === "upsert" ? same(conflict) : undefined;
          if (existing) { out.push(Object.assign(existing, p)); continue; }
          if ((UNIQUE[table] ?? []).some((keys) => keys.every((k) => p[k] !== undefined) && same(keys))) {
            return fail("23505", "duplicate key value violates unique constraint");
          }
          const made: Row = { id: `${table}-${++h.seq}`, ...p };
          rows.push(made);
          out.push(made);
        }
        return { data: out, count: out.length, error: null };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") hit.forEach((r) => Object.assign(r, payload[0], { updated_at: new Date().toISOString() }));
      if (op === "delete") h.tables[table] = rows.filter((r) => !hit.includes(r));
      const joined = hit.map((r) => ({ ...r, organizations: (h.tables.organizations ?? []).find((o) => o.id === r.org_id) }));
      return { data: head ? null : joined, count: hit.length, error: null };
    };
    const one = (strict: boolean) => {
      const { data, error } = run();
      if (error) return { data: null, error };
      const first = data?.[0] ?? null;
      return { data: first, error: strict && !first ? { code: "PGRST116", message: "no rows" } : null };
    };
    const q: Record<string, unknown> = {
      select: (columns = "*", opts?: { head?: boolean }) => {
        if (!server) h.userSelects.push({ table, columns });
        head = Boolean(opts?.head);
        return q;
      },
      insert: (p: Row | Row[]) => { op = "insert"; payload = [p].flat(); return q; },
      upsert: (p: Row | Row[], o: { onConflict: string }) => { op = "upsert"; payload = [p].flat(); conflict = o.onConflict.split(","); return q; },
      update: (p: Row) => { op = "update"; payload = [p]; return q; },
      delete: () => { op = "delete"; return q; },
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; },
      neq: (c: string, v: unknown) => { filters.push((r) => r[c] !== v); return q; },
      in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return q; },
      is: (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return q; },
      gt: (c: string, v: string) => { filters.push((r) => String(r[c]) > v); return q; },
      limit: () => q,
      order: () => q,
      single: async () => one(true),
      maybeSingle: async () => one(false),
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
    };
    return q;
  };
  return {
    from,
    auth: {
      getUser: async () => ({ data: { user: { id: h.me } } }),
      admin: { getUserById: async (id: string) => ({ data: { user: { id, email: `${id}@example.com` } } }) },
    },
  };
}

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => client(false) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => client(true) }));
vi.mock("@/lib/resend", () => ({ resend: null, FROM_ADDRESS: "test" }));
vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [] }) }));

const actions = await import("@/lib/actions/org-actions");

const BILLING = ["stripe_customer_id", "stripe_subscription_id", "stripe_price_id", "billing_email"];
const ORG = "org-1";
const member = (user_id: string, over: Row = {}): Row => ({
  id: `m-${user_id}`, org_id: ORG, user_id, role: "agent", status: "active", data_sharing_tier: "tier2",
  consent_granted_at: "2026-01-01T00:00:00Z", consent_version: CURRENT_CONSENT_VERSION, joined_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
});
const rowFor = (user: string) => h.tables.organization_members.find((m) => m.user_id === user);
const invitation = () => h.tables.organization_invitations[0];
const audit = () => h.tables.security_audit_log.map((a) => a.action);

beforeEach(() => {
  h.me = "leader";
  h.failOn = null;
  h.userSelects = [];
  h.tables = {
    organizations: [{ id: ORG, name: "Test Team", type: "team", slug: "test-team", owner_id: "leader", max_seats: 10 }],
    organization_members: [member("leader", { role: "owner" }), member("agent")],
    organization_invitations: [],
    security_audit_log: [],
    user_settings: [],
  };
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
});

describe("creating a team", () => {
  it("creates the team and its owner, and never asks for the billing columns", async () => {
    h.me = "newcomer";
    const { data, error } = await actions.createOrganization("New Team", "team", "New Team");
    expect(error).toBeNull();
    expect(h.tables.organizations.find((o) => o.id === data?.id)).toEqual({
      id: data?.id, name: "New Team", slug: "new-team", type: "team", owner_id: "newcomer",
    });
    expect(rowFor("newcomer")).toMatchObject({ org_id: data?.id, role: "owner", status: "active" });
    expect(audit()).toEqual(["settings_changed"]);

    const source = readFileSync(join(__dirname, "../actions/org-actions.ts"), "utf8");
    const create = source.slice(source.indexOf("export async function createOrganization"), source.indexOf("// ── 2."));
    expect(create).toContain(".select(ORG_PUBLIC_COLUMNS)");
    expect(create).not.toMatch(/\.select\(\)/);
    for (const { table, columns } of h.userSelects.filter((s) => s.table === "organizations")) {
      for (const col of [...BILLING, "*"]) expect(columns, `${table} read`).not.toContain(col);
    }
  });

  it("leaves nothing behind when the owner can't be added", async () => {
    h.me = "newcomer";
    h.failOn = { table: "organization_members", op: "insert" };
    const { data, error } = await actions.createOrganization("New Team", "team", "New Team");
    expect(data).toBeNull();
    expect(error).toBe("Failed to create organization");
    expect(h.tables.organizations.map((o) => o.id)).toEqual([ORG]);
    expect(audit()).toEqual([]);
  });

  it("says so when the slug is taken", async () => {
    h.me = "newcomer";
    expect((await actions.createOrganization("Test Team", "team", "test-team")).error).toBe("This slug is already taken");
  });
});

describe("coming back to a team", () => {
  const EMAIL = "agent@example.com";

  it("a removed member can be invited again, and consents again before anything is shared", async () => {
    // Joined through an invitation, which is marked accepted.
    h.tables.organization_invitations = [{
      id: "inv-1", org_id: ORG, email: EMAIL, role: "agent", token: "old-token",
      accepted_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-15T00:00:00Z",
    }];
    expect((await actions.removeMember(ORG, "agent")).error).toBeNull();
    expect(rowFor("agent")?.status).toBe("departed");

    expect((await actions.inviteMembers(ORG, [" Agent@Example.com "], "agent")).error).toBeNull();
    expect(h.tables.organization_invitations).toHaveLength(1);
    expect(invitation().accepted_at).toBeNull();
    expect(invitation().token).toMatch(/^[0-9a-f]{64}$/);
    const days = (Date.parse(String(invitation().expires_at)) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThan(14.1);

    h.me = "agent";
    expect((await actions.acceptInvitation("old-token")).error).toBe("Invitation not found or already accepted");
    expect((await actions.acceptInvitation(String(invitation().token))).error).toBeNull();
    expect(h.tables.organization_members.filter((m) => m.user_id === "agent")).toHaveLength(1);
    expect(rowFor("agent")).toMatchObject({
      status: "pending", data_sharing_tier: "tier1", consent_granted_at: null, consent_version: null, joined_at: null,
    });

    expect((await actions.updateConsent(ORG, "tier1")).error).toBeNull();
    expect(rowFor("agent")).toMatchObject({ status: "active", consent_version: CURRENT_CONSENT_VERSION });
    expect(audit()).toEqual(["member_removed", "member_invited", "member_joined", "consent_granted"]);
  });

  it("comes back with the role on the new invitation, not the old one", async () => {
    h.tables.organization_members = [member("leader", { role: "owner" }), member("agent", { role: "admin", status: "departed" })];
    await actions.inviteMembers(ORG, [EMAIL], "agent");
    h.me = "agent";
    await actions.acceptInvitation(String(invitation().token));
    expect(rowFor("agent")?.role).toBe("agent");
  });

  it.each(["active", "pending", "suspended"])("a member who is %s can't be invited over the top", async (status) => {
    h.tables.organization_members = [member("leader", { role: "owner" }), member("agent", { status })];
    expect((await actions.inviteMembers(ORG, [EMAIL], "admin")).error).toBe(`Already on the team: ${EMAIL}. No invitations were sent.`);
    expect(h.tables.organization_invitations).toEqual([]);
  });

  it.each(["removed", "left"])("an invitation sent before they %s doesn't bring them back", async (how) => {
    h.tables.organization_invitations = [{
      id: "inv-1", org_id: ORG, email: EMAIL, role: "admin", token: "t", invited_by: "leader",
      accepted_at: null, created_at: "2026-01-01T00:00:00Z", expires_at: "2999-01-01T00:00:00Z",
    }];
    if (how === "left") h.me = "agent";
    const gone = how === "left" ? await actions.leaveOrganization(ORG) : await actions.removeMember(ORG, "agent");
    expect(gone.error).toBeNull();
    h.me = "agent";
    expect((await actions.acceptInvitation("t")).error).toMatch(/from before you left the team/);
    expect(rowFor("agent")?.status).toBe("departed");
  });

  it("a removed leader can't use an invitation they wrote for themselves", async () => {
    h.tables.organization_members = [member("leader", { role: "owner" }), member("agent", { role: "admin", status: "departed", updated_at: "2026-02-01T00:00:00Z" })];
    h.tables.organization_invitations = [{
      id: "inv-1", org_id: ORG, email: EMAIL, role: "admin", token: "t", invited_by: "agent",
      accepted_at: null, created_at: "2999-01-01T00:00:00Z", expires_at: "2999-01-01T00:00:00Z",
    }];
    h.me = "agent";
    expect((await actions.acceptInvitation("t")).error).toMatch(/invitation you sent yourself/);
    expect(rowFor("agent")?.status).toBe("departed");
  });

  it.each([{ status: "departed" }, { role: "agent" }])("an invitation stops working once its sender is %o", async (now) => {
    h.tables.organization_members = [member("leader", { role: "owner" }), member("admin", { role: "admin", ...now })];
    h.tables.organization_invitations = [{
      id: "inv-1", org_id: ORG, email: "second@example.com", role: "admin", token: "t", invited_by: "admin",
      accepted_at: null, created_at: "2026-01-01T00:00:00Z", expires_at: "2999-01-01T00:00:00Z",
    }];
    h.me = "second";
    expect((await actions.acceptInvitation("t")).error).toMatch(/no longer leads the team/);
    expect(rowFor("second")).toBeUndefined();
  });

  it("sending an open invitation again doesn't take a second seat", async () => {
    h.tables.organizations[0].max_seats = 3;
    expect((await actions.inviteMembers(ORG, ["new@example.com"])).error).toBeNull();
    expect((await actions.inviteMembers(ORG, ["new@example.com"])).error).toBeNull();
    expect((await actions.inviteMembers(ORG, ["other@example.com"])).error).toMatch(/exceed the 3 seat limit/);
  });

  it("an open invitation can't lift a suspension", async () => {
    h.tables.organization_members = [member("leader", { role: "owner" }), member("agent", { status: "suspended" })];
    h.tables.organization_invitations = [{ id: "inv-1", org_id: ORG, email: EMAIL, role: "admin", token: "t", invited_by: "leader", accepted_at: null, expires_at: "2999-01-01T00:00:00Z" }];
    h.me = "agent";
    expect((await actions.acceptInvitation("t")).error).toBe("You are already a member of this organization");
    expect(rowFor("agent")).toMatchObject({ status: "suspended", role: "agent" });
  });

  it("an agent can't invite anyone", async () => {
    h.me = "agent";
    expect((await actions.inviteMembers(ORG, ["x@example.com"])).error).toBe("Only admins can invite members");
  });
});

describe("the audit log", () => {
  it("is written by the server, so a member leaving is recorded too", async () => {
    h.me = "agent";
    expect((await actions.leaveOrganization(ORG)).error).toBeNull();
    expect(h.tables.security_audit_log).toEqual([
      expect.objectContaining({ org_id: ORG, actor_id: "agent", action: "member_departed", target_user_id: "agent" }),
    ]);
  });

  it("records nothing when nothing changed", async () => {
    h.tables.organization_members = [member("leader", { role: "owner" }), member("agent", { status: "departed" })];
    expect((await actions.removeMember(ORG, "agent")).error).toBe("Not a member of this organization");
    h.me = "agent";
    expect((await actions.leaveOrganization(ORG)).error).toBe("Not a member of this organization");
    expect((await actions.updateConsent(ORG, "tier2")).error).toBe("Not a member of this organization");
    h.tables.organization_members[1].status = "suspended";
    expect((await actions.updateConsent(ORG, "tier2")).error).toBe("Not a member of this organization");
    expect(h.tables.security_audit_log).toEqual([]);
  });

  it("a failed write doesn't undo the action", async () => {
    h.failOn = { table: "security_audit_log", op: "insert" };
    expect((await actions.removeMember(ORG, "agent")).error).toBeNull();
    expect(rowFor("agent")?.status).toBe("departed");
  });

  it("has one writer in the code, and it uses the service role", () => {
    const source = readFileSync(join(__dirname, "../actions/org-actions.ts"), "utf8");
    expect(source.match(/from\("security_audit_log"\)\s*\.?insert/g)).toHaveLength(1);
    expect(source).toContain('createAdminClient().from("security_audit_log").insert');
  });
});

describe("the migrations", () => {
  const dir = join(__dirname, "../../supabase/migrations");
  const sql = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
    .map((f) => readFileSync(join(dir, f), "utf8").replace(/^\s*--.*$/gm, "")).join("\n").toLowerCase();

  it.each(["security_audit_log", "organizations"])("leave no way for a signed-in user to insert into %s", (table) => {
    const live = new Map<string, string>();
    const re = new RegExp(`(create|drop) policy (?:if exists )?"?([\\w ]+?)"?\\s+on (?:public\\.)?${table}\\b([^;]*);`, "g");
    for (const [, verb, name, body] of sql.matchAll(re)) {
      if (verb === "drop") live.delete(name);
      else live.set(name, body);
    }
    const writers = [...live].filter(([, b]) => !/as restrictive/.test(b) && (/for (insert|all)\b/.test(b) || !/\bfor \w+/.test(b)));
    expect(writers.map(([n]) => n)).toEqual([]);
    const revoked = sql.lastIndexOf(`on public.${table} from authenticated, anon`);
    expect(sql.slice(revoked - 60, revoked)).toMatch(/revoke insert/);
    expect(sql.slice(revoked)).not.toMatch(new RegExp(`grant [^;]*\\b(insert|all)\\b[^;]* on (?:table )?(?:public\\.)?${table}\\b`));
  });

  it("add up a month's deals before building GCI by month", () => {
    const fn = sql.slice(sql.lastIndexOf("function private.org_member_performance(p_org_id")).split("$$")[1].replace(/\s+/g, " ");
    expect(fn).toContain("jsonb_object_agg(by_month.month, by_month.gci)");
    expect(fn).toMatch(/group by 1 \) by_month/);
  });
});
