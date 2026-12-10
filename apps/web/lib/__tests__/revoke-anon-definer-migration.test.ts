import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 00200 closes signed-out (anon / PUBLIC) EXECUTE on SECURITY DEFINER
// functions. 00160 revoked from anon only, which left the PUBLIC grant
// that anon inherits; this guards against the same gap coming back.

const sql = readFileSync(
  join(__dirname, "../../supabase/migrations/00200_revoke_anon_security_definer.sql"),
  "utf8",
).toLowerCase();

const statements = sql
  .split("\n")
  .filter((l) => !l.trim().startsWith("--"))
  .join(" ")
  .split(";")
  .map((s) => s.replace(/\s+/g, " ").trim())
  .filter(Boolean);

const revokeFor = (fn: string) =>
  statements.find((s) => s.startsWith("revoke execute") && s.includes(`public.${fn}(`));
const grantFor = (fn: string) =>
  statements.find((s) => s.startsWith("grant execute") && s.includes(`public.${fn}(`));

const SIGNED_IN_RPCS = [
  "fn_advance_buyer_stage",
  "fn_mark_opportunity_lost",
  "fn_org_crm_activity_summary",
  "fn_org_expense_filing_status",
  "fn_org_pending_deals_summary",
  "fn_promote_listing_appointment",
  "fn_promote_referral",
];
const SERVICE_ONLY = [
  "try_acquire_seat_lock",
  "release_seat_lock",
  "guard_org_member_self_update",
  "handle_new_user",
  "sync_bank_statement_counts",
  "rls_auto_enable",
];

describe("00200 revoke anon SECURITY DEFINER", () => {
  it.each([...SIGNED_IN_RPCS, ...SERVICE_ONLY])("%s is revoked from anon and public", (fn) => {
    const stmt = revokeFor(fn);
    expect(stmt).toBeDefined();
    expect(stmt).toMatch(/ from anon\b/);
    expect(stmt).toMatch(/\bpublic;?$|\bpublic,/);
  });

  it.each(SIGNED_IN_RPCS)("%s stays callable by signed-in users", (fn) => {
    expect(revokeFor(fn)).not.toMatch(/authenticated/);
    expect(grantFor(fn)).toMatch(/to authenticated, service_role$/);
  });

  it.each(SERVICE_ONLY)("%s is service-role only", (fn) => {
    expect(revokeFor(fn)).toMatch(/authenticated$/);
    expect(grantFor(fn)).toMatch(/to service_role$/);
  });

  it("never grants anything to anon or public", () => {
    for (const s of statements.filter((x) => x.startsWith("grant"))) {
      expect(s).not.toMatch(/ to .*\b(anon|public)\b/);
    }
  });

  it("does not change function bodies", () => {
    expect(sql).not.toMatch(/create (or replace )?function|alter function/);
  });
});
