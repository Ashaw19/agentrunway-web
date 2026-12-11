/** Discrepancy and signing flags. Made-up data only; a fake admin client. */
import { describe, expect, it, vi } from "vitest";
import { dealDiscrepancies, raiseFlags, signingDocType, signingFlag } from "../mail/deal-flags";
import type { MailUnderstanding } from "../mail/understanding";

type Facts = MailUnderstanding["facts"];
const txn = (date: string | null, salePrice: number | null) => ({ kind: "transaction" as const, date, salePrice });

describe("dealDiscrepancies", () => {
  it("flags a closing date that differs", () => {
    const facts: Facts = [{ kind: "closing_date", value: "2026-03-24", quote: "closing on March 24", statesChange: false }];
    const out = dealDiscrepancies(txn("2026-03-23", null), facts, "lawyer");
    expect(out).toEqual([
      {
        title: "Closing date differs: Agent Runway has 23 Mar 2026, the email says 24 Mar 2026",
        details: { field: "closing_date", inAgentRunway: "23 Mar 2026", inEmail: "24 Mar 2026", quote: "closing on March 24" },
      },
    ]);
  });

  it("gives no flag for the same date, a null deal date, or an unparseable value", () => {
    const same: Facts = [{ kind: "closing_date", value: "2026-03-23", quote: "q", statesChange: false }];
    expect(dealDiscrepancies(txn("2026-03-23", null), same, "lawyer")).toEqual([]);
    expect(dealDiscrepancies(txn(null, null), same, "lawyer")).toEqual([]);
    const bad: Facts = [{ kind: "closing_date", value: "next week", quote: "q", statesChange: false }];
    expect(dealDiscrepancies(txn("2026-03-23", null), bad, "lawyer")).toEqual([]);
  });

  it("flags only the first differing closing date", () => {
    const facts: Facts = [
      { kind: "closing_date", value: "2026-03-23", quote: "a", statesChange: false },
      { kind: "closing_date", value: "2026-03-25", quote: "b", statesChange: false },
      { kind: "closing_date", value: "2026-03-26", quote: "c", statesChange: false },
    ];
    const out = dealDiscrepancies(txn("2026-03-23", null), facts, "lawyer");
    expect(out).toHaveLength(1);
    expect(out[0].details.quote).toBe("b");
  });

  it("flags a price more than $1 apart and ignores one within $1", () => {
    const far: Facts = [{ kind: "price", value: "$360,000", quote: "offer at 360", statesChange: false }];
    const out = dealDiscrepancies(txn(null, 350000), far, "lawyer");
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe("Price differs: Agent Runway has $350,000, the email says $360,000");
    const near: Facts = [{ kind: "price", value: "$350,000.50", quote: "q", statesChange: false }];
    expect(dealDiscrepancies(txn(null, 350000), near, "lawyer")).toEqual([]);
  });

  it("ignores a null deal price and an unparseable price", () => {
    const f: Facts = [{ kind: "price", value: "$360,000", quote: "q", statesChange: false }];
    expect(dealDiscrepancies(txn(null, null), f, "lawyer")).toEqual([]);
    const bad: Facts = [{ kind: "price", value: "TBD", quote: "q", statesChange: false }];
    expect(dealDiscrepancies(txn(null, 350000), bad, "lawyer")).toEqual([]);
  });

  it("reads $360k and $1.2M style prices", () => {
    const price = (value: string, deal: number) =>
      dealDiscrepancies(txn(null, deal), [{ kind: "price", value, quote: "q", statesChange: false }], "lawyer");
    expect(price("$360k", 360000)).toEqual([]);
    expect(price("360K", 360000)).toEqual([]);
    expect(price("$1.2M", 1200000)).toEqual([]);
    expect(price("1.2m", 1200000)).toEqual([]);
    expect(price("$360k", 350000)[0].title).toBe("Price differs: Agent Runway has $350,000, the email says $360,000");
    expect(price("$1.2M", 1100000)[0].details.inEmail).toBe("$1,200,000");
  });

  it("reads nothing from an amount followed by a word or from text with two numbers", () => {
    const price = (value: string) =>
      dealDiscrepancies(txn(null, 999), [{ kind: "price", value, quote: "q", statesChange: false }], "lawyer");
    expect(price("1.2 million")).toEqual([]);
    expect(price("360 thousand")).toEqual([]);
    expect(price("2 offers at $360,000")).toEqual([]);
    expect(price("$360,000")[0].details.inEmail).toBe("$360,000");
    expect(price("$1.2M")[0].details.inEmail).toBe("$1,200,000");
    expect(price("$360k")[0].details.inEmail).toBe("$360,000");
  });

  it("compares only facts from a lawyer, a brokerage admin or a lender", () => {
    const facts: Facts = [
      { kind: "closing_date", value: "2026-03-30", quote: "closing March 30", statesChange: false },
      { kind: "price", value: "$365,000", quote: "offer at 365", statesChange: false },
    ];
    for (const role of ["co_op_agent", "client", "mortgage_broker", "other"] as const) {
      expect(dealDiscrepancies(txn("2026-03-23", 350000), facts, role)).toEqual([]);
    }
    for (const role of ["lawyer", "brokerage_admin", "lender"] as const) {
      expect(dealDiscrepancies(txn("2026-03-23", 350000), facts, role)).toHaveLength(2);
    }
  });

  it("reads pipeline deals through their own fields", () => {
    const facts: Facts = [
      { kind: "closing_date", value: "2026-04-02", quote: "d", statesChange: false },
      { kind: "price", value: "$500,000", quote: "p", statesChange: false },
    ];
    const out = dealDiscrepancies({ kind: "pipeline", expectedCloseDate: "2026-04-01", estimatedPrice: 450000 }, facts, "lawyer");
    expect(out.map((o) => o.details.field)).toEqual(["closing_date", "price"]);
  });
});

