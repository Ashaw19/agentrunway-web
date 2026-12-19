import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CURRENT_CONSENT_VERSION,
  DATA_SHARING_TIER_LABELS,
  ORG_LEADER_ROLES,
  ORG_MEMBER_ROLE_LABELS,
  TEAM_SHARING_DISCLOSURE,
  isOrgLeader,
  type OrgMemberRole,
  type OrgTeamAverages,
} from "@/lib/types/organizations";
import { buildTeamContext, loadTeamContext, type TeamPerformanceRow } from "@/lib/ai/team-context";

// Team privacy (00217). A member's figures are for the team's leaders and
// that member. The role checks against a real Postgres are in
// scripts/db/behavior-checks.sql (the db-functions CI job); the tests here
// cover the app and read the migrations as text, so a later migration or page
// can't quietly undo the rule.

const WEB = join(__dirname, "../..");
const MIGRATIONS = join(WEB, "supabase/migrations");
const ROLES = Object.keys(ORG_MEMBER_ROLE_LABELS) as OrgMemberRole[];
const LEADERS = ["owner", "admin", "team_leader"];

// ── Migrations as text: what the LATEST definition of each thing says ───────

const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const sqlOf = (file: string) =>
  readFileSync(join(MIGRATIONS, file), "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n")
    .toLowerCase();
const allSql = files.map((file) => ({ file, sql: sqlOf(file) }));

/** The last CREATE FUNCTION for a name, header and body. */
function latestFunction(name: string): string {
  const re = new RegExp(
    `create (?:or replace )?function (?:public\\.|private\\.)?${name}\\s*\\([\\s\\S]*?as (\\$\\w*\\$)[\\s\\S]*?\\1`,
    "g",
  );
  let found = "";
  for (const { sql } of allSql) for (const m of sql.matchAll(re)) found = m[0];
  expect(found, `no migration defines ${name}`).not.toBe("");
  return found.replace(/\s+/g, " ");
}

/** Policies still in force on a table, after every CREATE and DROP in order. */
function livePolicies(table: string): Map<string, string> {
  const re = new RegExp(
    `(create|drop) policy (?:if exists )?"?([\\w ]+?)"?\\s+on (?:public\\.)?${table}\\b([^;]*);`,
    "g",
  );
  const live = new Map<string, string>();
  for (const { sql } of allSql) {
    for (const [, verb, name, body] of sql.matchAll(re)) {
      if (verb === "drop") live.delete(name);
      else live.set(name, body.replace(/\s+/g, " "));
    }
  }
  return live;
}

function returnedColumns(fn: string): string[] {
  const start = fn.indexOf("returns table");
  let depth = 0;
  let end = fn.indexOf("(", start);
  const open = end;
  do {
    if (fn[end] === "(") depth++;
    if (fn[end] === ")") depth--;
    end++;
  } while (depth > 0);
  return fn
    .slice(open + 1, end - 1)
    .replace(/\([^)]*\)/g, "")
    .split(",")
    .map((c) => c.trim().split(" ")[0]);
}

