import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 00211 makes public.org_agent_performance a SECURITY INVOKER view (the
// security advisor flags definer views in the API schema). Team leaders
// still see every member because the cross-member read lives in one
// SECURITY DEFINER function in the non-exposed `private` schema, which
// keeps the caller-membership filter 00159 added.

const sql = readFileSync(
  join(__dirname, "../../supabase/migrations/00211_org_agent_performance_invoker.sql"),
  "utf8",
).toLowerCase();

const statements = sql
  .split("\n")
  .filter((l) => !l.trim().startsWith("--"))
  .join(" ")
  .split(";")
  .map((s) => s.replace(/\s+/g, " ").trim())
  .filter(Boolean);

const view = statements.find((s) => s.startsWith("create or replace view public.org_agent_performance"));
const fn = sql.slice(
  sql.indexOf("create or replace function private.org_agent_performance_rows()"),
  sql.indexOf("$$;") + 3,
);

describe("00211 org_agent_performance runs with the caller's rights", () => {
  it("recreates the view with security_invoker = true", () => {
    expect(view).toBeDefined();
    expect(view).toMatch(/with \(security_invoker = true/);
    expect(view).not.toMatch(/security_invoker = false/);
  });

  it("reads only from the private function", () => {
    expect(view).toContain("from private.org_agent_performance_rows() r");
    expect(view).not.toMatch(/from public\.|join /);
  });

  it("keeps every column the readers select, with the old numeric(14,2) types", () => {
    for (const col of [
      "org_id", "user_id", "role", "status", "data_sharing_tier", "deal_count",
      "pipeline_count", "experience_years", "monthly_gci", "agent_name", "avatar_url",
    ]) {
      expect(view).toContain(`r.${col}`);
    }
    for (const col of ["ytd_gci", "pipeline_value", "goal_gci"]) {
      expect(view).toContain(`r.${col}::numeric(14,2) as ${col}`);
    }
  });

  it("keeps anon out of the view", () => {
    expect(statements).toContain("revoke all on public.org_agent_performance from anon");
  });
});

describe("00211 private.org_agent_performance_rows()", () => {
  it("lives outside the API schema and pins search_path", () => {
    expect(fn).toContain("security definer");
    expect(fn).toContain("set search_path = ''");
  });

  it("returns only orgs the caller actively belongs to, or everything for service_role", () => {
    expect(fn).toMatch(/where my\.user_id = \(select auth\.uid\(\)\)\s+and my\.status = 'active'/);
    expect(fn).toContain("(select auth.jwt() ->> 'role') = 'service_role'");
  });

  it("keeps tier 3 data out and tier 2 behind the agent's opt-in", () => {
    expect(fn).not.toMatch(/expense|tax|client|cash/);
    expect(fn).toMatch(/when om\.data_sharing_tier = 'tier2'::public\.data_sharing_tier then tx_agg\.monthly_gci/);
  });

  it("is callable by signed-in users and the server only", () => {
    expect(statements).toContain("revoke all on schema private from public, anon");
    expect(statements).toContain("revoke all on function private.org_agent_performance_rows() from public, anon");
    expect(statements).toContain(
      "grant execute on function private.org_agent_performance_rows() to authenticated, service_role",
    );
  });
});
