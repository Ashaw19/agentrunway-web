/** Discrepancy and signing flags. Made-up data only; a fake admin client. */
import { describe, expect, it, vi } from "vitest";
import { dealDiscrepancies, raiseFlags, signingFlag } from "../mail/deal-flags";
import type { MailUnderstanding } from "../mail/understanding";

type Facts = MailUnderstanding["facts"];
const txn = (date: string | null, salePrice: number | null) => ({ kind: "transaction" as const, date, salePrice });

describe("dealDiscrepancies", () => {
  it("flags a closing date that differs", () => {
    const facts: Facts = [{ kind: "closing_date", value: "2026-03-24", quote: "closing on March 24" }];
    const out = dealDiscrepancies(txn("2026-03-23", null), facts, "2026-03-01");
    expect(out).toEqual([
      {
        title: "Closing date differs: Agent Runway has 23 Mar 2026, the email says 24 Mar 2026",
        details: { field: "closing_date", inAgentRunway: "23 Mar 2026", inEmail: "24 Mar 2026", quote: "closing on March 24" },
      },
    ]);
  });

  it("gives no flag for the same date, a null deal date, or an unparseable value", () => {
    const same: Facts = [{ kind: "closing_date", value: "2026-03-23", quote: "q" }];
    expect(dealDiscrepancies(txn("2026-03-23", null), same, "2026-03-01")).toEqual([]);
    expect(dealDiscrepancies(txn(null, null), same, "2026-03-01")).toEqual([]);
    const bad: Facts = [{ kind: "closing_date", value: "next week", quote: "q" }];
    expect(dealDiscrepancies(txn("2026-03-23", null), bad, "2026-03-01")).toEqual([]);
  });

  it("flags only the first differing closing date", () => {
    const facts: Facts = [
      { kind: "closing_date", value: "2026-03-23", quote: "a" },
      { kind: "closing_date", value: "2026-03-25", quote: "b" },
      { kind: "closing_date", value: "2026-03-26", quote: "c" },
    ];
    const out = dealDiscrepancies(txn("2026-03-23", null), facts, "2026-03-01");
    expect(out).toHaveLength(1);
    expect(out[0].details.quote).toBe("b");
  });

  it("flags a price more than $1 apart and ignores one within $1", () => {
    const far: Facts = [{ kind: "price", value: "$360,000", quote: "offer at 360" }];
    const out = dealDiscrepancies(txn(null, 350000), far, "2026-03-01");
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe("Price differs: Agent Runway has $350,000, the email says $360,000");
    const near: Facts = [{ kind: "price", value: "$350,000.50", quote: "q" }];
    expect(dealDiscrepancies(txn(null, 350000), near, "2026-03-01")).toEqual([]);
  });

  it("ignores a null deal price and an unparseable price", () => {
    const f: Facts = [{ kind: "price", value: "$360,000", quote: "q" }];
    expect(dealDiscrepancies(txn(null, null), f, "2026-03-01")).toEqual([]);
    const bad: Facts = [{ kind: "price", value: "TBD", quote: "q" }];
    expect(dealDiscrepancies(txn(null, 350000), bad, "2026-03-01")).toEqual([]);
  });

  it("reads pipeline deals through their own fields", () => {
    const facts: Facts = [
      { kind: "closing_date", value: "2026-04-02", quote: "d" },
      { kind: "price", value: "$500,000", quote: "p" },
    ];
    const out = dealDiscrepancies({ kind: "pipeline", expectedCloseDate: "2026-04-01", estimatedPrice: 450000 }, facts, "2026-03-01");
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

function fakeAdmin() {
  const seen = new Set<string>();
  const recorded: Record<string, unknown>[][] = [];
  let n = 0;
  const admin = {
    from: vi.fn((table: string) => {
      if (table === "assistant_flags") {
        return {
          upsert: (rows: Array<Record<string, unknown>>, opts: Record<string, unknown>) => {
            expect(opts).toMatchObject({ onConflict: "user_id,kind,mail_message_id,title", ignoreDuplicates: true });
            const fresh = rows.filter((r) => {
              const k = [r.user_id, r.kind, r.mail_message_id, r.title].join("|");
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
            return { select: async () => ({ data: fresh.map((r) => ({ ...r, id: `flag-${++n}` })), error: null }) };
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
  return { admin: admin as never, recorded };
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
  it("never throws", async () => {
    const admin = { from: () => ({ upsert: () => { throw new Error("boom"); } }) } as never;
    expect(await raiseFlags({ admin }, input)).toBe(0);
  });
  it("does nothing with no flags", async () => {
    const { admin } = fakeAdmin();
    expect(await raiseFlags({ admin }, { ...input, flags: [] })).toBe(0);
  });
});