describe("the database gives a member's figures to leaders and that member only", () => {
  it("uses the app's list of leader roles", () => {
    expect([...ORG_LEADER_ROLES]).toEqual(LEADERS);
    const fn = latestFunction("my_led_org_ids");
    const roles = [...(/m\.role in \(([^)]*)\)/.exec(fn)?.[1] ?? "").matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(roles).toEqual([...ORG_LEADER_ROLES]);
    expect(fn).toContain("m.user_id = (select auth.uid())");
    expect(fn).toContain("m.status = 'active'");
  });

  it("filters the performance rows by role", () => {
    const fn = latestFunction("org_agent_performance_rows");
    expect(fn).toContain("o.id in (select private.my_org_ids())");
    expect(fn).toMatch(
      /and \( o\.id in \(select private\.my_led_org_ids\(\)\) or p\.user_id = \(select auth\.uid\(\)\) \)/,
    );
  });

  it("never grants the unchecked function to anyone", () => {
    const all = allSql.map((m) => m.sql).join("\n");
    expect(all).toMatch(
      /revoke all on function private\.org_member_performance\(uuid\) from public, anon, authenticated, service_role/,
    );
    expect(all).not.toMatch(/grant [^;]*org_member_performance/);
  });

  it("returns averages with no person in them, each hidden below 3 other contributors", () => {
    for (const name of ["org_team_averages", "fn_org_team_averages"]) {
      expect(returnedColumns(latestFunction(name))).toEqual([
        "member_count", "avg_ytd_gci", "avg_deal_count", "avg_pipeline_count", "avg_pipeline_value",
      ]);
    }
    const fn = latestFunction("org_team_averages");
    // Averaged over the OTHER members. With the caller in the average, they
    // could edit their own figures until the rounding flips and read off the
    // others' total.
    expect(fn).toMatch(/with others as \( select [^()]* from private\.org_member_performance\(p_org_id\) p where p\.user_id <> \(select auth\.uid\(\)\) \)/);
    expect(fn).toContain("from others o");
    const averages = fn.match(/avg\(o\.\w+\)/g) ?? [];
    const gates = fn.match(/count\(\*\) filter \(where o\.\w+ > 0\) >= 3 then round\(avg\(/g) ?? [];
    expect(averages).toHaveLength(4);
    expect(gates).toHaveLength(4);
    expect(fn).toContain("p_org_id in (select private.my_org_ids())");
    expect(latestFunction("fn_org_team_averages")).toContain("security invoker");
  });

  it("keeps every policy on the team tables from reading organization_members itself", () => {
    // That is "infinite recursion detected in policy": until 00217 it failed
    // every signed-in read of these tables.
    for (const table of ["organization_members", "organizations", "organization_invitations", "security_audit_log", "recruitment_pages", "recruitment_applications"]) {
      const policies = livePolicies(table);
      expect(policies.size, table).toBeGreaterThan(0);
      for (const [name, body] of policies) {
        expect(body, `${table}: ${name}`).not.toMatch(/(?:from|join) (?:public\.)?organization_members/);
      }
    }
  });

  it("lets leaders, team_leader included, read the audit log and manage the team", () => {
    const led = "in (select private.my_led_org_ids())";
    expect(livePolicies("security_audit_log").get("audit_admin_read")).toContain(`org_id ${led}`);
    expect(livePolicies("organization_invitations").get("admin_manage_invitations")).toContain(`org_id ${led}`);
    expect(livePolicies("organizations").get("org_admin_update")).toContain(`id ${led}`);
    expect(livePolicies("organization_members").get("admin_or_self_update_member")).toContain(`org_id ${led}`);
  });

  it("opens recruitment pages and applicants to active leaders only", () => {
    const led = "in (select private.my_led_org_ids())";
    for (const table of ["recruitment_pages", "recruitment_applications"]) {
      // Restrictive policies (the sandbox block) only narrow access.
      const granting = [...livePolicies(table)].filter(([, body]) => !body.includes("as restrictive"));
      expect(granting.length, table).toBeGreaterThan(0);
      for (const [name, body] of granting) expect(body, name).toContain(`org_id ${led}`);
    }
  });

  it("lets a leader suspend only an active member, and change no one's role but others'", () => {
    const guard = latestFunction("guard_org_member_self_update");
    expect(guard).toContain("new.status = 'suspended' and old.status = 'active'");
    expect(guard).toContain("old.status = 'suspended' and old.consent_granted_at is not null");
    expect(guard).toContain("if v_is_self or not v_is_leader then");
  });

  it("keeps the audit log append-only", () => {
    for (const body of livePolicies("security_audit_log").values()) {
      expect(body).not.toMatch(/for (update|delete|all)/);
    }
  });

  it("has no way to insert a member directly, and leaves sharing to the member", () => {
    for (const body of livePolicies("organization_members").values()) {
      expect(body).not.toMatch(/for (insert|all)/);
    }
    const guard = latestFunction("guard_org_member_self_update");
    expect(guard).toMatch(/if not v_is_self and \( new\.data_sharing_tier is distinct from old\.data_sharing_tier or new\.consent_granted_at/);
  });

  it("lets the signed-in role edit only the settings page's columns on organizations", () => {
    const sql = allSql.find((m) => m.file.startsWith("00217"))!.sql;
    expect(sql).toContain("revoke update on public.organizations from authenticated, anon");
    const grants = allSql.flatMap((m) => [...m.sql.matchAll(/grant ([^;]*?) on (?:table )?(?:public\.)?organizations to ([^;]*authenticated[^;]*);/g)].map((g) => g[1]))
      .filter((g) => /^(update|all)\b|,\s*update\b/.test(g));
    expect(grants).toEqual(["update (name, anonymize_agents, org_goal_gci)"]);
  });
});

// ── The consent page says what is shared ────────────────────────────────────

describe("the consent wording covers exactly what leaders can read", () => {
  const SOURCES: Record<string, string> = {
    performance: "org_agent_performance_rows",
    activity: "fn_org_crm_activity_summary",
    pending: "fn_org_pending_deals_summary",
    expenses: "fn_org_expense_filing_status",
  };

  const shared = Object.entries(SOURCES).flatMap(([source, fn]) =>
    returnedColumns(latestFunction(fn))
      .filter((c) => !["org_id", "user_id"].includes(c))
      // Each report repeats the name the performance rows already disclose.
      .filter((c) => source === "performance" || c !== "agent_name")
      .map((c) => `${source}.${c}`),
  );
  const disclosed = [...TEAM_SHARING_DISCLOSURE.basic, ...TEAM_SHARING_DISCLOSURE.extended].flatMap((l) => l.columns);

  it("has a line for every column, and no line for a column that isn't shared", () => {
    expect([...disclosed].sort()).toEqual([...shared].sort());
  });

  it("puts exactly what the database keeps behind the opt-in under Extended", () => {
    expect(TEAM_SHARING_DISCLOSURE.extended.flatMap((l) => l.columns)).toEqual(["performance.monthly_gci"]);
    expect(latestFunction("org_member_performance")).toMatch(
      /case when om\.data_sharing_tier = 'tier2'::public\.data_sharing_tier then tx_agg\.monthly_gci else null::jsonb end/,
    );
  });

  it("doesn't promise to share an expense ratio", () => {
    expect(Object.values(DATA_SHARING_TIER_LABELS).join(" ")).not.toMatch(/expense/i);
    expect(TEAM_SHARING_DISCLOSURE.extended.map((l) => l.text).join(" ")).not.toMatch(/expense/i);
    expect(TEAM_SHARING_DISCLOSURE.never.join(" ")).toMatch(/expense ratios/i);
  });

  it("is what the consent page shows, under a new consent version", () => {
    const page = readFileSync(join(WEB, "app/(app)/consent/consent-content.tsx"), "utf8");
    expect(page).toContain("TEAM_SHARING_DISCLOSURE.basic");
    expect(page).toContain("TEAM_SHARING_DISCLOSURE.extended");
    expect(page).toContain("TEAM_SHARING_DISCLOSURE.never");
    expect(page).not.toMatch(/expense\s+ratio|visible to\s+admins/i);
    expect(CURRENT_CONSENT_VERSION).toBeGreaterThanOrEqual(2);
  });
});

// ── The app treats the same three roles as leaders, everywhere ──────────────

describe("leader roles in the app", () => {
  it.each(ROLES)("isOrgLeader(%s)", (role) => {
    expect(isOrgLeader(role)).toBe(LEADERS.includes(role));
  });
  it("is false with no role", () => {
    expect(isOrgLeader(null)).toBe(false);
    expect(isOrgLeader(undefined)).toBe(false);
  });

  it("has no page or route with its own list", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (["node_modules", ".next", "__tests__"].includes(entry)) continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry)) {
          const src = readFileSync(path, "utf8");
          if (/"owner",\s*"admin"|role === "owner" \|\| [\w.]*role === "admin"/.test(src)) offenders.push(relative(WEB, path));
        }
      }
    };
    for (const dir of ["app", "components", "lib"]) walk(join(WEB, dir));
    expect(offenders).toEqual([]);
  });
});

