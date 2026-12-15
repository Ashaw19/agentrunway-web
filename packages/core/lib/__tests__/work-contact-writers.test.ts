/** The shared People writers (web and phone). Made-up data only. */
import { beforeEach, describe, expect, it } from "vitest";
import {
  addPersonToDeal,
  dealsForWorkContact,
  peopleOnDeal,
  removeDealParty,
  saveWorkContact,
  updateDealPartySide,
  workContactFields,
} from "../work-contact-writers";

type Row = Record<string, unknown>;
let tables: Record<string, Row[]> = {};
let nextId = 1;

/** A small in-memory stand-in for the Supabase query builder. */
function from(table: string) {
  let op: "select" | "insert" | "update" | "delete" = "select";
  let payload: Row | Row[] = {};
  const filters: Array<(r: Row) => boolean> = [];
  const rows = () => (tables[table] ??= []);
  const run = (): { data: unknown; error: { code: string } | null } => {
    if (op === "insert") {
      const list: Row[] = (Array.isArray(payload) ? payload : [payload]).map((p) => ({ id: `id-${nextId++}`, ...p }));
      for (const r of list) {
        if (table === "work_contacts" && r.email && rows().some((x) => x.email === r.email)) return { data: null, error: { code: "23505" } };
        if (
          table === "deal_parties" &&
          rows().some((x) => x.deal_file_id === r.deal_file_id && x.work_contact_id === r.work_contact_id && x.role === r.role)
        ) {
          return { data: null, error: { code: "23505" } };
        }
        rows().push(r);
      }
      return { data: list.map((r) => ({ ...r })), error: null };
    }
    const hit = rows().filter((r) => filters.every((f) => f(r)));
    if (op === "update") for (const r of hit) Object.assign(r, payload);
    if (op === "delete") tables[table] = rows().filter((r) => !hit.includes(r));
    return { data: hit.map((r) => ({ ...r })), error: null };
  };
  const one = () => {
    const out = run();
    return { data: (out.data as Row[] | null)?.[0] ?? null, error: out.error };
  };
  const q: Record<string, unknown> = {
    select: () => q,
    order: () => q,
    in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
    insert: (p: Row | Row[]) => ((op = "insert"), (payload = p), q),
    update: (p: Row) => ((op = "update"), (payload = p), q),
    delete: () => ((op = "delete"), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    maybeSingle: async () => one(),
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
  };
  return q;
}

const db = { from };
const ME = "user-1";

beforeEach(() => {
  tables = {};
  nextId = 1;
});

describe("workContactFields", () => {
  it("needs a name and a known role, and a real-looking email", () => {
    expect(workContactFields({ name: "  ", role: "co_op_agent" })).toEqual({ ok: false, error: "name" });
    expect(workContactFields({ name: "Pat", role: "nope" as never })).toEqual({ ok: false, error: "role" });
    expect(workContactFields({ name: "Pat", role: "lawyer", email: "not-an-email" })).toEqual({ ok: false, error: "email" });
  });

  it("trims, lowercases the email and keeps the team box only for a realtor", () => {
    const realtor = workContactFields({ name: " Pat Example ", role: "co_op_agent", email: "Pat@Example.CA ", onMyTeam: true });
    expect(realtor.ok && realtor.fields).toMatchObject({ name: "Pat Example", email: "pat@example.ca", on_my_team: true });
    const lawyer = workContactFields({ name: "Lee", role: "lawyer", onMyTeam: true });
    expect(lawyer.ok && lawyer.fields.on_my_team).toBe(false);
  });

  it("on an edit, leaves out the fields the caller did not send", () => {
    const edit = workContactFields({ id: "p1", name: "Pat", role: "co_op_agent" });
    expect(edit.ok && edit.fields).not.toHaveProperty("office_phone");
    expect(edit.ok && edit.fields).not.toHaveProperty("website");
    expect(edit.ok && edit.fields).not.toHaveProperty("on_my_team");
  });
});

describe("saveWorkContact", () => {
  it("saves a new realtor as trusted unless told otherwise", async () => {
    const res = await saveWorkContact(db, ME, { name: "Pat", role: "co_op_agent", officePhone: "506-555-0199" });
    expect(res.ok).toBe(true);
    expect(tables.work_contacts[0]).toMatchObject({ user_id: ME, office_phone: "506-555-0199", trust_declined_at: null });
    expect(tables.work_contacts[0].confirmed_at).toBeTruthy();

    await saveWorkContact(db, ME, { name: "Sam", role: "co_op_agent", trusted: false });
    expect(tables.work_contacts[1]).toMatchObject({ confirmed_at: null });
    expect(tables.work_contacts[1].trust_declined_at).toBeTruthy();
  });

  it("says when the email is already saved", async () => {
    await saveWorkContact(db, ME, { name: "Pat", role: "co_op_agent", email: "pat@example.ca" });
    expect(await saveWorkContact(db, ME, { name: "Pat Two", role: "co_op_agent", email: "pat@example.ca" })).toEqual({
      ok: false,
      error: "duplicate_email",
    });
  });
});

describe("a person on a deal", () => {
  async function person(role: "co_op_agent" | "lawyer" = "co_op_agent") {
    const res = await saveWorkContact(db, ME, { name: role === "lawyer" ? "Lee" : "Pat", role });
    if (!res.ok) throw new Error("save failed");
    return res.contact.id;
  }

  it("makes the deal's file on first use and keeps a realtor's side", async () => {
    const id = await person();
    const res = await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, id, "co_op_agent", "listing");
    expect(res.ok).toBe(true);
    expect(tables.deal_files).toHaveLength(1);
    expect(tables.deal_parties[0]).toMatchObject({ work_contact_id: id, role: "co_op_agent", agent_side: "listing" });

    // A second person on the same deal uses the same file.
    const lee = await person("lawyer");
    await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, lee, "lawyer", "buyer");
    expect(tables.deal_files).toHaveLength(1);
    expect(tables.deal_parties[1]).toMatchObject({ role: "lawyer", agent_side: null });
  });

  it("says when the person is already on the deal in that role", async () => {
    const id = await person();
    await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, id, "co_op_agent", null);
    expect(await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, id, "co_op_agent", null)).toEqual({
      ok: false,
      error: "already_on_deal",
    });
  });

  it("will not link someone else's person", async () => {
    tables.work_contacts = [{ id: "theirs", user_id: "user-2", name: "X", role: "co_op_agent" }];
    expect(await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, "theirs", "co_op_agent")).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  it("changes a realtor's side, and never a lawyer's", async () => {
    const pat = await person();
    const lee = await person("lawyer");
    const a = await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, pat, "co_op_agent", null);
    const b = await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, lee, "lawyer");
    if (!a.ok || !b.ok) throw new Error("add failed");
    expect(await updateDealPartySide(db, ME, a.partyId, "buyer")).toEqual({ ok: true });
    expect(tables.deal_parties[0].agent_side).toBe("buyer");
    expect(await updateDealPartySide(db, ME, b.partyId, "buyer")).toEqual({ ok: false, error: "failed" });
    expect(await updateDealPartySide(db, ME, a.partyId, "seller" as never)).toEqual({ ok: false, error: "side" });
  });

  it("takes someone off a deal and keeps them saved", async () => {
    const pat = await person();
    const a = await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, pat, "co_op_agent");
    if (!a.ok) throw new Error("add failed");
    expect(await removeDealParty(db, ME, a.partyId)).toEqual({ ok: true });
    expect(tables.deal_parties).toHaveLength(0);
    expect(tables.work_contacts).toHaveLength(1);
  });

  it("lists nobody on a deal with no file, and never makes one", async () => {
    expect(await peopleOnDeal(db, ME, { transactionId: "tx-1" })).toEqual({ ok: true, parties: [] });
    expect(tables.deal_files ?? []).toHaveLength(0);
  });

  it("lists the deals a person is on, the closed one by its transaction", async () => {
    const pat = await person();
    tables.pipeline_deals = [{ id: "deal-1", user_id: ME, address: "1 Example St", side: "buyer", stage: "offer" }];
    tables.transactions = [{ id: "tx-9", user_id: ME, address: "9 Sample Rd", side: "seller", status: "closed", pipeline_deal_id: null }];
    await addPersonToDeal(db, ME, { pipelineDealId: "deal-1" }, pat, "co_op_agent", "listing");
    await addPersonToDeal(db, ME, { transactionId: "tx-9" }, pat, "co_op_agent", "buyer");
    // The fake has no joins: hang each file on its party as Supabase would.
    for (const p of tables.deal_parties) p.deal_file = tables.deal_files.find((f) => f.id === p.deal_file_id);

    const res = await dealsForWorkContact(db, ME, pat);
    expect(res.ok && res.deals.map((d) => [d.address, d.agentSide, d.kind, d.state])).toEqual([
      ["1 Example St", "listing", "stage", "offer"],
      ["9 Sample Rd", "buyer", "status", "closed"],
    ]);
  });
});