describe("signingFlag", () => {
  const u = (signingNotice: MailUnderstanding["signingNotice"]) => ({ signingNotice }) as MailUnderstanding;
  it("flags a signing notice with nothing filed", () => {
    expect(signingFlag(u({ documentName: "Offer to Purchase", signedBy: ["Pat Example"] }), 0)).toEqual({
      title: "Signed copy of Offer to Purchase is only available through the link in the email",
      details: { documentName: "Offer to Purchase", signedBy: ["Pat Example"] },
    });
  });
  it("gives none when a document was filed or there is no notice", () => {
    expect(signingFlag(u({ documentName: "Offer", signedBy: [] }), 1)).toBeNull();
    expect(signingFlag(u(null), 0)).toBeNull();
  });
});

type FlagRow = Record<string, unknown>;

function fakeAdmin(existing: FlagRow[] = []) {
  const stored: FlagRow[] = existing.map((r, i) => ({ id: `old-${i}`, status: "open", ...r }));
  const recorded: Record<string, unknown>[][] = [];
  let upserts = 0;
  let n = 0;
  const admin = {
    from: vi.fn((table: string) => {
      if (table === "assistant_flags") {
        return {
          select: () => {
            const filters: Array<(r: FlagRow) => boolean> = [];
            const q = {
              eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
              in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
              is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
              then: (ok: (v: unknown) => unknown) =>
                Promise.resolve({ data: stored.filter((r) => filters.every((f) => f(r))), error: null }).then(ok),
            };
            return q;
          },
          upsert: (rows: FlagRow[], opts: Record<string, unknown>) => {
            upserts++;
            expect(opts).toMatchObject({ onConflict: "user_id,kind,mail_message_id,title", ignoreDuplicates: true });
            const fresh = rows.filter(
              (r) => !stored.some((s) => ["user_id", "kind", "mail_message_id", "title"].every((k) => s[k] === r[k])),
            );
            const made = fresh.map((r) => ({ ...r, id: `flag-${++n}`, status: "open" }));
            stored.push(...made);
            return { select: async () => ({ data: made, error: null }) };
          },
        };
      }
      if (table === "ai_runs") {
        const q: Record<string, unknown> = {};
        for (const k of ["eq", "gte", "order"]) q[k] = () => q;
        q.limit = async () => ({ data: [], error: null });
        return { select: () => q };
      }
      return { insert: async (rows: Record<string, unknown>[]) => (recorded.push(rows), { error: null }) };
    }),
  };
  return { admin: admin as never, recorded, stored, upserts: () => upserts };
}

