/**
 * The phone app's writes and reads match web's (mobile-vs-web parity check,
 * 2026-10-14). The phone has no test runner, so its rules are held here.
 *
 * What was wrong on the phone:
 *   - Closing a pipeline deal only set stage='closed': no transaction, so GCI
 *     never counted the sale. Web records it through recordPipelineDealClose.
 *   - Add Deal sent client_name: null and notes: null, Add Client sent no
 *     name_search, quick-log Call/Text sent description: null. Those columns
 *     are NOT NULL, so every one of those writes failed and sat in the
 *     offline queue as "will sync when online".
 *   - The Morning Briefing card called /api/briefing with a Bearer token;
 *     the route read only the web cookie and answered 401.
 *   - Clients loaded .limit(200), so search missed anyone past 200.
 *   - The Checklist could not be ticked off.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../../.."); // agentrunway-web/
const read = (rel: string) => readFileSync(path.join(REPO, rel), "utf8");

// The row rules themselves are unit-tested in core
// (packages/core/lib/__tests__/write-rows.test.ts). This file must not import
// phone code: the web build typechecks tests, and Vercel installs only the
// web app's dependencies (PR #344's first preview failed on exactly that).
describe("the phone's writes go through core write-rows", () => {
  it("the store and the offline replay both write through these rows", () => {
    const store = read("apps/mobile/stores/data-store.ts");
    const queue = read("apps/mobile/stores/offline-queue.ts");
    expect(store).toContain('from "@agent-runway/core/lib/write-rows"');
    expect(queue).toContain('from "@agent-runway/core/lib/write-rows"');
    // Every add carries a row id and goes through insertOnce (2026-12-19), so
    // one sent again after a dropped connection is never saved twice.
    expect(store).toContain("insertOnce(supabase, ADD_TABLE[kind], row, userId)");
    expect(store).toContain("transactionRow({ ...tx, id, user_id: userId }, { insert: true })");
    expect(store).toContain("clientRow({ ...merged, id, user_id: userId })");
    expect(store).toContain("activityRow({ ...activity, id, user_id: userId })");
    expect(store).toContain("pipelineDealRow({ ...updates })");
    expect(queue).toContain("transactionRow({ ...mutation.payload, user_id: userId }, { insert: true })");
    expect(queue).toContain("clientRow({ ...mutation.payload, user_id: userId })");
    expect(queue).toContain("activityRow({ ...mutation.payload, user_id: userId })");
    expect(store).toContain("pipelineDealRow({ ...row, user_id: userId })");
    expect(store).toContain("contactTaskRow({ ...task, notes: null, id })");
    expect(queue).toContain("pipelineDealRow({ ...mutation.payload, user_id: userId })");
    expect(queue).toContain("contactTaskRow({ ...mutation.payload, user_id: userId })");
  });

  it("no save asks the server who is signed in: with no signal that answered nobody, and the save was lost", () => {
    const store = read("apps/mobile/stores/data-store.ts");
    const writers = store.slice(store.indexOf("    addTransaction: (tx) =>"), store.indexOf("    fetchClientActivities: async"));
    expect(writers.length).toBeGreaterThan(5000);
    expect(writers).not.toContain("auth.getUser()");
    for (const rel of ["apps/mobile/stores/offline-queue.ts", "apps/mobile/stores/mileage-store.ts", "apps/mobile/stores/people-store.ts", "apps/mobile/lib/voice-capture.ts"]) {
      expect(read(rel).replace(/\/\/.*$/gm, ""), rel).not.toContain("auth.getUser()");
    }
  });
});

describe("closing a deal on the phone records the sale", () => {
  const store = read("apps/mobile/stores/data-store.ts");
  const deals = read("apps/mobile/app/(app)/(tabs)/deals.tsx");

  it("closes through the shared writer, as both web screens do", () => {
    expect(store).toMatch(/recordPipelineDealClose\(supabase, \{/);
    expect(store).toContain('from "@agent-runway/core/lib/record-pipeline-deal-close"');
  });

  it("never moves a deal to Closed without recording it", () => {
    expect(store).toMatch(/if \(newStage === "closed"\) return false;/);
    expect(deals).toMatch(/nextStage && nextStage !== "closed"/);
  });

  it("holds active deals only, so a closed or lost row leaves the list and the totals", () => {
    expect(store).toMatch(/activePipelineDeals\(\(pipeRes\.data \?\? \[\]\) as PipelineDeal\[\]\)/);
  });

  it("marks a buyer prospect lost through web's RPC", () => {
    expect(store).toMatch(/rpc\("fn_mark_opportunity_lost", \{\s*p_id: dealId,\s*p_source: "buyer_prospect",/);
  });

  it("counts GCI with core computeGCI, never its own formula", () => {
    for (const rel of [
      "apps/mobile/stores/data-store.ts",
      "apps/mobile/app/(app)/(tabs)/deals.tsx",
      "apps/mobile/app/(app)/(tabs)/index.tsx",
      "apps/mobile/app/(app)/(tabs)/search.tsx",
      "apps/mobile/app/(app)/(tabs)/clients.tsx",
    ]) {
      expect(read(rel), rel).not.toMatch(/team_split_pct \?\? 1/);
    }
  });

  it("Add Deal takes a date and a client, validated with core validateTransaction", () => {
    expect(deals).toContain("validateTransaction({");
    expect(deals).not.toMatch(/client_name: null/);
    expect(deals).toMatch(/<DateField\s+label=\{t\("addDeal\.closingDateLabel"\)\}/);
    expect(deals).toMatch(/<ClientNameField\s+label=\{t\("addDeal\.clientLabel"\)\}/);
  });
});

describe("the phone loads every client", () => {
  const store = read("apps/mobile/stores/data-store.ts");

  it("pages through clients instead of stopping at 200", () => {
    expect(store).not.toMatch(/\.limit\(200\)/);
    expect(store.match(/fetchAllClientRows\(user\.id\)/g)?.length).toBe(2); // fetchAll + fetchClients
    // One pager (2026-10-19) reads clients and deal history alike.
    expect(store).toMatch(/await page\(from, from \+ LIST_PAGE - 1, from === 0\)/);
    expect(store).toMatch(/fetchAllPages<Client>\(\(from, to, count\) =>\s*supabase\s*\.from\("clients"\)[\s\S]*?\.range\(from, to\),/);
  });

  it("reads every deal history row for the Clients list's top clients, as web does", () => {
    expect(store.match(/fetchAllClientRecordRows\(user\.id\)/g)?.length).toBe(2); // fetchAll + fetchClients
    expect(store).toMatch(
      /fetchAllPages<ClientRecord>\(\(from, to, count\) =>\s*supabase\s*\.from\("client_records"\)\s*\.select\("\*", \{ count: count \? "exact" : undefined \}\)\s*\.eq\("user_id", userId\)[\s\S]*?\.range\(from, to\),/,
    );
    expect(store).toContain('if (recordRes.error) failed.push("client_records");');
  });

  it("a failed read keeps the cached list instead of writing [] over it", () => {
    expect(store).toContain('if (clientRes.error) failed.push("clients");');
    expect(store).not.toMatch(/clients: \(clientRes\.data \?\? \[\]\)/);
  });
});

describe("the phone's Morning Briefing card loads", () => {
  it("the store reads /api/briefing with the phone's token", () => {
    const store = read("apps/mobile/stores/data-store.ts");
    expect(store).toMatch(/fetch\(`\$\{apiUrl\(\)\}\/api\/briefing`, \{\s*method: "GET",\s*headers: \{ Authorization: `Bearer \$\{sess\.session\.access_token\}` \},/);
  });

  it("/api/briefing accepts the Bearer token as well as the web cookie", () => {
    const route = read("apps/web/app/api/briefing/route.ts");
    const auth = read("apps/web/lib/supabase/request-user.ts");
    expect(route).toContain("await getRequestUser(req)");
    expect(route).not.toMatch(/export async function GET\(\)/);
    expect(auth).toMatch(/startsWith\("Bearer "\)/);
    // The phone's client is token-scoped, so RLS still applies.
    expect(auth).toMatch(/global: \{ headers: \{ Authorization: `Bearer \$\{accessToken\}` \} \}/);
  });
});

describe("the phone ticks Checklist items off the way web does", () => {
  const store = read("apps/mobile/stores/data-store.ts");

  it("uses web's writers (core checklist-actions), never a bare completed_at update", () => {
    expect(store).toContain('from "@agent-runway/core/lib/checklist-actions"');
    expect(store).toMatch(/completeWithContact\(supabase, task, method, note\)/);
    expect(store).toMatch(/logAttemptAndReschedule\(supabase, task, method, note\)/);
    expect(store).toMatch(/markItemDone\(supabase, task\.id, "done"\)/);
    expect(store).not.toMatch(/from\("contact_tasks"\)\s*\.update\(/);
  });

  it("a contact logged on a client marks their memory profile outdated, as web does", () => {
    expect(store).toMatch(/void markMemoryStale\(supabase, userId, clientId\)/);
    expect(store).toMatch(/void markMemoryStale\(supabase, out\.userId, activity\.client_id\)/);
  });
});
