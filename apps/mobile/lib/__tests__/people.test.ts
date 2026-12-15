/**
 * People I work with on the phone: the filters, the search, the Call / Text /
 * Email / Website links, and the `people` strings in clients.json (English and
 * French Canadian, GUARDED_LOCALES). Made-up people only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { WorkContact } from "@agent-runway/core/types/database";
import { AGENT_SIDES, WORK_CONTACT_ROLES } from "@agent-runway/core/lib/work-contacts";
import { WORK_CONTACT_ERROR_TEXT } from "@agent-runway/core/lib/work-contact-writers";
import { mailUrl, matchesFilter, smsUrl, telUrl, visiblePeople, websiteUrl } from "../people-view";
import { GUARDED_LOCALES } from "./guarded-locales";

function person(over: Partial<WorkContact>): WorkContact {
  return {
    id: over.name ?? "x",
    user_id: "u",
    name: "Sam Example",
    role: "co_op_agent",
    company: null,
    email: null,
    phone: null,
    office_phone: null,
    website: null,
    on_my_team: false,
    notes: null,
    confirmed_at: null,
    trust_declined_at: null,
    created_at: "2026-12-15T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
    ...over,
  };
}

const people = [
  person({ name: "Pat Teammate", on_my_team: true, company: "Our Realty" }),
  person({ name: "Alex Other", company: "Sample Brokerage", office_phone: "506-555-0199" }),
  person({ name: "Lee Lawyer", role: "lawyer", email: "lee@example.ca" }),
];

describe("filters and search", () => {
  it("splits realtors by team, and keeps other roles out of the realtor filters", () => {
    expect(visiblePeople(people, "all", "").map((p) => p.name)).toEqual(["Alex Other", "Lee Lawyer", "Pat Teammate"]);
    expect(visiblePeople(people, "realtors", "").map((p) => p.name)).toEqual(["Alex Other", "Pat Teammate"]);
    expect(visiblePeople(people, "team", "").map((p) => p.name)).toEqual(["Pat Teammate"]);
    expect(visiblePeople(people, "other_brokerages", "").map((p) => p.name)).toEqual(["Alex Other"]);
    expect(matchesFilter({ role: "lawyer", on_my_team: true }, "team")).toBe(false);
  });

  it("searches name, brokerage, email and both phones, ignoring case", () => {
    expect(visiblePeople(people, "all", "sample").map((p) => p.name)).toEqual(["Alex Other"]);
    expect(visiblePeople(people, "all", "LEE@").map((p) => p.name)).toEqual(["Lee Lawyer"]);
    expect(visiblePeople(people, "all", "0199").map((p) => p.name)).toEqual(["Alex Other"]);
    expect(visiblePeople(people, "team", "alex")).toEqual([]);
  });
});

describe("links", () => {
  it("dials and texts the digits of a phone number", () => {
    expect(telUrl("(506) 555-0100")).toBe("tel:5065550100");
    expect(telUrl("+1 506 555 0100")).toBe("tel:+15065550100");
    expect(smsUrl("506.555.0100")).toBe("sms:5065550100");
    expect(telUrl("")).toBeNull();
    expect(telUrl("ext")).toBeNull();
  });

  it("emails an address and opens a website, adding https when it has none", () => {
    expect(mailUrl(" pat@example.ca ")).toBe("mailto:pat@example.ca");
    expect(mailUrl("not an email")).toBeNull();
    expect(websiteUrl("www.example.ca")).toBe("https://www.example.ca");
    expect(websiteUrl("http://example.ca/agent")).toBe("http://example.ca/agent");
    expect(websiteUrl("javascript:alert(1)")).toBeNull();
    expect(websiteUrl("two words")).toBeNull();
  });
});

type Tree = { [key: string]: string | Tree };
const here = path.dirname(fileURLToPath(import.meta.url));
const load = (locale: string): Tree =>
  JSON.parse(readFileSync(path.join(here, `../../../../packages/i18n/mobile/${locale}/clients.json`), "utf8")).people;

function leaves(tree: Tree, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tree)) {
    if (typeof v === "string") out[prefix + k] = v;
    else Object.assign(out, leaves(v, `${prefix}${k}.`));
  }
  return out;
}

describe("the people strings", () => {
  const en = leaves(load("en"));

  it("has a label for every role, side and writer error", () => {
    for (const r of WORK_CONTACT_ROLES) expect(en[`roles.${r.id}`]).toBeTruthy();
    for (const s of AGENT_SIDES) expect(en[`sides.${s.id}`]).toBeTruthy();
    for (const code of Object.keys(WORK_CONTACT_ERROR_TEXT)) expect(en[`errors.${code}`]).toBeTruthy();
    // English role names match web's labels.
    for (const r of WORK_CONTACT_ROLES) expect(en[`roles.${r.id}`]).toBe(r.label);
  });

  for (const locale of GUARDED_LOCALES) {
    it(`${locale}: same keys and placeholders as English, no dashes`, () => {
      const strings = leaves(load(locale));
      expect(Object.keys(strings).sort()).toEqual(Object.keys(en).sort());
      for (const [k, v] of Object.entries(strings)) {
        expect(v.trim(), k).not.toBe("");
        expect(v, k).not.toMatch(/[–—]/);
        const holes = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort();
        expect(holes(v), k).toEqual(holes(en[k]));
      }
    });
  }

  it("fr-CA is translated, not a copy of the English", () => {
    const fr = leaves(load("fr-CA"));
    const same = Object.keys(en).filter((k) => fr[k] === en[k]);
    expect(same).toEqual(["fields.notes"]);
  });
});
