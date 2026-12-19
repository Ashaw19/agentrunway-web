/**
 * Potential deals on the phone: how listing appointments and referrals read on
 * the Deals tab, and the words of the two "+" forms in English and French
 * Canadian (GUARDED_LOCALES). Made-up people only.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ListingAppointment, ReferralOpportunity } from "@agent-runway/core/types/database";
import { POTENTIAL_DEAL_KINDS } from "@agent-runway/core/lib/potential-deal";
import { openOpportunities, opportunityMatches } from "../potential-deals";
import { GUARDED_LOCALES } from "./guarded-locales";

const here = path.dirname(fileURLToPath(import.meta.url));
const listing = (over: Partial<ListingAppointment>) =>
  ({ id: "l1", client_id: null, property_address: "1 Elm St", appointment_date: "2026-12-20", estimated_list_price: null, close_odds_pct: null, ...over }) as ListingAppointment;
const referral = (over: Partial<ReferralOpportunity>) =>
  ({ id: "r1", referred_person_name: "Pat Roy", referrer_client_id: null, referrer_name: null, referral_date: "2026-12-01", ...over }) as ReferralOpportunity;
const SAM = [{ id: "c1", name: "Sam Lee" }];

describe("listing appointments and referrals on Deals", () => {
  it("a listing is named by its client, with the address under it; by the address when there is no client", () => {
    expect(openOpportunities([listing({ client_id: "c1" })], [], SAM)[0]).toMatchObject({ title: "Sam Lee", address: "1 Elm St" });
    expect(openOpportunities([listing({})], [], SAM)[0]).toMatchObject({ title: "1 Elm St", address: "", price: 0, odds: 0.4 });
  });

  it("a referral is named by who was referred, and says who sent them", () => {
    expect(openOpportunities([], [referral({ referrer_client_id: "c1" })], SAM)[0]).toMatchObject({ title: "Pat Roy", referrer: "Sam Lee", odds: 0.2 });
    expect(openOpportunities([], [referral({ referrer_name: "Dana" })], SAM)[0].referrer).toBe("Dana");
  });

  it("numbers the database returns as text still add up", () => {
    expect(openOpportunities([listing({ estimated_list_price: "400000" as never, close_odds_pct: "0.5" as never })], [], [])[0]).toMatchObject({ price: 400000, odds: 0.5 });
  });

  it("search finds the name, the address and who referred them", () => {
    const [l, r] = openOpportunities([listing({ client_id: "c1" })], [referral({ referrer_name: "Dana" })], SAM);
    expect([opportunityMatches(l, "elm"), opportunityMatches(l, "sam"), opportunityMatches(l, "dana")]).toEqual([true, true, false]);
    expect([opportunityMatches(r, "DANA"), opportunityMatches(r, " ")]).toEqual([true, true]);
  });
});

type Tree = { [key: string]: string | Tree };
const read = (locale: string, file: string): Tree =>
  JSON.parse(readFileSync(path.join(here, `../../../../packages/i18n/mobile/${locale}/${file}.json`), "utf8"));
function leaves(tree: Tree, prefix = ""): Record<string, string> {
  return Object.assign({}, ...Object.entries(tree).map(([k, v]) => (typeof v === "string" ? { [prefix + k]: v } : leaves(v, `${prefix}${k}.`))));
}
const strings = (locale: string) => {
  const common = read(locale, "common");
  return leaves({ add: common.add, todo: common.todo, saves: common.saves, potential: read(locale, "deals").potential });
};

describe("the words on the forms", () => {
  const en = strings("en");

  it("has a name for every kind and an answer for every problem", () => {
    for (const k of POTENTIAL_DEAL_KINDS) expect(en[`potential.kinds.${k}`]).toBeTruthy();
    const core = readFileSync(path.join(here, "../../../../packages/core/lib/potential-deal.ts"), "utf8");
    const problems = [...core.matchAll(/^  \| "(\w+)"/gm)].map((m) => m[1]);
    expect(problems.length).toBe(7);
    for (const p of [...problems, "seller_not_picked"]) expect(en[`potential.problems.${p}`], p).toBeTruthy();
  });

  it("has a label for every save that can wait on the phone", () => {
    const queue = readFileSync(path.join(here, "../../stores/offline-queue.ts"), "utf8");
    const table = /ADD_TABLE = \{([\s\S]*?)\} as const/.exec(queue)![1];
    const kinds = [...table.matchAll(/^\s+(\w+): "/gm)].map((m) => m[1]);
    expect(kinds).toHaveLength(8);
    for (const k of kinds) expect(en[`saves.kind.${k}`], k).toBeTruthy();
  });

  it.each([...GUARDED_LOCALES])("%s: same keys and placeholders as English, no dashes", (locale) => {
    const own = strings(locale);
    const plain = (k: string) => k.replace(/_(many)$/, "_other");
    expect([...new Set(Object.keys(own).map(plain))].sort()).toEqual(Object.keys(en).sort());
    const holes = (s: string) => (s.match(/{{\w+}}/g) ?? []).sort();
    for (const [k, v] of Object.entries(own)) {
      expect(v, k).not.toMatch(/[–—]/);
      expect(holes(v), k).toEqual(holes(en[plain(k)]));
    }
  });
});