// ── /org and the chat, for each role ────────────────────────────────────────

const ME = "user-me";
const TEAMMATE = "user-teammate";
const row = (user_id: string, agent_name: string, over: Partial<TeamPerformanceRow> = {}): TeamPerformanceRow => ({
  user_id, agent_name, role: "agent", ytd_gci: 40_000, deal_count: 4, pipeline_count: 3, pipeline_value: 20_000, goal_gci: 100_000, ...over,
});
// The whole team, as if the database had leaked it: the app must not pass a
// teammate on even then.
const TEAM = [row(ME, "Me Myself"), row(TEAMMATE, "Zebulon Quill", { role: "owner", ytd_gci: 98_765, deal_count: 0, pipeline_count: 0 })];
const AVERAGES: OrgTeamAverages = {
  member_count: 7, avg_ytd_gci: 55_000, avg_deal_count: 4.5, avg_pipeline_count: 3, avg_pipeline_value: 20_000,
};

const state = vi.hoisted(() => ({
  role: "agent" as string,
  queries: [] as { target: string; filters: Record<string, unknown> }[],
  respond: (_target: string, _filters: Record<string, unknown>): unknown => null,
}));

function fakeSupabase() {
  const query = (target: string) => {
    const filters: Record<string, unknown> = {};
    state.queries.push({ target, filters });
    const result = () => ({ data: state.respond(target, filters), count: 7, error: null });
    const q: Record<string, unknown> = {
      select: () => q,
      limit: () => q,
      eq: (column: string, value: unknown) => { filters[column] = value; return q; },
      maybeSingle: async () => {
        const { data } = result();
        return { data: Array.isArray(data) ? data[0] ?? null : data, error: null };
      },
      then: (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail),
    };
    return q;
  };
  return {
    auth: { getUser: async () => ({ data: { user: { id: ME } } }) },
    from: query,
    rpc: (fn: string) => query(fn),
  };
}

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => fakeSupabase() }));
vi.mock("@/lib/org-context", () => ({
  getOrgContext: async () => ({
    org: { id: "org-1", name: "Test Team", type: "team", anonymize_agents: false, org_goal_gci: null },
    membership: { role: state.role },
    isAdmin: isOrgLeader(state.role),
    isOwner: state.role === "owner",
  }),
}));
vi.mock("@/app/(app)/org/org-dashboard-content", () => ({ OrgDashboardContent: function OrgDashboardContent() { return null; } }));

