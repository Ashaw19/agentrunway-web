import { describe, it, expect } from "vitest";
import { planApply, vendorKey, type ApplyContext, type DealSnapshot } from "../mail/apply-plan";
import type { MailUnderstanding } from "../mail/understanding";

const PIPE: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: "2026-03-15", estimatedPrice: 400000 };

function u(over: Partial<MailUnderstanding> = {}): MailUnderstanding {
  return {
    senderRole: "lawyer",
    contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
    deal: { ref: { pipelineDealId: "d1" }, evidence: "" },
    facts: [],
    personalDetails: [],
    documents: [],
    signingNotice: null,
    receipt: null,
    replyOwed: false,
    draftReply: null,
    confidence: { contact: "high", deal: "high" },
    ...over,
  };
}
function ctx(over: Partial<ApplyContext> = {}, uo: Partial<MailUnderstanding> = {}): ApplyContext {
  return {
    folder: "inbox",
    subject: "Re: 10 Example Court",
    fromName: "Brett Sample",
    understanding: u(uo),
    deal: PIPE,
    vendorRule: null,
    openConditions: [],
    ...over,
  };
}
const closing = (value: string, statesChange = true) => ({
  kind: "closing_date" as const,
  value,
  quote: `closing is now ${value}`,
  statesChange,
});
const receipt = (over = {}) => ({
  vendor: "Staples",
  total: "$10.00",
  hst: "$1.30",
  businessOrPersonal: "business" as const,
  quote: "total $10.00 hst $1.30",
  receiptDate: "2026-03-01",
  categoryKey: "office",
  ...over,
});

