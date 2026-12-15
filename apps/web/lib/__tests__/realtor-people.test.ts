/** Realtors in People I work with: saving, list import, a realtor's side on a deal, and the Flight Crew tools. Made-up data only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const { db } = vi.hoisted(() => ({
  db: { tables: {} as Record<string, Row[]>, failInsertOnce: null as null | { code: string }, nextId: 1 },
}));

function from(table: string) {
  let op: "select" | "insert" | "update" = "select";
  let payload: Row | Row[] = {};
  const filters: Array<(r: Row) => boolean> = [];
  const rows = () => (db.tables[table] ??= []);
  const run = (): { data: unknown; error: { code: string } | null } => {
    if (op === "insert") {
      if (db.failInsertOnce && Array.isArray(payload)) {
        const error = db.failInsertOnce;
        db.failInsertOnce = null;
        return { data: null, error };
      }
      const list: Row[] = (Array.isArray(payload) ? payload : [payload]).map((p) => ({ id: `id-${db.nextId++}`, ...p }));
      for (const r of list) {
        const email = r.email as string | null | undefined;
        if (table === "work_contacts" && email && rows().some((x) => x.email === email)) return { data: null, error: { code: "23505" } };
        rows().push(r);
      }
      return { data: list.map((r) => ({ ...r })), error: null };
    }
    const hit = rows().filter((r) => filters.every((f) => f(r)));
    if (op === "update") for (const r of hit) Object.assign(r, payload);
    return { data: hit.map((r) => ({ ...r })), error: null };
  };
  const one = () => {
    const out = run();
    const list = out.data as Row[] | null;
    return { data: list?.[0] ?? null, error: out.error };
  };
  const q: Record<string, unknown> = {
    select: () => q,
    order: () => q,
    in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
    insert: (p: Row | Row[]) => ((op = "insert"), (payload = p), q),
    update: (p: Row) => ((op = "update"), (payload = p), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    maybeSingle: async () => one(),
    single: async () => one(),
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return q;
}

const client = { auth: { getUser: async () => ({ data: { user: { id: "user-1" } } }) }, from };
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => client }));
vi.mock("@agent-runway/core/lib/deal-documents/deal-files", () => ({
  getOrCreateDealFile: async () => ({ id: "file-1" }),
}));

import { importRealtors, saveWorkContact, updateDealPartySide } from "@/lib/actions/work-contact-actions";
import { createPeopleTools } from "@/lib/ai/people-tools";

const contacts = () => db.tables.work_contacts ?? [];

beforeEach(() => {
  db.tables = {};
  db.failInsertOnce = null;
  db.nextId = 1;
});

describe("saveWorkContact for a realtor", () => {
  it("saves brokerage, cell, office phone, website and the team box", async () => {
    const res = await saveWorkContact({
      name: "Pat Example", role: "co_op_agent", company: "Example Realty", phone: "506-555-0100",
      officePhone: "506-555-0199", website: "www.example.ca", onMyTeam: true,
    });
    expect(res.ok).toBe(true);
    expect(contacts()[0]).toMatchObject({
      role: "co_op_agent", company: "Example Realty", phone: "506-555-0100",
      office_phone: "506-555-0199", website: "www.example.ca", on_my_team: true,
    });
  });

  it("keeps the office phone and website when an edit leaves them out, and clears the team box for another role", async () => {
    db.tables.work_contacts = [{ id: "wc-1", user_id: "user-1", name: "Pat", role: "co_op_agent", office_phone: "1", website: "w", on_my_team: true }];
    await saveWorkContact({ id: "wc-1", name: "Pat", role: "co_op_agent" });
    expect(contacts()[0]).toMatchObject({ office_phone: "1", website: "w", on_my_team: true });
    await saveWorkContact({ id: "wc-1", name: "Pat", role: "lawyer" });
    expect(contacts()[0]).toMatchObject({ on_my_team: false });
  });
});

describe("importRealtors", () => {
  it("adds new realtors, skips anyone saved, and leaves their emailed closing dates as notes", async () => {
    db.tables.work_contacts = [{ id: "wc-1", user_id: "user-1", name: "Lee Sample", email: "lee@example.test", role: "lawyer" }];
    const res = await importRealtors(
      [
        { name: "Pat Example", brokerage: "Example Realty", email: "PAT@example.test", cell: "506-555-0100", line: 2 },
        { name: "lee sample", email: null, line: 3 },
        { name: "  ", line: 4 },
      ],
      { onMyTeam: true },
    );
    expect(res).toEqual({
      ok: true,
      added: 1,
      skipped: [
        { line: 3, name: "lee sample", reason: "Already saved" },
        { line: 4, name: "", reason: "No name" },
      ],
    });
    const pat = contacts().find((c) => c.name === "Pat Example")!;
    expect(pat).toMatchObject({
      user_id: "user-1", role: "co_op_agent", company: "Example Realty", email: "pat@example.test",
      phone: "506-555-0100", on_my_team: true, confirmed_at: null,
    });
    expect(typeof pat.trust_declined_at).toBe("string");
  });

  it("trusts them when asked", async () => {
    await importRealtors([{ name: "Pat Example", line: 1 }], { trusted: true });
    expect(contacts()[0]).toMatchObject({ trust_declined_at: null });
    expect(typeof contacts()[0].confirmed_at).toBe("string");
  });

  it("saves the rest one by one when someone was saved meanwhile", async () => {
    db.failInsertOnce = { code: "23505" };
    const res = await importRealtors([{ name: "A One", line: 1 }, { name: "B Two", line: 2 }]);
    expect(res).toMatchObject({ ok: true, added: 2 });
  });

  it("refuses an empty list", async () => {
    expect(await importRealtors([])).toEqual({ ok: false, error: "There is no one in that list." });
  });
});

describe("updateDealPartySide", () => {
  it("sets a realtor's side, and refuses anything but listing, buyer or not set", async () => {
    db.tables.deal_parties = [{ id: "dp-1", user_id: "user-1", role: "co_op_agent", agent_side: null }];
    expect(await updateDealPartySide("dp-1", "listing")).toEqual({ ok: true });
    expect(db.tables.deal_parties[0].agent_side).toBe("listing");
    expect(await updateDealPartySide("dp-1", "seller" as never)).toMatchObject({ ok: false });
  });

  it("does not touch someone who isn't a realtor", async () => {
    db.tables.deal_parties = [{ id: "dp-1", user_id: "user-1", role: "lawyer", agent_side: null }];
    expect(await updateDealPartySide("dp-1", "buyer")).toMatchObject({ ok: false });
  });
});

describe("Flight Crew people tools", () => {
  const tools = createPeopleTools(client as never, "user-1");
  const run = (name: string, args: Record<string, unknown>) =>
    (tools[name] as unknown as { execute: (a: unknown, o: unknown) => Promise<string> }).execute(args, { toolCallId: "t", messages: [] });

  it("asks for approval before any write", () => {
    expect((tools.savePerson as { needsApproval?: unknown }).needsApproval).toBe(true);
    expect((tools.addPersonToDeal as { needsApproval?: unknown }).needsApproval).toBe(true);
    expect((tools.searchPeople as { needsApproval?: unknown }).needsApproval).toBeUndefined();
  });

  it("finds realtors on Andrew's team by brokerage", async () => {
    db.tables.work_contacts = [
      { id: "a", user_id: "user-1", name: "Pat Example", role: "co_op_agent", company: "Example Realty", on_my_team: true },
      { id: "b", user_id: "user-1", name: "Lee Sample", role: "co_op_agent", company: "Example Realty", on_my_team: false },
    ];
    const out = await run("searchPeople", { query: "example realty", onMyTeam: true });
    expect(out).toContain("Pat Example (Realtor, my team)");
    expect(out).not.toContain("Lee Sample");
  });

  it("saves a new realtor without deciding trust, and an edit keeps what it leaves out", async () => {
    const added = await run("savePerson", { name: "Pat Example", role: "co_op_agent", company: "Example Realty", onMyTeam: true });
    expect(added).toMatch(/^Saved to People I work with: Pat Example \(Realtor, my team\)/);
    expect(contacts()[0]).not.toHaveProperty("confirmed_at");
    const id = contacts()[0].id as string;
    await run("savePerson", { id, phone: "506-555-0100" });
    expect(contacts()[0]).toMatchObject({ company: "Example Realty", phone: "506-555-0100", on_my_team: true });
  });

  it("puts a realtor on a deal as the listing agent, and drops a side for anyone else", async () => {
    db.tables.work_contacts = [
      { id: "11111111-1111-4111-8111-111111111111", user_id: "user-1", name: "Pat Example", role: "co_op_agent" },
      { id: "22222222-2222-4222-8222-222222222222", user_id: "user-1", name: "Lee Lawyer", role: "lawyer" },
    ];
    const deal = "33333333-3333-4333-8333-333333333333";
    expect(await run("addPersonToDeal", { personId: "11111111-1111-4111-8111-111111111111", pipelineDealId: deal, agentSide: "listing" }))
      .toBe("Added Pat Example to the deal as Listing agent.");
    expect(await run("addPersonToDeal", { personId: "22222222-2222-4222-8222-222222222222", pipelineDealId: deal, agentSide: "listing" }))
      .toBe("Added Lee Lawyer to the deal as Lawyer.");
    expect(db.tables.deal_parties.map((p) => p.agent_side)).toEqual(["listing", null]);
    expect(await run("addPersonToDeal", { personId: "22222222-2222-4222-8222-222222222222" })).toMatch(/exactly one/);
  });
});
