/** People I work with from email. Made-up data only; a fake admin client. */
import { describe, expect, it } from "vitest";
import { linkPeopleFromEmail } from "../mail/people-from-email";
import type { MailUnderstanding } from "../mail/understanding";

type Row = Record<string, unknown>;

function fakeAdmin(contacts: Row[] = [], parties: Row[] = []) {
  const state = { contacts: [...contacts], parties: [...parties], ledger: [] as Row[], updates: [] as Row[] };
  let n = 0;
  const admin = {
    from: (table: string) => {
      if (table === "ai_runs") {
        const q: Record<string, unknown> = {};
        for (const k of ["select", "eq", "gte", "order"]) q[k] = () => q;
        q.limit = async () => ({ data: [], error: null });
        return q;
      }
      if (table === "ai_run_writes") {
        return { insert: async (rows: Row[]) => { state.ledger.push(...rows); return { error: null }; } };
      }
      if (table === "work_contacts") {
        return {
          select: () => ({ eq: async () => ({ data: state.contacts.map((c) => ({ ...c })), error: null }) }),
          insert: (row: Row) => ({
            select: () => ({
              single: async () => {
                const e = String(row.email ?? "").toLowerCase();
                if (e && state.contacts.some((c) => String(c.email ?? "").toLowerCase() === e)) {
                  return { data: null, error: { code: "23505", message: "dup" } };
                }
                const created = { id: `wc-${++n}`, ...row };
                state.contacts.push(created);
                return { data: created, error: null };
              },
            }),
          }),
          update: (patch: Row) => ({
            eq: (_c: string, id: string) => ({
              eq: () => ({
                select: () => ({
                  single: async () => {
                    const c = state.contacts.find((x) => x.id === id)!;
                    // The updated_at trigger moves the timestamp.
                    Object.assign(c, patch, { updated_at: "2026-03-11T15:00:00.000Z" });
                    state.updates.push({ id, ...patch });
                    return { data: { ...c }, error: null };
                  },
                }),
              }),
            }),
          }),
        };
      }
      if (table === "deal_parties") {
        return {
          select: () => {
            const filters: Array<(r: Row) => boolean> = [];
            const q = {
              eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
              limit: async (k: number) => ({ data: state.parties.filter((r) => filters.every((f) => f(r))).slice(0, k), error: null }),
            };
            return q;
          },
          insert: (row: Row) => ({
            select: () => ({
              single: async () => {
                if (state.parties.some((p) => p.deal_file_id === row.deal_file_id && p.work_contact_id === row.work_contact_id && p.role === row.role)) {
                  return { data: null, error: { code: "23505", message: "dup" } };
                }
                const created = { id: `dp-${++n}`, ...row };
                state.parties.push(created);
                return { data: created, error: null };
              },
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return { admin: admin as never, state };
}

function und(over: Partial<MailUnderstanding> & { newPerson?: Row | null; matchedClientId?: string | null; matchedWorkContactId?: string | null } = {}): MailUnderstanding {
  return {
    senderRole: over.senderRole ?? "lawyer",
    contact: {
      matchedClientId: over.matchedClientId ?? null,
      matchedWorkContactId: over.matchedWorkContactId ?? null,
      newPerson: (over.newPerson === undefined ? null : over.newPerson) as never,
    },
    deal: { ref: null, evidence: "" },
  } as unknown as MailUnderstanding;
}

const base = {
  userId: "user-1",
  dealFileId: "file-1",
  ownAddresses: ["me@agent.example"],
  message: { from_address: "pat@law.example", from_name: "Pat Lawyer", graph_id: "g-1" },
};

describe("linkPeopleFromEmail", () => {
  it("creates and links a new lawyer from newPerson", async () => {
    const { admin, state } = fakeAdmin();
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Pat Lawyer", email: null, phone: "555-0100", company: "Pat Law" } }) });
    expect(r).toEqual({ created: 1, linked: 1 });
    expect(state.contacts[0]).toMatchObject({ user_id: "user-1", name: "Pat Lawyer", role: "lawyer", email: "pat@law.example", phone: "555-0100", company: "Pat Law" });
    expect(state.parties[0]).toMatchObject({ deal_file_id: "file-1", work_contact_id: "wc-1", role: "lawyer", user_id: "user-1" });
    expect(state.ledger.map((l) => l.table_name)).toEqual(["work_contacts", "deal_parties"]);
  });

  it("saves a new person untrusted, and records whole rows so undo can match them", async () => {
    const { admin, state } = fakeAdmin();
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Pat Lawyer", email: null, phone: null, company: null } }) });
    expect(state.contacts[0]).toMatchObject({ confirmed_at: null, trust_declined_at: null });
    expect(state.ledger[0]!.after_image).toEqual(state.contacts[0]);
    expect(state.ledger[1]!.after_image).toEqual(state.parties[0]);
  });

  it("records an update's after image as the row was saved (trigger timestamp included)", async () => {
    const { admin, state } = fakeAdmin([{ id: "wc-9", name: "Pat L", email: "pat@law.example", role: "other", company: null, phone: null, updated_at: "2026-01-01T00:00:00.000Z" }]);
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Pat Lawyer", email: null, phone: "555-0100", company: null } }) });
    const upd = state.ledger.find((l) => l.action === "update")!;
    expect(upd.before_image).toMatchObject({ updated_at: "2026-01-01T00:00:00.000Z" });
    expect(upd.after_image).toEqual(state.contacts[0]);
  });

  it("uses no email when the newPerson name differs from the sender", async () => {
    const { admin, state } = fakeAdmin();
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Sam Other", email: null, phone: null, company: null } }) });
    expect(state.contacts[0].email).toBeNull();
  });

  it("links an existing contact by email without duplicating, and fills blanks", async () => {
    const { admin, state } = fakeAdmin([{ id: "wc-9", name: "Pat L", email: "PAT@law.example", role: "other", company: "", phone: null }]);
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Pat Lawyer", email: null, phone: "555-0100", company: "Pat Law" } }) });
    expect(r).toEqual({ created: 0, linked: 1 });
    expect(state.contacts).toHaveLength(1);
    expect(state.contacts[0]).toMatchObject({ role: "other", company: "Pat Law", phone: "555-0100" });
    expect(state.parties[0]).toMatchObject({ work_contact_id: "wc-9", role: "lawyer" });
    const upd = state.ledger.find((l) => l.action === "update")!;
    expect(upd.before_image).toMatchObject({ company: "", phone: null });
    expect(upd.after_image).toMatchObject({ company: "Pat Law", phone: "555-0100" });
  });

  it("does not overwrite filled company or phone", async () => {
    const { admin, state } = fakeAdmin([{ id: "wc-9", name: "Pat", email: "pat@law.example", role: "lawyer", company: "Old", phone: "1" }]);
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Pat Lawyer", email: null, phone: "2", company: "New" } }) });
    expect(state.updates).toHaveLength(0);
  });

  it("never creates Andrew's own address", async () => {
    const { admin, state } = fakeAdmin();
    const r = await linkPeopleFromEmail({ admin }, { ...base, message: { ...base.message, from_address: "ME@agent.example" }, understanding: und() });
    expect(r).toEqual({ created: 0, linked: 0 });
    expect(state.contacts).toHaveLength(0);
  });

  it("creates nobody for a matched client", async () => {
    const { admin, state } = fakeAdmin();
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ matchedClientId: "c-1" }) });
    expect(r).toEqual({ created: 0, linked: 0 });
    expect(state.contacts).toHaveLength(0);
  });

  it("creates nobody for client, personal or other roles", async () => {
    for (const senderRole of ["client", "personal", "other", "new_lead"] as const) {
      const { admin, state } = fakeAdmin();
      const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ senderRole }) });
      expect(r).toEqual({ created: 0, linked: 0 });
      expect(state.contacts).toHaveLength(0);
    }
  });

  it("falls back to the sender and links nothing new on a second run", async () => {
    const { admin, state } = fakeAdmin();
    const input = { ...base, understanding: und({ senderRole: "inspector" }) };
    expect(await linkPeopleFromEmail({ admin }, input)).toEqual({ created: 1, linked: 1 });
    expect(await linkPeopleFromEmail({ admin }, input)).toEqual({ created: 0, linked: 0 });
    expect(state.contacts).toHaveLength(1);
    expect(state.parties).toHaveLength(1);
  });

  it("does not link a contact again under a second role on the same deal file", async () => {
    const { admin, state } = fakeAdmin(
      [{ id: "wc-9", name: "Pat Lawyer", email: "pat@law.example", role: "other", company: "Pat Law", phone: "1" }],
      [{ id: "dp-0", user_id: "user-1", deal_file_id: "file-1", work_contact_id: "wc-9", role: "other" }],
    );
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und() });
    expect(r).toEqual({ created: 0, linked: 0 });
    expect(state.parties).toHaveLength(1);
    expect(state.ledger.filter((l) => l.table_name === "deal_parties")).toHaveLength(0);
  });

  it("still links the same contact on a different deal file", async () => {
    const { admin, state } = fakeAdmin(
      [{ id: "wc-9", name: "Pat Lawyer", email: "pat@law.example", role: "lawyer", company: "Pat Law", phone: "1" }],
      [{ id: "dp-0", user_id: "user-1", deal_file_id: "file-0", work_contact_id: "wc-9", role: "lawyer" }],
    );
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und() });
    expect(r).toEqual({ created: 0, linked: 1 });
    expect(state.parties).toHaveLength(2);
  });

  it("keeps the stored role on a matched work contact but links with the email's role", async () => {
    const { admin, state } = fakeAdmin([{ id: "wc-3", name: "Lee", email: "lee@x.example", role: "inspector", company: null, phone: null }]);
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ senderRole: "contractor", matchedWorkContactId: "wc-3" }) });
    expect(state.contacts[0].role).toBe("inspector");
    expect(state.parties[0]).toMatchObject({ work_contact_id: "wc-3", role: "contractor" });
  });

  it("treats an email conflict on insert as already existing", async () => {
    // Contact appears only after the first load (a concurrent insert).
    const { admin, state } = fakeAdmin();
    const real = (admin as { from: (t: string) => Row }).from;
    let first = true;
    (admin as { from: unknown }).from = (t: string) => {
      const h = real(t) as Row;
      if (t === "work_contacts" && first) {
        return { ...h, select: () => ({ eq: async () => { first = false; state.contacts.push({ id: "wc-race", name: "Pat Lawyer", email: "pat@law.example", role: "lawyer", company: null, phone: null }); return { data: [], error: null }; } }) };
      }
      return h;
    };
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Pat Lawyer", email: null, phone: null, company: null } }) });
    expect(r).toEqual({ created: 0, linked: 1 });
    expect(state.parties[0].work_contact_id).toBe("wc-race");
  });

  it("does not link a same-named person with a different email", async () => {
    const { admin, state } = fakeAdmin([
      { id: "p1", name: "Pat Lee", email: "pat1@a.example", role: "lawyer", company: null, phone: null },
      { id: "p2", name: "Pat Lee", email: "pat2@b.example", role: "lawyer", company: null, phone: null },
    ]);
    const r = await linkPeopleFromEmail({ admin }, { ...base, message: { ...base.message, from_address: "pat3@c.example", from_name: "Pat Lee" }, understanding: und({ newPerson: { name: "Pat Lee", email: null, phone: "9", company: "Z" } }) });
    expect(r).toEqual({ created: 1, linked: 1 });
    expect(state.updates).toHaveLength(0);
    const r2 = await linkPeopleFromEmail({ admin }, { ...base, message: { ...base.message, from_address: "pat2@b.example", from_name: "Pat Lee" }, understanding: und({ newPerson: null }) });
    expect(r2).toEqual({ created: 0, linked: 1 });
    expect(state.parties[1].work_contact_id).toBe("p2");
    expect(state.contacts.find((c) => c.id === "p1")!.company).toBeNull();
  });

  it("creates nobody when newPerson.email is an own address", async () => {
    const { admin, state } = fakeAdmin();
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Andrew", email: "Me@agent.example", phone: null, company: null } }) });
    expect(r).toEqual({ created: 0, linked: 0 });
    expect(state.contacts).toHaveLength(0);
  });

  it("fills blanks on a matched work contact from newPerson", async () => {
    const { admin, state } = fakeAdmin([{ id: "wc-3", name: "Lee", email: "lee@x.example", role: "lawyer", company: null, phone: null }]);
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ matchedWorkContactId: "wc-3", newPerson: { name: "Lee", email: null, phone: "5", company: "LeeCo" } }) });
    expect(state.contacts[0]).toMatchObject({ company: "LeeCo", phone: "5" });
  });

  it("creates nothing when loading contacts fails", async () => {
    const admin = { from: () => ({ select: () => ({ eq: async () => ({ data: null, error: { code: "XX" } }) }) }) } as never;
    expect(await linkPeopleFromEmail({ admin }, { ...base, understanding: und() })).toEqual({ created: 0, linked: 0 });
  });

  it("returns counts and records earlier writes when a later step throws", async () => {
    const { admin, state } = fakeAdmin();
    const real = (admin as { from: (t: string) => Row }).from;
    (admin as { from: unknown }).from = (t: string) => {
      if (t === "deal_parties") throw new Error("boom");
      return real(t);
    };
    const r = await linkPeopleFromEmail({ admin }, { ...base, understanding: und() });
    expect(r).toEqual({ created: 1, linked: 0 });
    expect(state.ledger.map((l) => l.table_name)).toEqual(["work_contacts"]);
  });

  it("links the existing same-named contact for a system sender and creates nobody", async () => {
    const { admin, state } = fakeAdmin([{ id: "wc-5", name: "Kim Example", email: "kim@example.test", role: "brokerage_admin", company: null, phone: null }]);
    const r = await linkPeopleFromEmail({ admin }, {
      ...base,
      message: { from_address: "do-not-reply@transactiondesk.com", from_name: "Kim Example", graph_id: "g-2" },
      understanding: und({ senderRole: "brokerage_admin" }),
    });
    expect(r).toEqual({ created: 0, linked: 1 });
    expect(state.contacts).toHaveLength(1);
    expect(state.parties[0]).toMatchObject({ work_contact_id: "wc-5", role: "brokerage_admin" });
  });

  it("never makes a person from a notice-only sender (Touchbase): not its address, not its name", async () => {
    const touchbase = { from_address: "touchbase@telmatik.com", from_name: "Touchbase", graph_id: "g-tb" };
    for (const newPerson of [null, { name: "Touchbase", email: "touchbase@telmatik.com", phone: null, company: null }]) {
      const { admin, state } = fakeAdmin();
      const r = await linkPeopleFromEmail({ admin }, { ...base, message: touchbase, understanding: und({ senderRole: "co_op_agent", newPerson }) });
      expect(r).toEqual({ created: 0, linked: 0 });
      expect(state.contacts).toEqual([]);
    }
  });

  it("a co-op agent named in a Touchbase notice is kept, without the Touchbase address", async () => {
    const { admin, state } = fakeAdmin();
    await linkPeopleFromEmail({ admin }, {
      ...base,
      message: { from_address: "touchbase@telmatik.com", from_name: "Touchbase", graph_id: "g-tb" },
      understanding: und({ senderRole: "co_op_agent", newPerson: { name: "Jo Agent", email: "touchbase@telmatik.com", phone: null, company: "Sample Realty" } }),
    });
    expect(state.contacts).toEqual([expect.objectContaining({ name: "Jo Agent", email: null, role: "co_op_agent" })]);
  });

  it("stores a newPerson with a system address without an email", async () => {
    const { admin, state } = fakeAdmin();
    await linkPeopleFromEmail({ admin }, { ...base, understanding: und({ newPerson: { name: "Robo Sender", email: "noreply@example.test", phone: null, company: null } }) });
    expect(state.contacts[0]).toMatchObject({ name: "Robo Sender", email: null });
  });
});