describe("planApply", () => {
  it("personal mail writes nothing", () => {
    const p = planApply(
      ctx({}, {
        senderRole: "personal",
        documents: [{ attachmentName: "a.pdf", docType: "aps" }],
        facts: [closing("2026-03-20")],
        contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      }),
    );
    expect(p).toEqual({
      skipAll: true, client: null, timeline: null, notes: [], followUps: [], closingDate: null,
      flags: [], fileDocuments: false, linkPeople: false, receipt: null,
    });
  });

  it("sent mail never changes or flags a closing date or price", () => {
    const p = planApply(ctx({ folder: "sent" }, { facts: [closing("2026-03-20"), { kind: "price", value: "$1", quote: "price is $1", statesChange: false }] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toEqual([]);
  });

  it("lawyer inbox stating a change applies it", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toEqual({ action: "apply", date: "2026-03-20", quote: "closing is now 2026-03-20" });
    expect(p.flags).toEqual([]);
  });

  it("client sender with a differing date raises a discrepancy flag", () => {
    const p = planApply(ctx({}, { senderRole: "client", facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toHaveLength(1);
    expect(p.flags[0]).toMatchObject({
      kind: "discrepancy",
      title: "Closing date differs: Agent Runway has 15 Mar 2026, the email says 20 Mar 2026",
    });
  });

  it("lawyer repeating a date without statesChange is flagged, not applied", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-20", false)] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags.map((f) => f.kind)).toEqual(["discrepancy"]);
  });

  it("same day does nothing", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-15")] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toEqual([]);
  });

  it("empty AR date is filled by any non-personal sender", () => {
    const deal: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: null, estimatedPrice: null };
    const p = planApply(ctx({ deal }, { senderRole: "client", facts: [closing("2026-03-20", false)] }));
    expect(p.closingDate).toEqual({ action: "fill", date: "2026-03-20", quote: "closing is now 2026-03-20" });
  });

  it("price differences are flagged for lawyers and never written", () => {
    const p = planApply(ctx({}, { facts: [{ kind: "price", value: "$410,000", quote: "price is $410,000", statesChange: false }] }));
    expect(p.closingDate).toBeNull();
    expect(p.flags[0]).toMatchObject({ kind: "discrepancy" });
    expect(p.flags[0]!.title).toContain("Price differs");
  });

  it("low deal confidence: no closing date, unsure_match flag", () => {
    const p = planApply(ctx({}, { facts: [closing("2026-03-20")], confidence: { contact: "high", deal: "low" } }));
    expect(p.closingDate).toBeNull();
    expect(p.flags).toEqual([
      { kind: "unsure_match", title: "Check this match: Re: 10 Example Court", details: { reason: "low confidence", contact: "high", deal: "low" } },
    ]);
  });

  it("low contact confidence: timeline only, no notes, follow-ups or create", () => {
    const p = planApply(ctx({}, {
      senderRole: "new_lead",
      contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "tournament this weekend", followUpOn: "2026-03-02", quote: "tournament this weekend" }],
      confidence: { contact: "low", deal: "high" },
    }));
    expect(p.timeline).not.toBeNull();
    expect(p.notes).toEqual([]);
    expect(p.followUps).toEqual([]);
    expect(p.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
    const q = planApply(ctx({}, {
      senderRole: "new_lead",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Pat Made", email: null, phone: null, company: null } },
      confidence: { contact: "low", deal: "high" },
    }));
    expect(q.client).toBeNull();
  });

  it("new_lead newPerson on inbox creates a client; co_op_agent does not", () => {
    const np = { name: "Pat Made", email: "pat@example.com", phone: null, company: null };
    const a = planApply(ctx({}, { senderRole: "new_lead", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
    expect(a.client).toEqual({ kind: "create", name: "Pat Made", email: "pat@example.com", phone: null });
    expect(a.timeline!.line).toBe("Email from Pat: Re: 10 Example Court");
    const b = planApply(ctx({}, { senderRole: "co_op_agent", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
    expect(b.client).toBeNull();
    expect(b.timeline).toBeNull();
  });

  it("personal detail with a date becomes a note and follow-up", () => {
    const p = planApply(ctx({}, {
      senderRole: "client",
      contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "tournament this weekend", followUpOn: "2026-03-02", quote: "tournament this weekend" }],
    }));
    expect(p.client).toEqual({ kind: "existing", id: "c1" });
    expect(p.notes).toEqual([{ text: "tournament this weekend" }]);
    expect(p.followUps).toEqual([{ title: "Follow up with Brett: tournament this weekend", dueDate: "2026-03-02" }]);
  });

  it("sent timeline says Email to and no-name wording is address free", () => {
    const p = planApply(ctx({ folder: "sent", subject: null, fromName: "Andrew Shaw" }, {
      senderRole: "client", contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null },
      personalDetails: [{ detail: "likes golf", followUpOn: "2026-03-02", quote: "likes golf" }],
    }));
    expect(p.timeline!.line).toBe("Email sent: no subject");
    expect(p.followUps[0]!.title).toBe("Follow up with them: likes golf");
  });

  it("waived fact flags only with an open condition", () => {
    const facts = [{ kind: "condition_waived" as const, value: "financing waived", quote: "financing is waived", statesChange: false }];
    const withOpen = planApply(ctx({ openConditions: [{ kind: "financing", label: "Financing" }] }, { facts }));
    expect(withOpen.flags).toHaveLength(1);
    expect(withOpen.flags[0]).toMatchObject({ kind: "condition_email", title: "Email says financing waived. No signed Waiver on file yet." });
    expect(planApply(ctx({}, { facts })).flags).toEqual([]);
  });

  it("fileDocuments and linkPeople", () => {
    const docs = [{ attachmentName: "a.pdf", docType: "aps" }];
    const a = planApply(ctx({}, { documents: docs }));
    expect(a.fileDocuments).toBe(true);
    expect(a.linkPeople).toBe(true);
    const b = planApply(ctx({}, { documents: docs, contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null } }));
    expect(b.linkPeople).toBe(false);
    const c = planApply(ctx({}, { deal: { ref: null, evidence: "" }, documents: docs }));
    expect(c.fileDocuments).toBe(false);
    expect(c.linkPeople).toBe(false);
  });

  it("receipt decisions", () => {
    expect(planApply(ctx({ vendorRule: "personal" }, { receipt: receipt() })).receipt).toEqual({ decision: "personal", decidedBy: "vendor_rule" });
    expect(planApply(ctx({}, { receipt: receipt() })).receipt).toEqual({ decision: "business", decidedBy: "assistant" });
    expect(planApply(ctx({}, { receipt: receipt({ categoryKey: null }) })).receipt!.decision).toBe("ask");
    expect(planApply(ctx({}, { receipt: receipt({ businessOrPersonal: "unsure" }) })).receipt!.decision).toBe("ask");
  });

  it("strings carry no dashes", () => {
    const p = planApply(ctx({}, { senderRole: "client", facts: [closing("2026-03-20")], contact: { matchedClientId: "c1", matchedWorkContactId: null, newPerson: null } }));
    expect(JSON.stringify(p)).not.toMatch(/[–—]/);
  });
});

describe("review fixes", () => {
  it("linking a guessed sender as a work contact raises one unsure_match", () => {
    const guess = { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Lee Lawyer", email: null, phone: null, company: null } };
    const p = planApply(ctx({}, { contact: guess, confidence: { contact: "low", deal: "high" } }));
    expect(p.linkPeople).toBe(true);
    expect(p.flags).toEqual([
      { kind: "unsure_match", title: "Check this match: Re: 10 Example Court", details: { reason: "low confidence", contact: "low", deal: "high" } },
    ]);
    const both = planApply(ctx({}, { contact: guess, confidence: { contact: "low", deal: "low" } }));
    expect(both.flags.filter((f) => f.kind === "unsure_match")).toHaveLength(1);
    expect(planApply(ctx({}, { contact: guess })).flags).toEqual([]);
  });
  it("low deal confidence suppresses price and date discrepancy flags", () => {
    const p = planApply(ctx({}, {
      confidence: { contact: "high", deal: "low" },
      facts: [{ kind: "price", value: "$410,000", quote: "price is $410,000", statesChange: false }, closing("2026-03-20", false)],
    }));
    expect(p.flags.map((f) => f.kind)).toEqual(["unsure_match"]);
  });
  it("low deal confidence blocks fill", () => {
    const deal: DealSnapshot = { kind: "pipeline", id: "d1", expectedCloseDate: null, estimatedPrice: null };
    expect(planApply(ctx({ deal }, { confidence: { contact: "high", deal: "low" }, facts: [closing("2026-03-20")] })).closingDate).toBeNull();
  });
  it("applies on a transaction snapshot", () => {
    const deal: DealSnapshot = { kind: "transaction", id: "t1", date: "2026-03-15", salePrice: 400000 };
    const p = planApply(ctx({ deal }, { deal: { ref: { transactionId: "t1" }, evidence: "" }, facts: [closing("2026-03-20")] }));
    expect(p.closingDate).toEqual({ action: "apply", date: "2026-03-20", quote: "closing is now 2026-03-20" });
  });
  it("linkPeople is false when a client is created", () => {
    const np = { name: "Pat Made", email: null, phone: null, company: null };
    const p = planApply(ctx({}, { senderRole: "new_lead", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }));
    expect(p.client?.kind).toBe("create");
    expect(p.linkPeople).toBe(false);
  });
  it("condition titles: Fulfillment wording and no doubled full stop", () => {
    const open = [{ kind: "financing", label: "Financing" }];
    const a = planApply(ctx({ openConditions: open }, { facts: [{ kind: "condition_fulfilled", value: "inspection is fulfilled.", quote: "inspection is fulfilled.", statesChange: false }] }));
    expect(a.flags[0]!.title).toBe("Email says inspection is fulfilled. No signed Fulfillment on file yet.");
    const b = planApply(ctx({ openConditions: open }, { facts: [{ kind: "condition_waived", value: "financing is waived.", quote: "financing is waived.", statesChange: false }] }));
    expect(b.flags[0]!.title).toBe("Email says financing is waived. No signed Waiver on file yet.");
  });
});

describe("vendorKey", () => {
  it("matches combining accents to composed", () => {
    expect(vendorKey("Cafe\u0301 Lte\u0301e")).toBe(vendorKey("Caf\u00e9 Lt\u00e9e"));
  });
  it("normalises", () => {
    expect(vendorKey("Staples Canada Inc.")).toBe(vendorKey("staples canada"));
    expect(vendorKey("Café Ltée")).toBe("café");
  });
});