describe("raiseFlags", () => {
  const input = {
    userId: "user-1",
    dealFileId: "deal-1",
    mailMessageId: "mail-uuid-1",
    messageGraphId: "graph-1",
    flags: [{ kind: "discrepancy" as const, title: "Price differs: x", details: { field: "price" } }],
  };
  it("inserts, records, and inserts nothing on a repeat", async () => {
    const { admin, recorded } = fakeAdmin();
    expect(await raiseFlags({ admin }, input)).toBe(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0][0]).toMatchObject({ table_name: "assistant_flags", action: "insert", tool_call_id: "graph-1:flags" });
    expect(await raiseFlags({ admin }, input)).toBe(0);
    expect(recorded).toHaveLength(1);
  });
  it("skips a flag the deal file already has from another email, open or dismissed", async () => {
    for (const status of ["open", "dismissed"]) {
      const { admin, recorded, upserts } = fakeAdmin([
        { user_id: "user-1", kind: "discrepancy", deal_file_id: "deal-1", mail_message_id: "mail-uuid-0", title: "Price differs: x", status },
      ]);
      expect(await raiseFlags({ admin }, input)).toBe(0);
      expect(upserts()).toBe(0);
      expect(recorded).toHaveLength(0);
    }
  });
  it("still raises the same title on another deal file, and only the new flags of a batch", async () => {
    const { admin, stored } = fakeAdmin([
      { user_id: "user-1", kind: "discrepancy", deal_file_id: "deal-2", mail_message_id: "mail-uuid-0", title: "Price differs: x" },
      { user_id: "user-1", kind: "signing_link", deal_file_id: "deal-1", mail_message_id: "mail-uuid-0", title: "Signed copy" },
    ]);
    const flags = [...input.flags, { kind: "signing_link" as const, title: "Signed copy", details: {} }];
    expect(await raiseFlags({ admin }, { ...input, flags })).toBe(1);
    expect(stored.filter((r) => r.deal_file_id === "deal-1" && r.kind === "signing_link")).toHaveLength(1);
  });
  it("raises a flag with no deal file once per email, apart from the same title on a deal file", async () => {
    const { admin, stored, upserts } = fakeAdmin([
      { user_id: "user-1", kind: "unsure_match", deal_file_id: "deal-1", mail_message_id: "mail-uuid-0", title: "Check this match: x" },
      { user_id: "user-1", kind: "unsure_match", deal_file_id: null, mail_message_id: "mail-uuid-0", title: "Check this match: x" },
    ]);
    const flags = [{ kind: "unsure_match" as const, title: "Check this match: x", details: {} }];
    const noFile = { ...input, dealFileId: null, flags };
    expect(await raiseFlags({ admin }, noFile)).toBe(1);
    expect(stored.filter((r) => r.deal_file_id === null && r.mail_message_id === "mail-uuid-1")).toHaveLength(1);
    expect(await raiseFlags({ admin }, noFile)).toBe(0);
    expect(upserts()).toBe(1);
  });
  it("never throws", async () => {
    const admin = { from: () => ({ upsert: () => { throw new Error("boom"); } }) } as never;
    expect(await raiseFlags({ admin }, input)).toBe(0);
  });
  it("does nothing with no flags", async () => {
    const { admin } = fakeAdmin();
    expect(await raiseFlags({ admin }, { ...input, flags: [] })).toBe(0);
  });
});

describe("signingDocType", () => {
  it.each([
    ["10 Example - Listing Agreement", "listing_agreement"],
    ["10 Example - NEW sales record sheet", "sales_record_sheet"],
    ["Trade Record Sheet", "sales_record_sheet"],
    ["Agreement of Purchase and Sale", "aps"],
    ["APS", "aps"],
    ["Dual Agency Consent", "dual_agency_agreement"],
    ["Buyer Agency Agreement", "buyer_agency_agreement"],
    ["Waiver", "fulfillment_waiver"],
    ["Notice of Fulfilment", "fulfillment_waiver"],
    ["Amendment 2", "amendment"],
    ["Property Disclosure", "rpds"],
    ["Working With a Realtor", "working_with_realtor"],
    ["Offer to Lease", "offer"],
  ])("maps %s", (name, type) => expect(signingDocType(name)).toBe(type));
  it("returns null for unknown names and does not match aps inside a word", () => {
    expect(signingDocType("Random form")).toBeNull();
    expect(signingDocType("Maps and notes")).toBeNull();
  });
});
