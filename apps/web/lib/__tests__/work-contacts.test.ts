import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkContact } from "@agent-runway/core/types/database";
import { WORK_CONTACT_ROLES, findWorkContactMatch, isWorkContactRole } from "@agent-runway/core/lib/work-contacts";

function person(over: Partial<WorkContact>): WorkContact {
  return {
    id: "id-" + (over.name ?? "x"),
    user_id: "u",
    name: "Sam Example",
    role: "inspector",
    company: null,
    email: null,
    phone: null,
    office_phone: null,
    website: null,
    on_my_team: false,
    notes: null,
    confirmed_at: null,
    trust_declined_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

describe("findWorkContactMatch", () => {
  const pat = person({ name: "Pat Lee", email: "pat@example.test" });
  const kim = person({ name: "Kim Roe", email: "kim@example.test" });

  it("matches by email, ignoring case, even when the name differs", () => {
    expect(findWorkContactMatch([kim, pat], "PAT@Example.test", "Someone Else")).toBe(pat);
  });

  it("email match wins over a different person with the same name", () => {
    const sameName = person({ name: "Kim Roe", email: "other@example.test" });
    expect(findWorkContactMatch([sameName, pat], "pat@example.test", "Kim Roe")).toBe(pat);
  });

  it("matches the name ignoring case and extra spaces when there is no email", () => {
    expect(findWorkContactMatch([kim, pat], null, "  Pat  Lee ")).toBe(pat);
    expect(findWorkContactMatch([kim, pat], "", "pat lee")).toBe(pat);
  });

  it("returns null when nothing matches", () => {
    expect(findWorkContactMatch([kim, pat], "nobody@example.test", "Nobody Here")).toBeNull();
    expect(findWorkContactMatch([kim, pat], null, "   ")).toBeNull();
    expect(findWorkContactMatch([], null, "Pat Lee")).toBeNull();
  });

  it("does not match part of a name", () => {
    expect(findWorkContactMatch([pat], null, "Pat")).toBeNull();
  });
});

describe("WORK_CONTACT_ROLES", () => {
  it("has the labels in the brief", () => {
    expect(WORK_CONTACT_ROLES.map((r) => r.label)).toEqual([
      "Realtor", "Inspector", "Lender", "Mortgage broker", "Lawyer",
      "Brokerage admin", "Transaction coordinator", "Appraiser", "Contractor", "Other",
    ]);
  });

  it("every id is one of the SQL check values in the latest role migration (00204), and the reverse", () => {
    const dir = join(__dirname, "../../supabase/migrations");
    const file = readdirSync(dir).find((f) => f.startsWith("00204"));
    expect(file).toBeTruthy();
    const sql = readFileSync(join(dir, file!), "utf8");
    const m = sql.match(/ALTER TABLE public\.work_contacts\s+ADD CONSTRAINT work_contacts_role_check CHECK \(role IN \(([\s\S]*?)\)\)/);
    expect(m).not.toBeNull();
    const sqlValues = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
    expect(WORK_CONTACT_ROLES.map((r) => r.id).sort()).toEqual(sqlValues);
    const p = sql.match(/ALTER TABLE public\.deal_parties\s+ADD CONSTRAINT deal_parties_role_check CHECK \(role IN \(([\s\S]*?)\)\)/);
    expect(p).not.toBeNull();
    expect([...p![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort()).toEqual(sqlValues);
  });

  it("isWorkContactRole accepts only those ids", () => {
    expect(isWorkContactRole("lawyer")).toBe(true);
    expect(isWorkContactRole("Lawyer")).toBe(false);
    expect(isWorkContactRole(null)).toBe(false);
  });
});
