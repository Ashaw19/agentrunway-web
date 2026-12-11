/** Saving a person on the People page or a deal: the "Let their emails update closing dates" box. Made-up data only. */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const { db } = vi.hoisted(() => ({ db: { rows: [] as Row[], writes: [] as Array<{ op: string; payload: Row }> } }));

function from() {
  let op: "select" | "insert" | "update" = "select";
  let payload: Row = {};
  const filters: Array<(r: Row) => boolean> = [];
  const run = () => {
    if (op === "insert") {
      const row = { id: "wc-new", ...payload };
      db.rows.push(row);
      db.writes.push({ op, payload });
      return { data: { ...row }, error: null };
    }
    const hit = db.rows.filter((r) => filters.every((f) => f(r)));
    if (op === "update") {
      db.writes.push({ op, payload });
      for (const r of hit) Object.assign(r, payload);
    }
    return { data: hit[0] ? { ...hit[0] } : null, error: null };
  };
  const q: Record<string, unknown> = {
    select: () => q,
    insert: (p: Row) => ((op = "insert"), (payload = p), q),
    update: (p: Row) => ((op = "update"), (payload = p), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    maybeSingle: async () => run(),
  };
  return q;
}

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "user-1" } } }) }, from }),
}));

import { saveWorkContact } from "@/lib/actions/work-contact-actions";

const person = (over: Row = {}): Row => ({ id: "wc-1", user_id: "user-1", name: "Lee Lawyer", role: "lawyer", confirmed_at: null, trust_declined_at: null, ...over });

beforeEach(() => {
  db.rows.splice(0);
  db.writes.splice(0);
});

describe("saveWorkContact trust", () => {
  it("a new person is trusted unless the box is cleared", async () => {
    await saveWorkContact({ name: "Lee Lawyer", role: "lawyer" });
    expect(db.writes[0]!.payload).toMatchObject({ confirmed_at: expect.any(String), trust_declined_at: null });
    await saveWorkContact({ name: "Ned No", role: "lender", email: "ned@bank.example", trusted: false });
    expect(db.writes[1]!.payload).toMatchObject({ confirmed_at: null, trust_declined_at: expect.any(String) });
  });

  it("ticking the box on someone the assistant saved trusts them; clearing it says No", async () => {
    db.rows.push(person());
    await saveWorkContact({ id: "wc-1", name: "Lee Lawyer", role: "lawyer", trusted: true });
    expect(db.rows[0]).toMatchObject({ confirmed_at: expect.any(String), trust_declined_at: null });
    await saveWorkContact({ id: "wc-1", name: "Lee Lawyer", role: "lawyer", trusted: false });
    expect(db.rows[0]).toMatchObject({ confirmed_at: null, trust_declined_at: expect.any(String) });
  });

  it("an unchanged box keeps its date; no box given leaves trust alone", async () => {
    db.rows.push(person({ confirmed_at: "2026-12-01T00:00:00.000Z" }));
    await saveWorkContact({ id: "wc-1", name: "Lee L.", role: "lawyer", trusted: true });
    expect(db.rows[0]).toMatchObject({ name: "Lee L.", confirmed_at: "2026-12-01T00:00:00.000Z" });
    await saveWorkContact({ id: "wc-1", name: "Lee Lawyer", role: "lawyer" });
    expect(db.writes.at(-1)!.payload).not.toHaveProperty("confirmed_at");
    expect(db.writes.at(-1)!.payload).not.toHaveProperty("trust_declined_at");
  });

  it("an explicit No on someone not yet asked records it, so the list stops asking", async () => {
    db.rows.push(person());
    await saveWorkContact({ id: "wc-1", name: "Lee Lawyer", role: "lawyer", trusted: false });
    expect(db.rows[0]).toMatchObject({ confirmed_at: null, trust_declined_at: expect.any(String) });
  });
});