beforeEach(() => {
  state.queries = [];
  state.respond = (target, filters) => {
    if (target === "org_agent_performance") return TEAM.filter((r) => !filters.user_id || r.user_id === filters.user_id);
    if (target === "fn_org_team_averages") return AVERAGES;
    if (target === "fn_org_crm_activity_summary") return TEAM.map((r) => ({ user_id: r.user_id, total_activities: 10 }));
    return null;
  };
});

describe("/org", () => {
  const open = async (role: string) => {
    state.role = role;
    const { default: OrgPage } = await import("@/app/(app)/org/page");
    return (await OrgPage()) as ReactElement<Record<string, unknown>>;
  };

  it.each(LEADERS)("shows a %s the team dashboard", async (role) => {
    const page = await open(role);
    expect((page.type as { name: string }).name).toBe("OrgDashboardContent");
    expect(page.props.performance).toHaveLength(2);
  });

  it("shows a plain agent their own figures and averages, with no leaderboard and no teammate", async () => {
    const page = await open("agent");
    expect((page.type as { name: string }).name).toBe("OrgMemberView");
    expect(state.queries.find((q) => q.target === "org_agent_performance")?.filters.user_id).toBe(ME);

    const html = renderToStaticMarkup(page);
    expect(html).toContain("$40,000");
    expect(html).toContain("$55,000");
    expect(html).not.toMatch(/leaderboard/i);
    expect(JSON.stringify(page.props) + html).not.toMatch(/Zebulon|98,?765|user-teammate/);
  });

  it("says so when an average is hidden", async () => {
    const base = state.respond;
    state.respond = (t, f) => t === "fn_org_team_averages"
      ? { member_count: 7, avg_ytd_gci: null, avg_deal_count: null, avg_pipeline_count: null, avg_pipeline_value: null }
      : base(t, f);
    const html = renderToStaticMarkup(await open("agent"));
    expect(html.match(/Not shown yet/g)).toHaveLength(4);
  });
});

describe("Flight Crew team context", () => {
  const input = { userId: ME, teamName: "Test Team", rows: TEAM, averages: AVERAGES, activity: [], seasonalFraction: 0.5 };

  it.each(LEADERS)("gives a %s the named team", (role) => {
    const text = buildTeamContext({ ...input, role });
    expect(text).toContain("Team Leader: Zebulon");
    expect(text).toContain("[INACTIVE MEMBERS] 1 of 1 agents (Zebulon)");
  });

  it("gives a plain agent averages only, even if teammates' rows were passed in", () => {
    const text = buildTeamContext({ ...input, role: "agent" });
    expect(text).toContain("Teammates' Avg YTD GCI: $55,000");
    expect(text).not.toMatch(/Zebulon|98,?765|INACTIVE MEMBERS|Team Leader:/);
    expect(text).toContain("never guess or work one out");
  });

  it("doesn't turn a hidden average into $0", () => {
    const hidden = { member_count: 7, avg_ytd_gci: null, avg_deal_count: null, avg_pipeline_count: null, avg_pipeline_value: null };
    const text = buildTeamContext({ ...input, role: "agent", averages: hidden });
    expect(text).toContain("not available yet");
    expect(text).not.toMatch(/Avg|\$0\b/);
  });

  it("reads only what the role may read", async () => {
    const supabase = fakeSupabase() as unknown as Parameters<typeof loadTeamContext>[0];
    const org = { org_id: "org-1", organizations: { name: "Test Team" } };

    await loadTeamContext(supabase, ME, { ...org, role: "agent" });
    expect(state.queries.map((q) => q.target).sort()).toEqual(["fn_org_team_averages", "org_agent_performance"]);
    expect(state.queries.find((q) => q.target === "org_agent_performance")?.filters.user_id).toBe(ME);

    state.queries = [];
    await loadTeamContext(supabase, ME, { ...org, role: "team_leader" });
    expect(state.queries.map((q) => q.target).sort()).toEqual(["fn_org_crm_activity_summary", "org_agent_performance"]);
    expect(state.queries.find((q) => q.target === "org_agent_performance")?.filters.user_id).toBeUndefined();
  });
});
